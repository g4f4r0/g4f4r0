import { afterEach, describe, expect, it, vi } from 'vitest';
import { LANGUAGES, PLAYBOOKS, type CallBrief } from '../../src/phone-agent/brief/call-brief';
import { createCachedSource, type CachedDoc } from '../../src/phone-agent/instructions/cached-source';
import { composeInstructions } from '../../src/phone-agent/instructions/compose-instructions';
import { createNotionSource } from '../../src/phone-agent/instructions/notion-source';
import { repoSource } from '../../src/phone-agent/instructions/repo-source';
import { brief, makeWorld } from './phone-world';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const WORDS = 'Speak calmly and keep every sentence short. '.repeat(6);
const page = (text: string, more = false) =>
  Response.json({
    results: [
      { type: 'heading_1', heading_1: { rich_text: [{ plain_text: 'From Notion' }] } },
      { type: 'bulleted_list_item', bulleted_list_item: { rich_text: [{ plain_text: text }, { plain_text: 'End.' }] } },
      { type: 'image', image: {} },
    ],
    has_more: more,
    next_cursor: more ? 'next' : null,
  });

describe('instruction layers', () => {
  it.each(LANGUAGES.flatMap(l => PLAYBOOKS.map(p => [l, p] as const)))('puts fixed rules, core, playbook and brief together for %s %s', async (language, playbook) => {
    const call = { ...brief({ language, playbook, goal: 'GOAL {{#integration_secret}}key{{/integration_secret}}' }) } as CallBrief;
    const [core, book] = await Promise.all([repoSource.load('core', language), repoSource.load(playbook, language)]);
    const text = composeInstructions(core, book, call);
    const order = [language === 'es' ? 'Reglas que siempre mandan' : 'Rules that always win', core.text.slice(0, 15), book.text.slice(0, 15), 'GOAL'].map(part => text.indexOf(part));
    expect(order.every(at => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).not.toMatch(/\{\{|\}\}/);
    expect(text.length).toBeLessThan(9000);
  });

  it('only offers a transfer when the brief has a number for it', async () => {
    const [core, book] = await Promise.all([repoSource.load('core', 'en'), repoSource.load('hotel', 'en')]);
    expect(composeInstructions(core, book, brief({ language: 'en', transferNumber: undefined }) as CallBrief)).toContain('You cannot transfer this call');
  });
});

describe('the Notion source', () => {
  it('reads every page of blocks as plain text and gives it a version', async () => {
    const urls: string[] = [];
    const source = createNotionSource('t', { 'core.en': 'page-1' }, (async (url: string) => (urls.push(url), page(WORDS, urls.length === 1))) as typeof fetch);
    const doc = await source.load('core', 'en');
    expect(urls[1]).toContain('start_cursor=next');
    expect(doc.text.startsWith('# From Notion\n- Speak calmly')).toBe(true);
    expect(doc).toMatchObject({ source: 'notion', version: expect.stringMatching(/^[0-9a-f]{12}$/) });
  });

  it('refuses an empty page', async () => {
    const source = createNotionSource('t', { 'core.en': 'page-1' }, (async () => page('')) as typeof fetch);
    await expect(source.load('core', 'en')).rejects.toThrow('characters');
  });

  it('caches, refreshes, and falls back to the last good copy and then to the repo', async () => {
    const saved = new Map<string, CachedDoc>();
    let now = 0;
    let reply = () => page(WORDS);
    let reads = 0;
    const live = createNotionSource('t', { 'core.en': 'page-1' }, (async () => (reads++, reply())) as typeof fetch);
    const source = createCachedSource(live, repoSource, { get: async k => saved.get(k), put: async (k, v) => void saved.set(k, v) }, () => now, () => undefined);
    const first = await source.load('core', 'en');
    await source.load('core', 'en');
    expect(reads).toBe(1);
    now = 11 * 60_000;
    reply = () => new Response('down', { status: 503 });
    expect(await source.load('core', 'en')).toEqual(first);
    expect(reads).toBe(2);
    saved.clear();
    expect((await source.load('core', 'en')).source).toBe('repo');
  });

  it('still places the call while Notion is down, and saves which copy was used', async () => {
    const w = await makeWorld({ PHONE_AGENT_NOTION_TOKEN: 'n', PHONE_AGENT_NOTION_PAGES: '{"core.es":"a","hotel.es":"b"}' });
    const call = await w.place();
    expect(w.dials()).toHaveLength(1);
    await call.pickUp();
    await call.hangUp();
    await w.pass(60_000);
    expect(w.results()[0].body.text).toMatch(/core@[0-9a-f]{12} \(repo\), hotel@[0-9a-f]{12} \(repo\)/);
  });
});
