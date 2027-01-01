import type { Language, PlaybookName } from '../brief/call-brief';

export type InstructionName = 'core' | PlaybookName;

export interface InstructionDoc {
  name: InstructionName;
  language: Language;
  text: string;
  version: string;
  source: 'repo' | 'notion';
}

export interface InstructionSource {
  load(name: InstructionName, language: Language): Promise<InstructionDoc>;
}

export const instructionKey = (name: InstructionName, language: Language): string => `${name}.${language}`;

export async function textVersion(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...hash.slice(0, 6)].map(b => b.toString(16).padStart(2, '0')).join('');
}
