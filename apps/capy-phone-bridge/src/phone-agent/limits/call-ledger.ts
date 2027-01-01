import type { CallLimits } from './call-limits';

export interface LedgerEntry {
  callId: string;
  briefHash: string;
  day: string;
  active: boolean;
  usd: number;
  expiresAt: number;
}

export interface LedgerStore {
  get(callId: string): LedgerEntry | undefined;
  put(entry: LedgerEntry): void;
  forDay(day: string): LedgerEntry[];
  active(): LedgerEntry[];
}

export interface Reservation {
  callId: string;
  briefHash: string;
  day: string;
  worstCaseUsd: number;
  now: number;
  expiresAt: number;
}

export type ReserveResult =
  | { ok: true; repeated: boolean }
  | { ok: false; reason: 'key-reused' | 'too-many-calls' | 'daily-calls' | 'daily-spend'; error: string };

export class CallLedger {
  constructor(private store: LedgerStore, private limits: CallLimits) {}

  reserve(r: Reservation): ReserveResult {
    const known = this.store.get(r.callId);
    if (known) {
      if (known.briefHash === r.briefHash) return { ok: true, repeated: true };
      return { ok: false, reason: 'key-reused', error: 'this requestKey was already used for a different brief' };
    }
    const { maxConcurrentCalls, maxCallsPerDay, maxSpendPerDayUsd } = this.limits;
    if (this.store.active().filter(e => e.expiresAt > r.now).length >= maxConcurrentCalls) {
      return { ok: false, reason: 'too-many-calls', error: `${maxConcurrentCalls} calls are already running` };
    }
    const today = this.store.forDay(r.day);
    if (today.length >= maxCallsPerDay) {
      return { ok: false, reason: 'daily-calls', error: `the limit of ${maxCallsPerDay} calls per day is reached` };
    }
    const committed = today.reduce((sum, e) => sum + e.usd, 0);
    if (committed + r.worstCaseUsd > maxSpendPerDayUsd) {
      return {
        ok: false,
        reason: 'daily-spend',
        error: `this call could cost ${r.worstCaseUsd.toFixed(2)} USD and ${committed.toFixed(2)} of today's ${maxSpendPerDayUsd} USD is taken; use fewer minutes or wait`,
      };
    }
    this.store.put({ callId: r.callId, briefHash: r.briefHash, day: r.day, active: true, usd: r.worstCaseUsd, expiresAt: r.expiresAt });
    return { ok: true, repeated: false };
  }

  settle(callId: string, usd: number): void {
    const entry = this.store.get(callId);
    if (entry) this.store.put({ ...entry, active: false, usd });
  }
}
