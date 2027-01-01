import { bearerMatches, dayKey, normalizeNumber } from '../../guards';
import { verifyTelnyxSignature } from '../../verify';
import { parseBrief, type CallBrief } from '../brief/call-brief';
import { parseAgentConfig, type AgentConfig, type AgentEnv } from '../config';
import { checkNumber, rateFor } from '../limits/number-policy';
import { parseTelnyxEvent } from '../voice/telnyx/telnyx-events';
import { VOICE_PRESETS } from '../voice/voice-presets';

const CALL_ID = /^call_[0-9a-f]{32}$/;
const EXTRA_LEDGER_MS = 10 * 60_000;
const MAX_BODY = 64_000;

const fail = (status: number, error: string) => Response.json({ error }, { status });

const sha256 = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');

const callStub = (env: AgentEnv, callId: string) => env.PHONE_CALLS.get(env.PHONE_CALLS.idFromName(callId));

export async function handleAgentRequest(request: Request, env: AgentEnv): Promise<Response> {
  const [, area, id, action, tool] = new URL(request.url).pathname.slice(1).split('/');
  if (area === 'telnyx' && request.method === 'POST') return fromTelnyx(request, env, id, action, tool);
  if (area !== 'calls') return fail(404, 'not found');
  if (!env.PHONE_AGENT_TOKEN) return fail(503, 'the phone agent is not switched on');
  if (!(await bearerMatches(request.headers.get('authorization'), env.PHONE_AGENT_TOKEN))) return fail(401, 'unauthorized');
  if (!id && request.method === 'POST') return placeCall(request, env);
  if (!CALL_ID.test(id ?? '')) return fail(404, 'not found');
  const call = callStub(env, id);
  const status =
    !action && request.method === 'GET' ? await call.status() : action === 'cancel' && request.method === 'POST' ? await call.cancel() : null;
  return status ? Response.json(status) : fail(404, 'not found');
}

const routeProblem = (brief: CallBrief, cfg: AgentConfig, voice: string): string | null => {
  if (!VOICE_PRESETS[voice]) return `voice must be one of ${Object.keys(VOICE_PRESETS).join(', ')}`;
  if (brief.transferNumber && brief.transferNumber !== normalizeNumber(cfg.transferNumber)) return 'calls can only be transferred to Johan’s own number';
  if (brief.number === normalizeNumber(cfg.defaultCallerId)) return 'the agent cannot call itself';
  return null;
};

async function placeCall(request: Request, env: AgentEnv): Promise<Response> {
  const cfg = parseAgentConfig(env);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return fail(413, 'the brief is too long');
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, 'invalid JSON');
  }
  const parsed = parseBrief(body, cfg.limits.maxMinutesPerCall);
  if (!parsed.ok) return fail(400, parsed.error);
  const { brief } = parsed;
  const voice = brief.voice ?? cfg.defaultVoice;
  const problem = routeProblem(brief, cfg, voice);
  if (problem) return fail(400, problem);
  const check = checkNumber(brief.number);
  if (!check.ok) return fail(403, check.error);
  const callerId = cfg.callerIds[check.country] ?? cfg.defaultCallerId;
  const rate = rateFor(brief.number, callerId, cfg.limits);
  if (!rate.ok) return fail(403, rate.error);
  const transferRate = brief.transferNumber ? rateFor(brief.transferNumber, callerId, cfg.limits) : { ok: true as const, usdPerMinute: 0 };
  if (!transferRate.ok) return fail(403, `transfer: ${transferRate.error}`);
  if (!cfg.connectionId || !cfg.publicUrl || !cfg.assistantIds[voice]) return fail(503, `the phone agent is not set up for the ${voice} voice yet`);

  const usdPerMinute = rate.usdPerMinute + transferRate.usdPerMinute + VOICE_PRESETS[voice].usdPerMinute;
  const callId = `call_${(await sha256(`${brief.threadId}\n${brief.requestKey}`)).slice(0, 32)}`;
  const now = Date.now();
  const reserved = await env.CALL_DESK.get(env.CALL_DESK.idFromName('main')).reserve({
    callId,
    briefHash: await sha256(JSON.stringify(brief)),
    day: dayKey(now, cfg.timezone),
    worstCaseUsd: brief.maxMinutes * usdPerMinute,
    now,
    expiresAt: now + brief.maxMinutes * 60_000 + EXTRA_LEDGER_MS,
  });
  if (!reserved.ok) return fail(reserved.reason === 'key-reused' ? 409 : 429, reserved.error);
  const status = await callStub(env, callId).start({ callId, brief, voice, callerId, usdPerMinute });
  return Response.json({ callId, phase: status.phase, repeated: reserved.repeated }, { status: reserved.repeated ? 200 : 202 });
}

async function fromTelnyx(request: Request, env: AgentEnv, kind?: string, callId?: string, tool?: string): Promise<Response> {
  const raw = await request.text();
  const signed = await verifyTelnyxSignature(
    raw,
    request.headers.get('telnyx-signature-ed25519'),
    request.headers.get('telnyx-timestamp'),
    env.TELNYX_PUBLIC_KEY,
  );
  if (!signed) return fail(401, 'invalid signature');
  if (!CALL_ID.test(callId ?? '')) return fail(404, 'not found');
  let body: unknown;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return fail(400, 'invalid JSON');
  }
  if (kind === 'events') {
    const event = parseTelnyxEvent(body);
    if (event) await callStub(env, callId as string).event(event);
    return new Response('ok');
  }
  if (kind === 'tools' && tool) {
    const legId = request.headers.get('x-telnyx-call-control-id') ?? '';
    return Response.json(await callStub(env, callId as string).tool(legId, tool, (body ?? {}) as Record<string, unknown>));
  }
  return fail(404, 'not found');
}
