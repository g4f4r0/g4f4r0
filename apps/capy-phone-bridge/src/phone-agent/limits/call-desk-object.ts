import { DurableObject } from 'cloudflare:workers';
import type { AgentEnv } from '../config';
import type { CachedDoc } from '../instructions/cached-source';
import { CALL_LIMITS } from './call-limits';
import { CallLedger, type LedgerEntry, type LedgerStore, type Reservation, type ReserveResult } from './call-ledger';

export class CallDesk extends DurableObject<AgentEnv> {
  private sql = this.ctx.storage.sql;
  private ledger = new CallLedger(this.store(), CALL_LIMITS);

  constructor(ctx: DurableObjectState, env: AgentEnv) {
    super(ctx, env);
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS ledger (call_id TEXT PRIMARY KEY, day TEXT NOT NULL, active INTEGER NOT NULL, entry TEXT NOT NULL);' +
        'CREATE INDEX IF NOT EXISTS ledger_day ON ledger (day);' +
        'CREATE TABLE IF NOT EXISTS instructions (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
    );
  }

  reserve(reservation: Reservation): ReserveResult {
    return this.ledger.reserve(reservation);
  }

  settle(callId: string, usd: number): void {
    this.ledger.settle(callId, usd);
  }

  getInstruction(key: string): CachedDoc | undefined {
    const row = this.sql.exec('SELECT value FROM instructions WHERE key = ?', key).toArray()[0];
    return row ? (JSON.parse(row.value as string) as CachedDoc) : undefined;
  }

  putInstruction(key: string, value: CachedDoc): void {
    this.sql.exec('INSERT OR REPLACE INTO instructions (key, value) VALUES (?, ?)', key, JSON.stringify(value));
  }

  private store(): LedgerStore {
    const read = (query: string, ...args: (string | number)[]) =>
      this.sql.exec(query, ...args).toArray().map(row => JSON.parse(row.entry as string) as LedgerEntry);
    return {
      get: callId => read('SELECT entry FROM ledger WHERE call_id = ?', callId)[0],
      put: e =>
        void this.sql.exec('INSERT OR REPLACE INTO ledger (call_id, day, active, entry) VALUES (?, ?, ?, ?)', e.callId, e.day, e.active ? 1 : 0, JSON.stringify(e)),
      forDay: day => read('SELECT entry FROM ledger WHERE day = ?', day),
      active: () => read('SELECT entry FROM ledger WHERE active = 1'),
    };
  }
}
