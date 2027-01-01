import { instructionKey, type InstructionDoc, type InstructionSource } from './instruction-source';

export interface CachedDoc {
  doc: InstructionDoc;
  fetchedAt: number;
}

export interface InstructionCache {
  get(key: string): Promise<CachedDoc | undefined>;
  put(key: string, value: CachedDoc): Promise<void>;
}

const FRESH_MS = 10 * 60_000;

export function createCachedSource(
  live: InstructionSource,
  fallback: InstructionSource,
  cache: InstructionCache,
  now: () => number,
  log: (message: string) => void,
): InstructionSource {
  return {
    load: async (name, language) => {
      const key = instructionKey(name, language);
      const cached = await cache.get(key);
      if (cached && now() - cached.fetchedAt < FRESH_MS) return cached.doc;
      try {
        const doc = await live.load(name, language);
        await cache.put(key, { doc, fetchedAt: now() });
        return doc;
      } catch (err) {
        log(`instructions ${key} could not be refreshed, using the ${cached ? 'last good' : 'repo'} copy: ${(err as Error).message}`);
        return cached?.doc ?? fallback.load(name, language);
      }
    },
  };
}
