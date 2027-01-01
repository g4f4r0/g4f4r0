import { plainText } from '../../text/plain-text';
import { MESSAGE_VOICE, VOICE_PRESETS } from '../voice-presets';
import type { PlaceCall, PlacedCall, VoiceProvider } from '../voice-provider';

export interface TelnyxOptions {
  apiKey: string;
  apiBase: string;
  connectionId: string;
  publicUrl: string;
  assistantIds: Record<string, string>;
}

const TIMEOUT_MS = 10_000;
const RING_SECONDS = 45;

export function createTelnyxVoiceProvider(o: TelnyxOptions, fetcher: typeof fetch = fetch): VoiceProvider {
  const post = (path: string, body: object) =>
    fetcher(`${o.apiBase}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  const action = async (legId: string, name: string, body: object = {}): Promise<void> => {
    const res = await post(`/calls/${encodeURIComponent(legId)}/actions/${name}`, body);
    if (!res.ok) throw new Error(`telnyx ${name} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  };

  return {
    placeCall: async (call: PlaceCall): Promise<PlacedCall> => {
      const preset = VOICE_PRESETS[call.voice];
      try {
        const res = await post('/calls', {
          connection_id: o.connectionId,
          to: call.to,
          from: call.from,
          command_id: call.callId,
          webhook_url: `${o.publicUrl}/agent/telnyx/events/${call.callId}`,
          timeout_secs: RING_SECONDS,
          time_limit_secs: call.maxSeconds,
          answering_machine_detection: 'premium',
          assistant: {
            id: o.assistantIds[call.voice],
            instructions: call.instructions,
            greeting: call.greeting,
            voice_settings: { voice: preset.voice[call.language] },
            dynamic_variables: { call_id: call.callId, caller_id: call.from, transfer_number: call.transferNumber ?? '' },
          },
        });
        if (!res.ok) {
          const error = `telnyx answered ${res.status}: ${(await res.text()).slice(0, 200)}`;
          return { placed: false, certain: res.status < 500, error };
        }
        return { placed: true, legId: ((await res.json()) as { data: { call_control_id: string } }).data.call_control_id };
      } catch (err) {
        return { placed: false, certain: false, error: (err as Error).message };
      }
    },
    hangUp: legId => action(legId, 'hangup'),
    pressKeys: (legId, digits) => action(legId, 'send_dtmf', { digits }),
    tellAgent: (legId, text, key, voice) =>
      action(legId, 'ai_assistant_add_messages', {
        messages: [{ role: 'system', content: plainText(text) }],
        command_id: key,
        ...(VOICE_PRESETS[voice].canForceReply ? { trigger_response: true } : {}),
      }),
    stopAgent: legId => action(legId, 'ai_assistant_stop'),
    speakMessage: (legId, text, language, key) =>
      action(legId, 'speak', {
        payload: plainText(text),
        payload_type: 'text',
        voice: MESSAGE_VOICE[language].voice,
        language: MESSAGE_VOICE[language].locale,
        command_id: key,
      }),
  };
}
