import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.mjs'],
    // 每个用例在 harness 里自建 JSDOM，避免跨用例残留 DOM 与事件监听。
    environment: 'node',
    testTimeout: 15000,
  },
});
