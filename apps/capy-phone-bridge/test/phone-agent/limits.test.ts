import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALL_LIMITS } from '../../src/phone-agent/limits/call-limits';
import { checkNumber, rateFor } from '../../src/phone-agent/limits/number-policy';
import { brief, makeWorld, THREAD } from './phone-world';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const london = (overrides = {}) => brief({ number: '+442079460000', language: 'en', transferNumber: undefined, ...overrides });

describe('which numbers may be called', () => {
  it.each(['+34911234567', '+34612345678', '+442079460000', '+443301234567', '+31201234567', '+31881234567', '+3225123456', '+13075550145'])('allows %s', number => {
    expect(rateFor(number, '+13075550107', CALL_LIMITS).ok).toBe(true);
  });

  it.each([
    ['emergency', ['+34112', '+34061', '+44999', '+1911', '+31112', '+3212']],
    ['premium', ['+34803123456', '+449061234567', '+448701234567', '+319001234567', '+3290212345', '+19005551234']],
    ['special rate', ['+34902123456', '+34900123456', '+34704123456', '+3278151515', '+18005551234']],
    ['other countries', ['+14165550123', '+18095551234', '+33123456789', '+5350123456']],
  ])('refuses %s numbers', (_name, numbers) => {
    for (const number of numbers) expect(rateFor(number, '+13075550107', CALL_LIMITS), number).toMatchObject({ ok: false });
  });

  it('knows that a Spanish landline costs far more from a US number than from a Spanish one', () => {
    expect(checkNumber('+34911234567')).toMatchObject({ country: 'ES', line: 'landline' });
    expect(rateFor('+34911234567', '+13075550107', CALL_LIMITS)).toEqual({ ok: true, usdPerMinute: 0.4001 });
    expect(rateFor('+34911234567', '+34910000072', CALL_LIMITS)).toEqual({ ok: true, usdPerMinute: 0.0118 });
  });
});

describe('over-limit calls', () => {
  it.each([
    [{ number: '+34112' }, 403],
    [{ number: '+34803123456' }, 403],
    [{ number: '+33123456789' }, 403],
    [{ maxMinutes: 46 }, 400],
    [{ transferNumber: '+34612345678' }, 400],
  ])('refuses %j before anything is dialed', async (overrides, status) => {
    const w = await makeWorld();
    expect((await w.api('POST', '/calls', brief(overrides))).status).toBe(status);
    await w.pass(1000);
    expect(w.telnyx).toHaveLength(0);
    expect(w.posts).toHaveLength(0);
  });

  it('refuses a call above the number of calls at once, and frees the place afterwards', async () => {
    const w = await makeWorld();
    const calls = [];
    for (let i = 0; i < CALL_LIMITS.maxConcurrentCalls; i++) calls.push(await w.place(london({ maxMinutes: 2 })));
    expect(await w.api('POST', '/calls', london({ maxMinutes: 2 }))).toMatchObject({ status: 429, body: { error: expect.stringContaining('already running') } });
    await calls[0].event('call.hangup', { hangup_cause: 'user_busy' });
    await w.pass(1000);
    expect((await w.api('POST', '/calls', london({ maxMinutes: 2 }))).status).toBe(202);
  });

  it('refuses a call above the calls per day and allows it again the next day', async () => {
    const w = await makeWorld();
    for (let i = 0; i < CALL_LIMITS.maxCallsPerDay; i++) {
      const call = await w.place(london({ maxMinutes: 1 }));
      await call.event('call.hangup', { hangup_cause: 'user_busy' });
      await w.pass(1000);
    }
    expect(await w.api('POST', '/calls', london({ maxMinutes: 1 }))).toMatchObject({ status: 429, body: { error: expect.stringContaining('per day') } });
    await w.pass(86_400_000);
    expect((await w.api('POST', '/calls', london({ maxMinutes: 1 }))).status).toBe(202);
  });

  it('counts the worst case of running calls against the daily spend', async () => {
    const w = await makeWorld({ PHONE_AGENT_CALLER_IDS: '' });
    const long = { transferNumber: undefined, maxMinutes: 15 };
    const first = await w.place(long);
    expect(await w.api('POST', '/calls', brief(long))).toMatchObject({ status: 429, body: { error: expect.stringContaining('USD') } });
    await first.pickUp();
    await w.pass(90_000);
    await first.hangUp();
    await w.pass(60_000);
    expect((await w.status(first.callId)).costUsd).toBeCloseTo(2 * (0.4001 + 0.1), 3);
    expect((await w.api('POST', '/calls', brief(long))).status).toBe(202);
  });

  it('uses the cost Telnyx reports when it is higher than ours', async () => {
    const w = await makeWorld();
    const call = await w.place();
    await call.pickUp();
    await call.hangUp();
    await w.pass(60_000);
    await call.event('call.cost', { status: 'success', total_cost: '9.50' });
    expect((await w.status(call.callId)).costUsd).toBe(9.5);
    expect((await w.api('POST', '/calls', brief())).status).toBe(429);
  });
});

describe('the brief', () => {
  it.each([
    ['approval', { approval: '' }],
    ['goal', { goal: undefined }],
    ['threadId', { threadId: '../threads' }],
    ['requestKey', { requestKey: 'x' }],
    ['number', { number: '911 234 567' }],
    ['language', { language: 'fr' }],
    ['playbook', { playbook: 'sales' }],
    ['mayAccept', { mayAccept: [] }],
    ['priceLimit', { priceLimit: { amount: '90', currency: 'EUR', kind: 'at-most' } }],
    ['unknown fields', { record: true }],
  ])('refuses a brief with a bad %s', async (word, overrides) => {
    const w = await makeWorld();
    expect(await w.api('POST', '/calls', brief({ threadId: THREAD, ...overrides }))).toMatchObject({ status: 400, body: { error: expect.stringContaining(word) } });
  });
});
