import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [
    {
      name: 'markdown-as-text',
      transform: (code, id) => (id.endsWith('.md') ? `export default ${JSON.stringify(code)}` : undefined),
    },
  ],
  resolve: {
    alias: { 'cloudflare:workers': fileURLToPath(new URL('./test/stub-workers.ts', import.meta.url)) },
  },
  test: { include: ['test/**/*.test.ts'] },
});
