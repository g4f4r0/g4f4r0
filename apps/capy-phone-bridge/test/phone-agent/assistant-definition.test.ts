import { describe, expect, it } from 'vitest';
import { buildAssistant } from '../../src/phone-agent/voice/telnyx/assistant-definition';
import { HELPER_MODEL, VOICE_PRESETS } from '../../src/phone-agent/voice/voice-presets';

const build = (name: string) => buildAssistant(VOICE_PRESETS[name], { baseUrl: 'https://bridge.test', helperModel: HELPER_MODEL });

describe('the Telnyx assistant', () => {
  it.each(Object.keys(VOICE_PRESETS))('%s never records, keeps talking to machines and hands over every message', name => {
    expect(build(name).telephony_settings).toMatchObject({
      recording_settings: { enabled: false },
      voicemail_detection: { on_voicemail_detected: { action: 'continue_assistant' } },
      send_conversation_message_events: true,
    });
  });

  it.each(Object.keys(VOICE_PRESETS))('%s has all the tools and no payment tool', name => {
    const tools = build(name).tools.map(t => ('webhook' in t ? t.webhook.name : t.type));
    expect(tools).toEqual(['press_keys', 'ask_captain', 'leave_voicemail', 'save_result', 'transfer', 'hangup']);
  });

  it('gives speech models a helper that runs the tools, and lets the text pipeline run them itself', () => {
    expect(build('grok')).toMatchObject({ model: 'xai/grok-voice-3.0', delegation_settings: { enabled: true, model: HELPER_MODEL } });
    expect(build('included')).toMatchObject({ delegation_settings: { enabled: false }, transcription: { model: 'deepgram/flux' } });
    expect(build('gpt-live')).toMatchObject({ model: 'openai/gpt-live-1.1', llm_api_key_ref: 'openai-live-key' });
  });
});
