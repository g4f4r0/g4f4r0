import type { Language } from '../brief/call-brief';

export interface VoicePreset {
  assistantName: string;
  model: string;
  voice: Record<Language, string>;
  kind: 'speech-to-speech' | 'text-pipeline';
  canForceReply: boolean;
  llmKeyRef?: string;
  usdPerMinute: number;
}

const ULTRA_SPANISH = 'Telnyx.Ultra.538a8872-3799-4df5-b373-b78493b766c6';
const ULTRA_ENGLISH = 'Telnyx.Ultra.47c38ca4-5f35-497b-b1a3-415245fb35e1';

export const HELPER_MODEL = 'zai-org/GLM-5.3-Flash';

export const MESSAGE_VOICE: Record<Language, { voice: string; locale: string }> = {
  en: { voice: ULTRA_ENGLISH, locale: 'en-US' },
  es: { voice: ULTRA_SPANISH, locale: 'es-ES' },
};

export const VOICE_PRESETS: Record<string, VoicePreset> = {
  grok: {
    assistantName: 'capy-phone-agent-grok',
    model: 'xai/grok-voice-3.0',
    voice: { en: 'GrokVoice.eve', es: 'GrokVoice.eve' },
    kind: 'speech-to-speech',
    canForceReply: true,
    // Telnyx lists 0.005 and does not say whether xAI's 0.08 is added, so both are counted, plus the helper model.
    usdPerMinute: 0.1,
  },
  included: {
    assistantName: 'capy-phone-agent-included',
    model: HELPER_MODEL,
    voice: { en: ULTRA_ENGLISH, es: ULTRA_SPANISH },
    kind: 'text-pipeline',
    canForceReply: true,
    usdPerMinute: 0.07,
  },
  'gpt-live': {
    assistantName: 'capy-phone-agent-gpt-live',
    model: 'openai/gpt-live-1.1',
    voice: { en: 'OpenAILive.marin', es: 'OpenAILive.marin' },
    kind: 'speech-to-speech',
    canForceReply: false,
    llmKeyRef: 'openai-live-key',
    usdPerMinute: 0.1,
  },
};
