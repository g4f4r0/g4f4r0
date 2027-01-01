import { parseFrames } from '../../capy';
import type { AskingChannel } from './asking-channel';

const SEND_TIMEOUT_MS = 8000;

export const answerTag = (questionId: string): string => `[Answer ${questionId}]`;

const taggedAnswer = (text: string, questionId: string): string | null => {
  const at = text.toLowerCase().indexOf(answerTag(questionId).toLowerCase());
  if (at < 0) return null;
  const rest = text.slice(at + answerTag(questionId).length).trim();
  return rest.split(/\n\s*\n/)[0].trim() || null;
};

export function createCapyThreadChannel(apiKey: string, apiBase: string, fetcher: typeof fetch = fetch): AskingChannel {
  const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
  const url = (threadId: string, path: string) => `${apiBase}/threads/${encodeURIComponent(threadId)}${path}`;
  return {
    send: async (threadId, text, key, urgency) => {
      const res = await fetcher(url(threadId, '/message'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ text, clientKey: key, delivery: urgency === 'now' ? 'steer' : 'queue' }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`capy answered ${res.status}`);
      return { messageId: ((await res.json()) as { id: string }).id };
    },

    readAnswer: async (threadId, after, questionId, windowMs, wake) => {
      let cursor = after;
      const stop = new AbortController();
      const abort = () => stop.abort();
      wake.addEventListener('abort', abort);
      const timer = setTimeout(abort, windowMs);
      try {
        const res = await fetcher(url(threadId, `/stream?after=${encodeURIComponent(after)}`), {
          headers: { ...headers, accept: 'text/event-stream' },
          signal: stop.signal,
        });
        if (!res.ok || !res.body) throw new Error(`capy stream answered ${res.status}`);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const parsed = parseFrames(buffer + value);
          buffer = parsed.rest;
          for (const frame of parsed.frames) {
            if (frame.id) cursor = frame.id;
            if (frame.event !== 'transcript') continue;
            const message = JSON.parse(frame.data) as { source?: string; text?: string };
            const answer = message.source === 'assistant' ? taggedAnswer(message.text ?? '', questionId) : null;
            if (answer) return { answer, cursor };
          }
        }
      } catch (err) {
        if (!stop.signal.aborted) throw err;
      } finally {
        clearTimeout(timer);
        wake.removeEventListener('abort', abort);
        stop.abort();
      }
      return { answer: null, cursor };
    },
  };
}
