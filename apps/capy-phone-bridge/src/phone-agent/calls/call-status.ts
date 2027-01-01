import { warnings } from './call-messages';
import { costUsd, minutesUsed, type AgentReport, type CallState, type EndReason, type Phase } from './call-state';

export interface CallStatus {
  callId: string;
  phase: Phase;
  ending: EndReason | null;
  detail: string;
  minutes: number;
  costUsd: number;
  questions: { id: string; text: string; answered: boolean }[];
  result: AgentReport | null;
  checks: string[];
  transcript: { who: string; text: string }[];
  resultDelivered: boolean;
}

export const callStatus = (s: CallState): CallStatus => ({
  callId: s.callId,
  phase: s.phase,
  ending: s.end,
  detail: s.detail,
  minutes: minutesUsed(s),
  costUsd: Number(costUsd(s).toFixed(4)),
  questions: s.questions.map(q => ({ id: q.id, text: q.text, answered: q.answer !== null })),
  result: s.report,
  checks: s.phase === 'ended' ? warnings(s) : [],
  transcript: s.turns.map(({ who, text }) => ({ who, text })),
  resultDelivered: s.delivery.doneAt !== null,
});
