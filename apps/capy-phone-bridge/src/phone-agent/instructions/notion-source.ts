import { instructionKey, textVersion, type InstructionSource } from './instruction-source';

const API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const TIMEOUT_MS = 4000;
const MAX_PAGES = 5;
const MIN_CHARS = 200;
const MAX_CHARS = 12_000;

interface RichText {
  plain_text?: string;
}

type Block = { type: string; has_children?: boolean } & Record<string, unknown>;

const PREFIX: Record<string, string> = {
  heading_1: '# ',
  heading_2: '# ',
  heading_3: '## ',
  bulleted_list_item: '- ',
  numbered_list_item: '1. ',
  paragraph: '',
  quote: '',
  callout: '',
};

const line = (block: Block): string => {
  const prefix = PREFIX[block.type];
  if (prefix === undefined) return '';
  const rich = (block[block.type] as { rich_text?: RichText[] } | undefined)?.rich_text ?? [];
  const text = rich.map(r => r.plain_text ?? '').join('').trim();
  return text && prefix + text;
};

export function createNotionSource(token: string, pageIds: Record<string, string>, fetcher: typeof fetch = fetch): InstructionSource {
  return {
    load: async (name, language) => {
      const pageId = pageIds[instructionKey(name, language)];
      if (!pageId) throw new Error(`no Notion page is set for ${instructionKey(name, language)}`);
      const lines: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        if (++pages > MAX_PAGES) throw new Error('the Notion page is too long for a voice agent');
        const query: string = cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : '';
        const res = await fetcher(`${API}/blocks/${encodeURIComponent(pageId)}/children?page_size=100${query}`, {
          headers: { authorization: `Bearer ${token}`, 'notion-version': NOTION_VERSION },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`Notion answered ${res.status}`);
        const body = (await res.json()) as { results: Block[]; next_cursor: string | null; has_more: boolean };
        lines.push(...body.results.map(line).filter(Boolean));
        cursor = body.has_more ? body.next_cursor : null;
      } while (cursor);
      const text = lines.join('\n');
      if (text.length < MIN_CHARS || text.length > MAX_CHARS) throw new Error(`the Notion page has ${text.length} characters, outside ${MIN_CHARS} to ${MAX_CHARS}`);
      return { name, language, text, version: await textVersion(text), source: 'notion' };
    },
  };
}
