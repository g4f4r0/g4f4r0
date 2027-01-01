import type { CallEvent, Turn } from '../voice-provider';

interface TelnyxMessage {
  role?: string;
  content?: unknown;
  timestamp?: string;
}

const MACHINE: Record<string, 'human' | 'machine' | 'fax'> = {
  human: 'human',
  human_residence: 'human',
  human_business: 'human',
  machine: 'machine',
  fax_detected: 'fax',
};

const turns = (messages: unknown, fallbackTime: string): Turn[] =>
  (Array.isArray(messages) ? (messages as TelnyxMessage[]) : []).flatMap(m => {
    const text = typeof m.content === 'string' ? m.content.trim() : '';
    if (!text || (m.role !== 'assistant' && m.role !== 'user')) return [];
    return [{ who: m.role === 'assistant' ? ('agent' as const) : ('other' as const), text, at: m.timestamp ?? fallbackTime }];
  });

export function parseTelnyxEvent(body: unknown): CallEvent | null {
  const data = (body as { data?: { id?: string; event_type?: string; occurred_at?: string; payload?: Record<string, unknown> } } | null)?.data;
  const p = data?.payload;
  const legId = p?.call_control_id;
  if (!data?.event_type || !data.id || !p || typeof legId !== 'string') return null;
  const base = { id: data.id, legId };
  const at = data.occurred_at ?? '';
  switch (data.event_type) {
    case 'call.initiated':
      return { ...base, type: 'ringing' };
    case 'call.answered':
      return { ...base, type: 'answered' };
    case 'call.machine.detection.ended':
    case 'call.machine.premium.detection.ended':
      return { ...base, type: 'machine-check', result: MACHINE[String(p.result)] ?? 'unknown' };
    case 'call.machine.greeting.ended':
    case 'call.machine.premium.greeting.ended':
      return { ...base, type: 'greeting-over' };
    case 'call.conversation.start_failed':
      return { ...base, type: 'agent-failed' };
    case 'call.conversation.messages_added':
      return { ...base, type: 'said', turns: turns(p.messages, at) };
    case 'call.conversation.ended':
      return { ...base, type: 'agent-done', turns: turns(p.messages, at) };
    case 'call.speak.ended':
      return { ...base, type: 'message-spoken' };
    case 'call.bridged':
      return { ...base, type: 'connected-to-transfer' };
    case 'call.hangup':
      return {
        ...base,
        type: 'hung-up',
        cause: String(p.hangup_cause ?? 'unspecified'),
        by: p.hangup_source === 'caller' ? 'us' : p.hangup_source === 'callee' ? 'them' : 'unknown',
      };
    case 'call.cost': {
      const usd = Number(p.total_cost);
      return p.status === 'success' && Number.isFinite(usd) ? { ...base, type: 'cost', usd } : null;
    }
    default:
      return null;
  }
}
