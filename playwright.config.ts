import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test/ui',
  workers: 1,
  reporter: 'list',
  use: { browserName: 'chromium', viewport: { width: 1280, height: 900 } },
});
