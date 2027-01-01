import { DurableObject } from 'cloudflare:workers';
import { createCapyThreadChannel } from '../asking/capy-thread-channel';
import { parseAgentConfig, type AgentEnv } from '../config';
import { createCachedSource } from '../instructions/cached-source';
import type { InstructionSource } from '../instructions/instruction-source';
import type { CallDesk } from '../limits/call-desk-object';
import { createNotionSource } from '../instructions/notion-source';
import { repoSource } from '../instructions/repo-source';
import { createTelnyxVoiceProvider } from '../voice/telnyx/telnyx-voice-provider';
import type { CallEvent } from '../voice/voice-provider';
import { CallSession, type ToolReply } from './call-session';
import { newCallState, type CallState } from './call-state';
import { callStatus, type CallStatus } from './call-status';

const KEEP_MS = 30 * 86_400_000;
const RETRY_MS = 2000;
const MIN_DELAY_MS = 20;

export class PhoneCall extends DurableObject<AgentEnv> {
  private session: CallSession | null = null;
  private reads = new AbortController();

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const state = await ctx.storage.get<CallState>('state');
      if (state) this.session = this.open(state);
    });
  }

  async start(input: Pick<CallState, 'callId' | 'brief' | 'voice' | 'callerId' | 'usdPerMinute'>): Promise<CallStatus> {
    if (!this.session) {
      const state = newCallState(input, Date.now());
      this.session = this.open(state);
      await this.ctx.storage.put('state', state);
      await this.ctx.storage.setAlarm(Date.now());
    }
    return callStatus(this.session.state);
  }

  async status(): Promise<CallStatus | null> {
    return this.session && callStatus(this.session.state);
  }

  async cancel(): Promise<CallStatus | null> {
    await this.run(s => s.cancel());
    return this.status();
  }

  async event(event: CallEvent): Promise<void> {
    await this.run(s => s.onEvent(event));
  }

  async tool(legId: string, name: string, args: Record<string, unknown>): Promise<ToolReply> {
    return (await this.run(s => s.onTool(legId, name, args))) ?? { ok: false, message: 'Unknown call.' };
  }

  async alarm(): Promise<void> {
    const state = this.session?.state;
    if (!state) return;
    if (state.endedAt !== null && Date.now() >= state.endedAt + KEEP_MS) {
      const brief = { ...state.brief, goal: '', facts: [], mayAccept: [], neverSay: [], approval: '' };
      await this.ctx.storage.put('state', { ...state, brief, turns: [], questions: [], report: null, voicemail: null });
      return;
    }
    await this.run(s => s.tick());
  }

  private async run<T>(work: (session: CallSession) => Promise<T>): Promise<T | undefined> {
    if (!this.session) return undefined;
    let failed = false;
    try {
      return await work(this.session);
    } catch (err) {
      failed = true;
      console.log(`phone call step failed: ${(err as Error).message}`);
      return undefined;
    } finally {
      const now = Date.now();
      const next = this.session.nextWakeAt() ?? (this.session.state.endedAt ?? now) + KEEP_MS;
      await this.ctx.storage.setAlarm(Math.max(next, now + (failed ? RETRY_MS : MIN_DELAY_MS)));
    }
  }

  private open(state: CallState): CallSession {
    const cfg = parseAgentConfig(this.env);
    const desk = this.env.CALL_DESK.get(this.env.CALL_DESK.idFromName('main'));
    const log = (message: string) => console.log(message);
    return new CallSession(state, {
      voice: createTelnyxVoiceProvider({
        apiKey: this.env.TELNYX_API_KEY,
        apiBase: cfg.telnyxApiBase,
        connectionId: cfg.connectionId,
        publicUrl: cfg.publicUrl,
        assistantIds: cfg.assistantIds,
      }),
      asking: createCapyThreadChannel(this.env.CAPY_API_KEY, cfg.capyApiBase),
      instructions: this.instructions(cfg.notionPages, desk, log),
      now: () => Date.now(),
      save: s => void this.ctx.storage.put('state', s),
      settle: async (callId, usd) => desk.settle(callId, usd),
      readSignal: () => (this.reads = new AbortController()).signal,
      wakeReads: () => this.reads.abort(),
      log,
    });
  }

  private instructions(pages: Record<string, string>, desk: DurableObjectStub<CallDesk>, log: (m: string) => void): InstructionSource {
    const token = this.env.PHONE_AGENT_NOTION_TOKEN;
    if (!token || !Object.keys(pages).length) return repoSource;
    return createCachedSource(
      createNotionSource(token, pages),
      repoSource,
      { get: async key => desk.getInstruction(key), put: async (key, value) => desk.putInstruction(key, value) },
      () => Date.now(),
      log,
    );
  }
}
