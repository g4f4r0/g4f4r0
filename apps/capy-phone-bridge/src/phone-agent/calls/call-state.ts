import type { CallBrief } from '../brief/call-brief';
import type { Turn } from '../voice/voice-provider';

export type Phase = 'queued' | 'dialing' | 'ringing' | 'live' | 'voicemail' | 'transferred' | 'ended';

export type EndReason =
  | 'finished'
  | 'they-hung-up'
  | 'dropped'
  | 'no-answer'
  | 'busy'
  | 'rejected'
  | 'wrong-number'
  | 'voicemail-left'
  | 'voicemail-failed'
  | 'fax'
  | 'transferred'
  | 'agent-stopped'
  | 'silent-line'
  | 'time-limit'
  | 'cancelled'
  | 'could-not-start';

export interface Question {
  id: string;
  text: string;
  askedAt: number;
  cursor: string | null;
  nudged: boolean;
  timedOut: boolean;
  answer: string | null;
}

export interface AgentReport {
  outcome: string;
  summary: string;
  agreedPrice?: number;
  currency?: string;
  agreedDate?: string;
  contactName?: string;
  reference?: string;
  openPoints: string[];
}

export interface CallState {
  callId: string;
  brief: CallBrief;
  voice: string;
  callerId: string;
  usdPerMinute: number;
  phase: Phase;
  createdAt: number;
  dialedAt: number | null;
  legId: string | null;
  answeredAt: number | null;
  endedAt: number | null;
  end: EndReason | null;
  detail: string;
  answeredBy: 'human' | 'machine' | 'fax' | 'unknown' | null;
  greetingOver: boolean;
  lastHeardAt: number;
  hangUpAt: number | null;
  hangUpTries: number;
  wrapUpSent: boolean;
  voicemail: { text: string; speakBy: number; spokenAt: number | null } | null;
  keysPressed: string;
  turns: Turn[];
  questions: Question[];
  report: AgentReport | null;
  agentDone: boolean;
  instructions: { name: string; version: string; source: string }[];
  reportedUsd: number;
  settled: boolean;
  delivery: { attempts: number; nextAt: number; doneAt: number | null };
  seen: string[];
}

export function newCallState(input: Pick<CallState, 'callId' | 'brief' | 'voice' | 'callerId' | 'usdPerMinute'>, now: number): CallState {
  return {
    ...input,
    phase: 'queued',
    createdAt: now,
    dialedAt: null,
    legId: null,
    answeredAt: null,
    endedAt: null,
    end: null,
    detail: '',
    answeredBy: null,
    greetingOver: false,
    lastHeardAt: now,
    hangUpAt: null,
    hangUpTries: 0,
    wrapUpSent: false,
    voicemail: null,
    keysPressed: '',
    turns: [],
    questions: [],
    report: null,
    agentDone: false,
    instructions: [],
    reportedUsd: 0,
    settled: false,
    delivery: { attempts: 0, nextAt: 0, doneAt: null },
    seen: [],
  };
}

export const minutesUsed = (s: CallState): number =>
  s.answeredAt === null ? 0 : Math.max(1, Math.ceil(((s.endedAt ?? s.answeredAt) - s.answeredAt) / 60_000));

export const costUsd = (s: CallState): number => Math.max(s.reportedUsd, minutesUsed(s) * s.usdPerMinute);
