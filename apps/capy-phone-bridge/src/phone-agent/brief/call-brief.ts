export const LANGUAGES = ['en', 'es'] as const;
export type Language = (typeof LANGUAGES)[number];

export const PLAYBOOKS = ['hotel', 'customer-service'] as const;
export type PlaybookName = (typeof PLAYBOOKS)[number];

export interface PriceLimit {
  amount: number;
  currency: string;
  kind: 'at-most' | 'at-least';
}

export interface CallBrief {
  requestKey: string;
  threadId: string;
  number: string;
  language: Language;
  playbook: PlaybookName;
  goal: string;
  facts: string[];
  mayAccept: string[];
  neverSay: string[];
  approval: string;
  maxMinutes: number;
  priceLimit?: PriceLimit;
  transferNumber?: string;
  voice?: string;
}

export type BriefResult = { ok: true; brief: CallBrief } | { ok: false; error: string };

const THREAD_ID = /^jam_[0-9A-Za-z]{10,40}$/;
const REQUEST_KEY = /^[\w.:-]{8,120}$/;
const E164 = /^\+[1-9]\d{3,14}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_TEXT = 1500;
const MAX_ITEM = 500;
const MAX_ITEMS = 25;
const DEFAULT_MINUTES = 15;

const FIELDS = new Set<string>([
  'requestKey', 'threadId', 'number', 'language', 'playbook', 'goal', 'facts', 'mayAccept', 'neverSay', 'approval',
  'maxMinutes', 'priceLimit', 'transferNumber', 'voice',
] satisfies (keyof CallBrief)[]);

class BriefError extends Error {}

const text = (value: unknown, field: string, max: number): string => {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean || clean.length > max) throw new BriefError(`${field} is required and must be at most ${max} characters`);
  return clean;
};

const list = (value: unknown, field: string, required: boolean): string[] => {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.length > MAX_ITEMS || (required && !value.length)) {
    throw new BriefError(`${field} must be a list of ${required ? '1' : '0'} to ${MAX_ITEMS} short texts`);
  }
  return value.map((item, i) => text(item, `${field}[${i}]`, MAX_ITEM));
};

const oneOf = <T extends string>(value: unknown, field: string, allowed: readonly T[]): T => {
  if (!allowed.includes(value as T)) throw new BriefError(`${field} must be one of ${allowed.join(', ')}`);
  return value as T;
};

const matching = (value: unknown, field: string, pattern: RegExp, hint: string): string => {
  if (typeof value !== 'string' || !pattern.test(value)) throw new BriefError(`${field} must be ${hint}`);
  return value;
};

const phone = (value: unknown, field: string): string =>
  matching(typeof value === 'string' ? value.replace(/[\s().-]/g, '') : value, field, E164, 'a full number with country code, like +34911234567');

const priceLimit = (value: unknown): PriceLimit | undefined => {
  if (value === undefined) return undefined;
  const raw = (value ?? {}) as Record<string, unknown>;
  if (typeof raw.amount !== 'number' || !Number.isFinite(raw.amount) || raw.amount < 0) {
    throw new BriefError('priceLimit.amount must be a number of zero or more');
  }
  return {
    amount: raw.amount,
    currency: matching(raw.currency, 'priceLimit.currency', CURRENCY, 'a three-letter code like EUR'),
    kind: oneOf(raw.kind, 'priceLimit.kind', ['at-most', 'at-least']),
  };
};

export function parseBrief(input: unknown, maxMinutesAllowed: number): BriefResult {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BriefError('the brief must be a JSON object');
    const raw = input as Record<string, unknown>;
    const unknown = Object.keys(raw).filter(key => !FIELDS.has(key));
    if (unknown.length) throw new BriefError(`unknown fields: ${unknown.join(', ')}`);
    const maxMinutes = raw.maxMinutes ?? Math.min(DEFAULT_MINUTES, maxMinutesAllowed);
    if (!Number.isInteger(maxMinutes) || (maxMinutes as number) < 1 || (maxMinutes as number) > maxMinutesAllowed) {
      throw new BriefError(`maxMinutes must be a whole number from 1 to ${maxMinutesAllowed}`);
    }
    const limit = priceLimit(raw.priceLimit);
    return {
      ok: true,
      brief: {
        requestKey: matching(raw.requestKey, 'requestKey', REQUEST_KEY, '8 to 120 letters, digits, dots, colons or dashes'),
        threadId: matching(raw.threadId, 'threadId', THREAD_ID, 'a Capy thread id like jam_...'),
        number: phone(raw.number, 'number'),
        language: oneOf(raw.language, 'language', LANGUAGES),
        playbook: oneOf(raw.playbook, 'playbook', PLAYBOOKS),
        goal: text(raw.goal, 'goal', MAX_TEXT),
        facts: list(raw.facts, 'facts', true),
        mayAccept: list(raw.mayAccept, 'mayAccept', true),
        neverSay: list(raw.neverSay, 'neverSay', false),
        approval: text(raw.approval, 'approval', MAX_ITEM),
        maxMinutes: maxMinutes as number,
        ...(limit ? { priceLimit: limit } : {}),
        ...(raw.transferNumber === undefined ? {} : { transferNumber: phone(raw.transferNumber, 'transferNumber') }),
        ...(raw.voice === undefined ? {} : { voice: text(raw.voice, 'voice', 40) }),
      },
    };
  } catch (err) {
    if (err instanceof BriefError) return { ok: false, error: err.message };
    throw err;
  }
}
