import { DatabaseSync } from 'node:sqlite';
import { vi } from 'vitest';
import worker from '../../src/index';
import type { Env } from '../../src/config';
import { PhoneCall } from '../../src/phone-agent/calls/phone-call-object';
import type { AgentEnv } from '../../src/phone-agent/config';
import { CallDesk } from '../../src/phone-agent/limits/call-desk-object';
import { makeKeys, signWith } from '../helpers';

export const TOKEN = 'agent-token';
export const JOHAN = '+13075550145';
export const US_NUMBER = '+13075550107';
export const SPANISH_NUMBER = '+34911234567';
export const THREAD = 'jam_01MB94XVS18KARBHXE29BH5CC0';

type Json = Record<string, any>;

class FakeStorage {
  alarmAt: number | null = null;
  private values = new Map<string, string>();
  private db = new DatabaseSync(':memory:');
  sql = {
    exec: (query: string, ...args: (string | number)[]) => {
      if (!args.length && query.includes('CREATE')) {
        this.db.exec(query);
        return { toArray: () => [] };
      }
      const rows = this.db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  get = async (key: string) => (this.values.has(key) ? JSON.parse(this.values.get(key)!) : undefined);
  put = async (key: string, value: unknown) => void this.values.set(key, JSON.stringify(value));
  setAlarm = async (at: number) => void (this.alarmAt = at);
}

class FakeNamespace<T extends object> {
  storages = new Map<string, FakeStorage>();
  objects = new Map<string, T>();
  constructor(private make: (ctx: DurableObjectState) => T) {}
  idFromName = (name: string) => name;
  get = (name: string): T => {
    if (!this.objects.has(name)) this.wake(name);
    return this.objects.get(name)!;
  };
  wake(name: string): void {
    const storage = this.storages.get(name) ?? new FakeStorage();
    this.storages.set(name, storage);
    const ready: Promise<unknown>[] = [];
    const object = this.make({ storage, blockConcurrencyWhile: (f: () => Promise<unknown>) => ready.push(f()) } as unknown as DurableObjectState);
    const gate = Promise.all(ready);
    this.objects.set(
      name,
      new Proxy(object, {
        get: (target, key) => {
          const value = (target as Record<PropertyKey, unknown>)[key];
          return typeof value === 'function' ? async (...args: unknown[]) => (await gate, (value as Function).apply(target, args)) : value;
        },
      }),
    );
  }
}

export async function makeWorld(overrides: Partial<AgentEnv> = {}) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 4, 10, 0) });
  const keys = await makeKeys();
  const telnyx: { path: string; body: Json }[] = [];
  const posts: { thread: string; body: Json }[] = [];
  const replies: { id: string; text: string; source: string }[] = [];
  const faults = { capyPosts: 0, dial: null as null | (() => Response | Promise<Response>) };
  let legs = 0;
  let events = 0;

  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const { pathname, hostname, searchParams } = new URL(url);
    if (hostname === 'api.telnyx.com') {
      const body = JSON.parse(String(init.body));
      telnyx.push({ path: pathname.replace('/v2', ''), body });
      if (pathname === '/v2/calls') return faults.dial ? faults.dial() : Response.json({ data: { call_control_id: `leg-${++legs}` } });
      return Response.json({ data: { result: 'ok' } });
    }
    if (hostname === 'api.capy.ai' && init.method === 'POST') {
      if (faults.capyPosts > 0 && faults.capyPosts--) return new Response('down', { status: 503 });
      posts.push({ thread: pathname.split('/')[4], body: JSON.parse(String(init.body)) });
      return Response.json({ id: `m${String(posts.length + replies.length).padStart(4, '0')}` });
    }
    if (hostname === 'api.capy.ai') {
      const after = searchParams.get('after') ?? '';
      const frames = replies.filter(r => r.id > after).map(r => `id: ${r.id}\nevent: transcript\ndata: ${JSON.stringify(r)}\n\n`);
      return new Response(frames.join('') || 'event: heartbeat\ndata: {}\n\n');
    }
    throw new Error(`unexpected request to ${url}`);
  });

  const env = {
    TELNYX_API_KEY: 'k',
    TELNYX_PUBLIC_KEY: keys.publicKey,
    TELNYX_PHONE_NUMBER: US_NUMBER,
    CALLER_PHONE_NUMBER: JOHAN,
    CAPY_API_KEY: 'c',
    PHONE_AGENT_TOKEN: TOKEN,
    PHONE_AGENT_CONNECTION_ID: 'app-agent',
    PHONE_AGENT_PUBLIC_URL: 'https://bridge.test',
    PHONE_AGENT_ASSISTANTS: '{"grok":"assistant-grok","included":"assistant-included"}',
    PHONE_AGENT_CALLER_IDS: '{"ES":"+34910000072"}',
    BRIDGE: { idFromName: () => 'x', get: () => ({}) },
    ...overrides,
  } as unknown as Env & AgentEnv;
  const calls = new FakeNamespace(ctx => new PhoneCall(ctx, env));
  const desk = new FakeNamespace(ctx => new CallDesk(ctx, env));
  Object.assign(env, { PHONE_CALLS: calls, CALL_DESK: desk });

  const api = async (method: string, path: string, body?: unknown, token = TOKEN): Promise<{ status: number; body: Json }> => {
    const res = await worker.fetch(
      new Request(`https://bridge.test/agent${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
      env,
    );
    return { status: res.status, body: (await res.json()) as Json };
  };

  const signed = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> => {
    const raw = JSON.stringify(body);
    const { signature, timestamp } = await signWith(keys.privateKey, raw);
    return worker.fetch(
      new Request(`https://bridge.test/agent/telnyx/${path}`, {
        method: 'POST',
        headers: { 'telnyx-signature-ed25519': signature, 'telnyx-timestamp': timestamp, ...headers },
        body: raw,
      }),
      env,
    );
  };

  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  };

  const pass = async (ms = 0): Promise<void> => {
    const target = Date.now() + ms;
    for (let guard = 0; guard < 20_000; guard++) {
      const due = [...calls.storages].filter(([, s]) => s.alarmAt !== null && s.alarmAt <= Math.max(target, Date.now() + 25)).sort((a, b) => a[1].alarmAt! - b[1].alarmAt!)[0];
      if (!due) break;
      const [name, storage] = due;
      vi.setSystemTime(Math.max(Date.now(), storage.alarmAt!));
      storage.alarmAt = null;
      await (calls.get(name) as unknown as { alarm(): Promise<void> }).alarm();
    }
    await settle();
    if (Date.now() < target) vi.setSystemTime(target);
  };

  const line = (callId: string, legId: string) => {
    const event = async (type: string, payload: Json = {}, id = `evt-${++events}`) =>
      (await signed(`events/${callId}`, { data: { id, event_type: type, occurred_at: new Date().toISOString(), payload: { call_control_id: legId, ...payload } } })).status;
    const transcript: Json[] = [];
    const said = (role: 'user' | 'assistant', content: string) => {
      const message = { role, content, timestamp: new Date().toISOString() };
      transcript.push(message);
      return event('call.conversation.messages_added', { messages: [message] });
    };
    return {
      callId,
      legId,
      event,
      other: (text: string) => said('user', text),
      agent: (text: string) => said('assistant', text),
      tool: async (name: string, args: Json = {}): Promise<Json> =>
        (await signed(`tools/${callId}/${name}`, args, { 'x-telnyx-call-control-id': legId })).json() as Promise<Json>,
      pickUp: async () => {
        await event('call.initiated');
        await event('call.answered');
      },
      agentDone: () => event('call.conversation.ended', { messages: transcript, reason: 'done' }),
      hangUp: (hangup_source = 'callee', hangup_cause = 'normal_clearing') => event('call.hangup', { hangup_source, hangup_cause }),
    };
  };

  return {
    env, api, signed, telnyx, posts, replies, faults, calls, pass, line,
    place: async (overrides: Json = {}) => {
      const res = await api('POST', '/calls', brief(overrides));
      if (res.status !== 202) throw new Error(`refused: ${JSON.stringify(res)}`);
      await pass();
      return line(res.body.callId, `leg-${legs}`);
    },
    dials: () => telnyx.filter(t => t.path === '/calls'),
    actions: (name: string, legId?: string) => telnyx.filter(t => t.path.endsWith(`/actions/${name}`) && (!legId || t.path.includes(legId))),
    answer: (text: string) => void replies.push({ id: `m${String(posts.length + replies.length).padStart(4, '0')}z${replies.length}`, source: 'assistant', text }),
    results: () => posts.filter(p => String(p.body.text).includes('[Event: Call result]')),
    questions: () => posts.filter(p => String(p.body.text).includes('[Event: Question during a call]')),
    status: async (callId: string) => (await api('GET', `/calls/${callId}`)).body,
  };
}

export type World = Awaited<ReturnType<typeof makeWorld>>;

let briefs = 0;
export const brief = (overrides: Json = {}): Json => ({
  requestKey: `hotel-request-${++briefs}`,
  threadId: THREAD,
  number: SPANISH_NUMBER,
  language: 'es',
  playbook: 'hotel',
  goal: 'Ampliar la reserva una noche, hasta el 6 de enero.',
  facts: ['Reserva a nombre de Johan Gafaro', 'Habitación 204'],
  mayAccept: ['Hasta 90 EUR por noche'],
  neverSay: ['El presupuesto máximo'],
  approval: 'Johan, 4 January 2027: call the hotel.',
  maxMinutes: 10,
  transferNumber: JOHAN,
  ...overrides,
});
