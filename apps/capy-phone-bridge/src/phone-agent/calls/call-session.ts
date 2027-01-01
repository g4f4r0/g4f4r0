import type { AskingChannel } from '../asking/asking-channel';
import { composeInstructions, greetingFor } from '../instructions/compose-instructions';
import type { InstructionSource } from '../instructions/instruction-source';
import { hasCardNumber, plainText, redactCards } from '../text/plain-text';
import type { CallEvent, VoiceProvider } from '../voice/voice-provider';
import { parseReport } from './agent-report';
import { questionMessage, resultMessage } from './call-messages';
import { costUsd, type CallState, type EndReason, type Question } from './call-state';

export interface SessionDeps {
  voice: VoiceProvider;
  asking: AskingChannel;
  instructions: InstructionSource;
  now: () => number;
  save: (state: CallState) => void;
  settle: (callId: string, usd: number) => Promise<void>;
  readSignal: () => AbortSignal;
  wakeReads: () => void;
  log: (message: string) => void;
}

export interface ToolReply {
  ok: boolean;
  message: string;
}

export const ANSWER_WAIT_MS = 60_000;
export const SILENT_LINE_MS = 20 * 60_000;
const NUDGE_MS = 25_000;
const READ_WINDOW_MS = 8000;
const READ_GAP_MS = 1000;
const START_TIMEOUT_MS = 60_000;
const QUEUE_TIMEOUT_MS = 2 * 60_000;
const MAX_HANG_UP_TRIES = 3;
const TRANSFER_GRACE_MS = 5000;
const HANG_UP_RETRY_MS = 10_000;
const BEEP_WAIT_MS = 6000;
const MESSAGE_TIMEOUT_MS = 60_000;
const WRAP_UP_MS = 60_000;
const REPORT_WAIT_MS = 30_000;
const FIRST_RETRY_MS = 5000;
const MAX_RETRY_MS = 15 * 60_000;
const MAX_QUESTIONS = 8;
const MAX_SEEN = 400;
const MAX_KEYS = 24;
const KEYS = /^[0-9*#wW]+$/;

const NOT_ANSWERED: Record<string, EndReason> = {
  user_busy: 'busy',
  timeout: 'no-answer',
  no_answer: 'no-answer',
  originator_cancel: 'no-answer',
  call_rejected: 'rejected',
  not_found: 'wrong-number',
};

export class CallSession {
  private nextReadAt = 0;

  constructor(readonly state: CallState, private d: SessionDeps) {}

  async onEvent(e: CallEvent): Promise<void> {
    const s = this.state;
    if (s.seen.includes(e.id)) return;
    s.seen = [...s.seen.slice(-MAX_SEEN), e.id];
    const now = this.d.now();

    if (e.type === 'cost') {
      s.reportedUsd += e.usd;
      if (s.settled) await this.settle();
      this.save();
      return;
    }
    if (s.legId === null && s.dialedAt !== null) s.legId = e.legId;
    if (e.legId !== s.legId) return;
    if (s.phase === 'ended') {
      if (e.type === 'agent-done') this.agentDone(e.turns);
      else if (e.type !== 'hung-up') await this.tryHangUp();
      this.save();
      return;
    }

    switch (e.type) {
      case 'ringing':
        if (s.phase === 'dialing') s.phase = 'ringing';
        s.detail = '';
        break;
      case 'answered':
        s.answeredAt = now;
        s.lastHeardAt = now;
        s.phase = 'live';
        s.detail = '';
        break;
      case 'machine-check':
        s.answeredBy = e.result;
        if (e.result === 'fax') this.endSoon('fax', now);
        break;
      case 'greeting-over':
        s.greetingOver = true;
        break;
      case 'agent-failed':
        this.endSoon('could-not-start', now, 'the voice agent did not start');
        break;
      case 'said':
        s.turns.push(...e.turns);
        if (e.turns.some(t => t.who === 'other')) s.lastHeardAt = now;
        break;
      case 'agent-done':
        this.agentDone(e.turns);
        if (s.phase === 'live' && s.hangUpAt === null) s.hangUpAt = now + TRANSFER_GRACE_MS;
        break;
      case 'message-spoken':
        if (s.phase === 'voicemail' && s.voicemail?.spokenAt) this.endSoon('voicemail-left', now);
        break;
      case 'connected-to-transfer':
        s.phase = 'transferred';
        s.hangUpAt = null;
        break;
      case 'hung-up':
        this.finish(this.endingFor(e.cause, e.by));
        break;
    }
    this.save();
  }

  async onTool(legId: string, name: string, args: Record<string, unknown>): Promise<ToolReply> {
    const s = this.state;
    if (name === 'save_result') {
      const report = parseReport(args);
      if (!report) return { ok: false, message: 'outcome and summary are required' };
      if (s.delivery.doneAt) return { ok: true, message: 'Already delivered.' };
      s.report = report;
      this.save();
      return { ok: true, message: 'Saved.' };
    }
    if (s.phase !== 'live' || legId !== s.legId) return { ok: false, message: 'There is no live conversation.' };
    switch (name) {
      case 'press_keys':
        return this.pressKeys(legId, String(args.keys ?? ''));
      case 'ask_captain':
        return this.ask(String(args.question ?? ''));
      case 'leave_voicemail':
        return this.leaveVoicemail(legId, String(args.message ?? ''));
      default:
        return { ok: false, message: 'Unknown tool.' };
    }
  }

  async cancel(): Promise<void> {
    const s = this.state;
    if (s.phase === 'ended') return;
    s.end = 'cancelled';
    this.d.wakeReads();
    if (s.phase === 'queued') this.finish('cancelled');
    else s.hangUpAt = this.d.now();
    this.save();
    if (s.hangUpAt !== null) await this.tryHangUp();
  }

  async tick(): Promise<void> {
    const s = this.state;
    if (s.phase === 'queued') await this.dial();
    else if (s.phase === 'dialing' && s.legId === null && this.d.now() >= (s.dialedAt ?? 0) + START_TIMEOUT_MS) {
      this.finish(s.end ?? 'could-not-start', s.detail || 'Telnyx did not confirm the call');
    } else if (s.phase !== 'ended') {
      await this.guardLine();
      if (s.phase === 'voicemail') await this.speakVoicemail();
      if (s.phase === 'live') await this.followQuestions();
    }
    if (s.phase === 'ended') await this.closeOut();
    this.save();
  }

  nextWakeAt(): number | null {
    const s = this.state;
    const now = this.d.now();
    if (s.phase === 'queued') return now;
    if (s.phase === 'ended') {
      if (!s.settled) return now;
      return s.delivery.doneAt === null ? Math.max(s.delivery.nextAt, this.resultReadyAt()) : null;
    }
    if (s.legId === null) return (s.dialedAt ?? now) + START_TIMEOUT_MS;
    if (s.hangUpAt !== null) return s.hangUpAt;
    const at: number[] = [];
    if (s.answeredAt !== null) {
      at.push(this.deadline(), s.wrapUpSent ? this.deadline() : this.deadline() - WRAP_UP_MS);
      if (s.phase === 'live') at.push(s.lastHeardAt + SILENT_LINE_MS);
    }
    if (s.voicemail) at.push(s.voicemail.spokenAt ? s.voicemail.spokenAt + MESSAGE_TIMEOUT_MS : s.greetingOver ? now : s.voicemail.speakBy);
    if (s.phase === 'live' && this.openQuestion()) at.push(Math.max(now, this.nextReadAt));
    return at.length ? Math.min(...at) : now + START_TIMEOUT_MS;
  }

  private async dial(): Promise<void> {
    const s = this.state;
    const { brief } = s;
    if (this.d.now() >= s.createdAt + QUEUE_TIMEOUT_MS) return this.finish('could-not-start', 'the call waited too long to start');
    const [core, playbook] = await Promise.all([
      this.d.instructions.load('core', brief.language),
      this.d.instructions.load(brief.playbook, brief.language),
    ]);
    if (s.phase !== 'queued') return;
    s.instructions = [core, playbook].map(({ name, version, source }) => ({ name, version, source }));
    s.phase = 'dialing';
    s.dialedAt = this.d.now();
    this.save();
    const placed = await this.d.voice.placeCall({
      callId: s.callId,
      to: brief.number,
      from: s.callerId,
      language: brief.language,
      voice: s.voice,
      instructions: composeInstructions(core, playbook, brief),
      greeting: greetingFor(brief.language),
      ...(brief.transferNumber ? { transferNumber: brief.transferNumber } : {}),
      maxSeconds: brief.maxMinutes * 60,
    });
    if (placed.placed) {
      s.legId ??= placed.legId;
      if (s.hangUpAt !== null) await this.tryHangUp();
      return;
    }
    this.d.log(`call ${s.callId} was not placed: ${placed.error}`);
    s.detail = placed.error;
    if (placed.certain && s.legId === null) this.finish('could-not-start', placed.error);
  }

  private async guardLine(): Promise<void> {
    const s = this.state;
    const now = this.d.now();
    if (s.answeredAt !== null && s.hangUpAt === null) {
      if (now >= this.deadline()) this.endSoon('time-limit', now);
      else if (s.phase === 'live' && now >= s.lastHeardAt + SILENT_LINE_MS) this.endSoon('silent-line', now);
      else if (s.phase === 'live' && !s.wrapUpSent && now >= this.deadline() - WRAP_UP_MS) {
        s.wrapUpSent = true;
        await this.tell('wrap-up', 'The call ends in one minute. Sum up, agree on the next step, say goodbye and hang up.').catch(err => this.d.log(`wrap-up failed: ${(err as Error).message}`));
      }
    }
    if (s.hangUpAt !== null && s.legId !== null && now >= s.hangUpAt) {
      s.end ??= 'agent-stopped';
      if (s.hangUpTries >= MAX_HANG_UP_TRIES) this.finish(s.end);
      else await this.tryHangUp();
    }
  }

  private async tryHangUp(): Promise<void> {
    const s = this.state;
    if (!s.legId) return;
    s.hangUpAt = s.phase === 'ended' ? null : this.d.now() + HANG_UP_RETRY_MS;
    s.hangUpTries++;
    this.save();
    await this.d.voice.hangUp(s.legId).catch(err => this.d.log(`hang up failed: ${(err as Error).message}`));
  }

  private async pressKeys(legId: string, raw: string): Promise<ToolReply> {
    const s = this.state;
    const keys = raw.replace(/[\s,.-]/g, '');
    if (!KEYS.test(keys) || keys.length > MAX_KEYS) return { ok: false, message: `Use 1 to ${MAX_KEYS} keys: 0-9, *, # or w for a pause.` };
    const digits = keys.replace(/\D/g, '');
    if (hasCardNumber(s.keysPressed + digits)) return { ok: false, message: 'Card numbers are never entered. Say that Johan will pay himself.' };
    s.keysPressed = (s.keysPressed + digits).slice(-40);
    this.save();
    try {
      await this.d.voice.pressKeys(legId, keys);
      return { ok: true, message: `Pressed ${keys}. Listen to what the menu says next.` };
    } catch (err) {
      this.d.log(`press keys failed: ${(err as Error).message}`);
      return { ok: false, message: 'The keys could not be sent. Say the option instead.' };
    }
  }

  private ask(raw: string): ToolReply {
    const s = this.state;
    const text = redactCards(plainText(raw)).slice(0, 600);
    if (!text) return { ok: false, message: 'Write the question.' };
    if (this.waitingQuestion()) return { ok: false, message: 'You already asked something and are waiting for the answer. Stay on the line.' };
    if (s.questions.length >= MAX_QUESTIONS) return { ok: false, message: 'Too many questions in this call. Offer that Johan calls back.' };
    s.questions.push({ id: `q${s.questions.length + 1}`, text, askedAt: this.d.now(), cursor: null, nudged: false, timedOut: false, answer: null });
    this.nextReadAt = 0;
    this.d.wakeReads();
    this.save();
    return { ok: true, message: 'Asked. No answer yet. Say you are checking and will stay on the line. The answer arrives by itself, usually within a minute.' };
  }

  private async leaveVoicemail(legId: string, raw: string): Promise<ToolReply> {
    const s = this.state;
    const text = redactCards(plainText(raw)).slice(0, 600);
    if (!text) return { ok: false, message: 'Write the message.' };
    s.phase = 'voicemail';
    s.voicemail = { text, speakBy: this.d.now() + BEEP_WAIT_MS, spokenAt: null };
    this.d.wakeReads();
    this.save();
    await this.d.voice.stopAgent(legId).catch(err => this.d.log(`stopping the agent failed: ${(err as Error).message}`));
    return { ok: true, message: 'The message is being left and the call ends by itself. Say nothing more.' };
  }

  private async speakVoicemail(): Promise<void> {
    const s = this.state;
    const v = s.voicemail;
    const now = this.d.now();
    if (!v || !s.legId || s.hangUpAt !== null) return;
    if (v.spokenAt !== null) {
      if (now >= v.spokenAt + MESSAGE_TIMEOUT_MS) this.endSoon('voicemail-failed', now);
      return;
    }
    if (!s.greetingOver && now < v.speakBy) return;
    v.spokenAt = now;
    this.save();
    try {
      await this.d.voice.speakMessage(s.legId, v.text, s.brief.language, `${s.callId}-voicemail`);
    } catch (err) {
      this.d.log(`voicemail failed: ${(err as Error).message}`);
      this.endSoon('voicemail-failed', now);
    }
  }

  private async followQuestions(): Promise<void> {
    const s = this.state;
    const q = this.openQuestion();
    if (!q || s.hangUpAt !== null) return;
    const now = this.d.now();
    if (!q.timedOut && now >= q.askedAt + ANSWER_WAIT_MS) {
      q.timedOut = true;
      const offer = s.brief.transferNumber ? 'Offer that Johan calls back, or offer to transfer the call to him now.' : 'Offer that Johan calls back.';
      await this.tellAbout(q, 'late', `No answer came from Johan's team yet. ${offer} Do not decide it yourself.`);
      return;
    }
    if (!q.nudged && now >= q.askedAt + NUDGE_MS) {
      q.nudged = true;
      await this.tellAbout(q, 'wait', 'Still waiting for the answer. In a few words, tell the other person you are still checking, unless they are talking.');
      return;
    }
    if (now < this.nextReadAt) return;
    this.nextReadAt = now + READ_GAP_MS;
    try {
      if (q.cursor === null) {
        const { messageId } = await this.d.asking.send(s.brief.threadId, questionMessage(s, q, ANSWER_WAIT_MS / 1000), `${s.callId}-${q.id}`, 'now');
        q.cursor = messageId;
        this.nextReadAt = 0;
        this.save();
        return;
      }
      const nextStep = q.timedOut ? Infinity : q.askedAt + (q.nudged ? ANSWER_WAIT_MS : NUDGE_MS);
      const window = await this.d.asking.readAnswer(
        s.brief.threadId, q.cursor, q.id, Math.max(200, Math.min(READ_WINDOW_MS, nextStep - now)), this.d.readSignal(),
      );
      q.cursor = window.cursor;
      if (!window.answer) return;
      q.answer = plainText(window.answer).slice(0, 800);
      if (s.phase !== 'live') return;
      await this.tellAbout(q, 'answer', `${q.timedOut ? 'The late answer' : 'The answer'} from Johan's team to "${q.text}": ${q.answer} Use it now, in your own words.`);
    } catch (err) {
      this.d.log(`question ${q.id} failed, trying again: ${(err as Error).message}`);
    }
  }

  private async tellAbout(q: Question, step: string, text: string): Promise<void> {
    this.save();
    await this.tell(`${q.id}-${step}`, text).catch(err => this.d.log(`telling the agent failed: ${(err as Error).message}`));
  }

  private async tell(key: string, text: string): Promise<void> {
    const s = this.state;
    if (s.legId && s.phase === 'live') await this.d.voice.tellAgent(s.legId, text, `${s.callId}-${key}`, s.voice);
  }

  private async closeOut(): Promise<void> {
    const s = this.state;
    const now = this.d.now();
    if (!s.settled) {
      await this.settle();
      s.settled = true;
      this.save();
    }
    if (s.delivery.doneAt !== null || now < s.delivery.nextAt || now < this.resultReadyAt()) return;
    s.delivery.attempts++;
    s.delivery.nextAt = now + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (s.delivery.attempts - 1));
    this.save();
    try {
      await this.d.asking.send(s.brief.threadId, resultMessage(s), `${s.callId}-result`, 'when-free');
      s.delivery.doneAt = this.d.now();
    } catch (err) {
      this.d.log(`delivering the result of ${s.callId} failed, trying again: ${(err as Error).message}`);
    }
  }

  private settle(): Promise<void> {
    return this.d.settle(this.state.callId, costUsd(this.state));
  }

  private resultReadyAt(): number {
    const s = this.state;
    if (s.answeredAt === null || (s.report && s.agentDone)) return s.endedAt ?? 0;
    return (s.endedAt ?? 0) + REPORT_WAIT_MS;
  }

  private agentDone(turns: CallState['turns']): void {
    const s = this.state;
    s.agentDone = true;
    if (turns.length >= s.turns.length) s.turns = turns;
  }

  private endSoon(reason: EndReason, at: number, detail = ''): void {
    const s = this.state;
    s.end ??= reason;
    s.detail ||= detail;
    s.hangUpAt = at;
  }

  private finish(reason: EndReason, detail = ''): void {
    const s = this.state;
    s.end ??= reason;
    s.detail ||= detail;
    s.phase = 'ended';
    s.endedAt = this.d.now();
    s.hangUpAt = null;
    this.d.wakeReads();
  }

  private endingFor(cause: string, by: 'us' | 'them' | 'unknown'): EndReason {
    const s = this.state;
    if (s.answeredAt === null) return NOT_ANSWERED[cause] ?? 'could-not-start';
    if (s.phase === 'transferred') return 'transferred';
    if (s.phase === 'voicemail') return 'voicemail-failed';
    if (cause === 'time_limit') return 'time-limit';
    if (cause !== 'normal_clearing') return 'dropped';
    return by === 'us' ? 'finished' : 'they-hung-up';
  }

  private deadline(): number {
    return (this.state.answeredAt ?? 0) + this.state.brief.maxMinutes * 60_000;
  }

  private openQuestion(): Question | undefined {
    const q = this.state.questions.at(-1);
    return q && !q.answer ? q : undefined;
  }

  private waitingQuestion(): boolean {
    const q = this.openQuestion();
    return q !== undefined && !q.timedOut;
  }

  private save(): void {
    this.d.save(this.state);
  }
}
