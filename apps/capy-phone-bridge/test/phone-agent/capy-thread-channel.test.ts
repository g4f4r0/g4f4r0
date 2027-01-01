import { describe, expect, it } from 'vitest';
import { createCapyThreadChannel } from '../../src/phone-agent/asking/capy-thread-channel';

const frame = (id: string, source: string, text: string) => `id: ${id}\nevent: transcript\ndata: ${JSON.stringify({ id, source, text })}\n\n`;
const streaming = (chunks: string[], open = true) =>
  (async (_url: string, init: RequestInit) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          if (!open) controller.close();
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      }),
    )) as typeof fetch;
const read = (fetcher: typeof fetch, windowMs = 50, wake = new AbortController().signal) =>
  createCapyThreadChannel('k', 'https://api.capy.ai/api/v1', fetcher).readAnswer('jam_1', 'm0', 'q1', windowMs, wake);

describe('reading the answer from the Capy thread', () => {
  it('takes only the tagged assistant reply, split over chunks', async () => {
    const all = frame('m1', 'user', '[Answer q1] no') + frame('m2', 'assistant', 'Checking.') + frame('m3', 'assistant', 'Sure. [answer q1] Yes, take it.\n\nPrivate note.');
    expect(await read(streaming([all.slice(0, 90), all.slice(90)]))).toEqual({ answer: 'Yes, take it.', cursor: 'm3' });
  });

  it('comes back without an answer when the time is up, and remembers where it was', async () => {
    expect(await read(streaming([frame('m1', 'assistant', '[Answer q2] Other question.')]))).toEqual({ answer: null, cursor: 'm1' });
  });

  it('stops at once when the call wakes it', async () => {
    const wake = new AbortController();
    setTimeout(() => wake.abort(), 10);
    const started = Date.now();
    await read(streaming([]), 5000, wake.signal);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
