import { CAPY_API_BASE, TIMEZONE } from '../config';
import type { PhoneCall } from './calls/phone-call-object';
import { CALL_LIMITS, type CallLimits } from './limits/call-limits';
import type { CallDesk } from './limits/call-desk-object';

export interface AgentEnv {
  PHONE_CALLS: DurableObjectNamespace<PhoneCall>;
  CALL_DESK: DurableObjectNamespace<CallDesk>;
  TELNYX_API_KEY: string;
  TELNYX_PUBLIC_KEY: string;
  TELNYX_PHONE_NUMBER: string;
  CALLER_PHONE_NUMBER: string;
  CAPY_API_KEY: string;
  PHONE_AGENT_TOKEN?: string;
  PHONE_AGENT_CONNECTION_ID?: string;
  PHONE_AGENT_PUBLIC_URL?: string;
  PHONE_AGENT_VOICE?: string;
  PHONE_AGENT_ASSISTANTS?: string;
  PHONE_AGENT_CALLER_IDS?: string;
  PHONE_AGENT_NOTION_PAGES?: string;
  PHONE_AGENT_NOTION_TOKEN?: string;
  TELNYX_API_BASE?: string;
  CAPY_API_BASE?: string;
}

export interface AgentConfig {
  connectionId: string;
  publicUrl: string;
  telnyxApiBase: string;
  capyApiBase: string;
  timezone: string;
  defaultVoice: string;
  assistantIds: Record<string, string>;
  defaultCallerId: string;
  callerIds: Record<string, string>;
  transferNumber: string;
  notionPages: Record<string, string>;
  limits: CallLimits;
}

const stringMap = (raw: string | undefined, name: string): Record<string, string> => {
  if (!raw?.trim()) return {};
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(v => typeof v !== 'string')) {
    throw new Error(`${name} must be a JSON object of texts`);
  }
  return value as Record<string, string>;
};

export function parseAgentConfig(env: AgentEnv): AgentConfig {
  return {
    connectionId: env.PHONE_AGENT_CONNECTION_ID?.trim() ?? '',
    publicUrl: env.PHONE_AGENT_PUBLIC_URL?.trim().replace(/\/$/, '') ?? '',
    telnyxApiBase: env.TELNYX_API_BASE ?? 'https://api.telnyx.com/v2',
    capyApiBase: env.CAPY_API_BASE ?? CAPY_API_BASE,
    timezone: TIMEZONE,
    defaultVoice: env.PHONE_AGENT_VOICE?.trim() || 'grok',
    assistantIds: stringMap(env.PHONE_AGENT_ASSISTANTS, 'PHONE_AGENT_ASSISTANTS'),
    defaultCallerId: env.TELNYX_PHONE_NUMBER,
    callerIds: stringMap(env.PHONE_AGENT_CALLER_IDS, 'PHONE_AGENT_CALLER_IDS'),
    transferNumber: env.CALLER_PHONE_NUMBER,
    notionPages: stringMap(env.PHONE_AGENT_NOTION_PAGES, 'PHONE_AGENT_NOTION_PAGES'),
    limits: CALL_LIMITS,
  };
}
