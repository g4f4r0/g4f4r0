import type { Language } from '../brief/call-brief';

export interface Turn {
  who: 'agent' | 'other';
  text: string;
  at: string;
}

export type CallEvent = { id: string; legId: string } & (
  | { type: 'ringing' }
  | { type: 'answered' }
  | { type: 'machine-check'; result: 'human' | 'machine' | 'fax' | 'unknown' }
  | { type: 'greeting-over' }
  | { type: 'agent-failed' }
  | { type: 'said'; turns: Turn[] }
  | { type: 'agent-done'; turns: Turn[] }
  | { type: 'message-spoken' }
  | { type: 'connected-to-transfer' }
  | { type: 'hung-up'; cause: string; by: 'us' | 'them' | 'unknown' }
  | { type: 'cost'; usd: number }
);

export interface PlaceCall {
  callId: string;
  to: string;
  from: string;
  language: Language;
  voice: string;
  instructions: string;
  greeting: string;
  transferNumber?: string;
  maxSeconds: number;
}

export type PlacedCall = { placed: true; legId: string } | { placed: false; certain: boolean; error: string };

export interface VoiceProvider {
  placeCall(call: PlaceCall): Promise<PlacedCall>;
  hangUp(legId: string): Promise<void>;
  pressKeys(legId: string, keys: string): Promise<void>;
  tellAgent(legId: string, text: string, key: string, voice: string): Promise<void>;
  stopAgent(legId: string): Promise<void>;
  speakMessage(legId: string, text: string, language: Language, key: string): Promise<void>;
}
