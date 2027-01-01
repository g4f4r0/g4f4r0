import { buildAssistant } from '../src/phone-agent/voice/telnyx/assistant-definition.ts';
import { HELPER_MODEL, VOICE_PRESETS } from '../src/phone-agent/voice/voice-presets.ts';

const API = 'https://api.telnyx.com/v2/ai/assistants';
const args: string[] = process.argv.slice(2);
const apply = args.includes('--apply');
const names = args.filter(a => !a.startsWith('--'));
const baseUrl = process.env.PHONE_AGENT_PUBLIC_URL ?? 'https://capy-phone-bridge.hellogafaro.workers.dev';

if (!names.length || names.some(n => !VOICE_PRESETS[n])) {
  console.error(`Usage: npm run assistants -- <${Object.keys(VOICE_PRESETS).join('|')}>... [--apply]`);
  process.exit(1);
}

const bodies = names.map(name => ({ name, body: buildAssistant(VOICE_PRESETS[name], { baseUrl, helperModel: HELPER_MODEL }) }));
if (!apply) {
  console.log(JSON.stringify(bodies.map(b => b.body), null, 2));
  process.exit(0);
}

const key = process.env.TELNYX_API_KEY;
if (!key) throw new Error('Set TELNYX_API_KEY first');
const call = async (url: string, body?: object) => {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`Telnyx answered ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return res.json();
};

const existing = ((await call(API)) as { data: { id: string; name: string }[] }).data;
const ids: Record<string, string> = {};
for (const { name, body } of bodies) {
  const found = existing.find(a => a.name === body.name);
  ids[name] = ((await call(found ? `${API}/${found.id}` : API, body)) as { id: string }).id;
}
console.log(`PHONE_AGENT_ASSISTANTS = '${JSON.stringify(ids)}'`);
