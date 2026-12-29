import { test as base, expect } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { FakeLemonade } from '../fake-lemonade.ts';
import { parseConfig } from '../../src/config.ts';
import { Fleet } from '../../src/collector.ts';
import { Settings } from '../../src/settings.ts';
import { Access } from '../../src/access.ts';
import { Store } from '../../src/store.ts';
import { createApp } from '../../src/http.ts';

const test = base.extend({
  page: async ({ page }, use, info) => {
    const fake = new FakeLemonade();
    let attempts = 0;
    const receiver = createServer((req, res) => {
      req.resume();
      res.writeHead(++attempts === 1 ? 503 : 204).end();
    });
    await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
    const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url: await fake.start(), requiredModels: ['chat'] }] });
    const store = new Store(info.outputPath('fleet.db'));
    const fleet = new Fleet(config, store);
    const settings = new Settings(store, fleet, config, {
      LEMON_GROVE_WEBHOOK: 'http://127.0.0.1:' + (receiver.address() as AddressInfo).port,
    });
    const access = new Access(store);
    await access.setup({ code: access.setupCode, name: 'demo', password: 'testing-only' }, '', '');
    const app = createApp(fleet, [], settings, access);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    try {
      await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
      fleet.start();
      await page.goto('http://127.0.0.1:' + (app.address() as AddressInfo).port);
      await page.getByLabel('Name', { exact: true }).fill('demo');
      await page.getByLabel('Password', { exact: true }).fill('testing-only');
      await page.getByRole('button', { name: 'Log in' }).click();
      await expect(page.getByRole('link', { name: 'Availability' })).toBeVisible();
      await use(page);
      expect(errors).toEqual([]);
    } finally {
      settings.notifications.stop();
      app.close();
      app.closeAllConnections();
      await fleet.drain();
      receiver.close();
      receiver.closeAllConnections();
      await fake.stop();
      store.close();
    }
  },
});

test('schedule survives reload and manual restore creates a separate copy', async ({ page }) => {
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('link', { name: 'Console', exact: true }).click();
  await page.getByLabel('Frequency').selectOption('weekly');
  await page.getByLabel('Weekday').selectOption({ label: 'Sunday' });
  await page.getByLabel('Time (UTC)').fill('03:15');
  await page.getByLabel('Copies to keep').fill('4');
  await page.getByRole('button', { name: 'Save schedule' }).click();
  await expect(page.getByText('Schedule saved')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Frequency')).toHaveValue('weekly');
  await expect(page.getByLabel('Time (UTC)')).toHaveValue('03:15');
  await expect(page.getByLabel('Copies to keep')).toHaveValue('4');
  await page.getByRole('button', { name: 'Create backup' }).click();
  await expect(page.getByText(/Saved and verified/)).toBeVisible();
  await page.getByRole('button', { name: 'Restore to new file' }).click();
  await page.getByRole('button', { name: 'Restore copy' }).click();
  await expect(page.getByText(/Restored to .*restored-grove-/)).toBeVisible();
  await expect(page.getByLabel('Frequency')).toHaveValue('weekly');
});

test('operations shows collector health, filters failed deliveries and retries a local test', async ({ page }) => {
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('link', { name: 'Alerts' }).click();
  await page.getByRole('button', { name: 'Send test' }).click();
  await expect(page.getByText(/Test delivery failed/)).toBeVisible();
  await page.getByRole('link', { name: 'Operations' }).click();
  await expect(page.getByText('Ready', { exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Alpha' })).toBeVisible();
  await page.getByLabel('Channel', { exact: true }).selectOption('default');
  await expect(page.getByText('HTTP 503')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.getByRole('button', { name: 'Send again' }).click();
  await expect(page.getByText('HTTP 204')).toBeVisible();
  await expect(page.getByText('2 · demo')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await page.getByLabel('Outcome').selectOption('1');
  await expect(page.getByText('HTTP 204')).toHaveCount(0);
  await expect(page.getByText('HTTP 503')).toBeVisible();
});

test('mobile navigation, availability CSV and incident acknowledgement with a private note', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('link', { name: 'Availability' }).click();
  await page.getByText('30d', { exact: true }).click();
  await expect(page.getByRole('radio', { name: '30d' })).toBeChecked();
  const [csv] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  expect(readFileSync(await csv.path(), 'utf8')).toContain('"Alpha"');
  await page.getByRole('link', { name: 'Incidents' }).click();
  await page.getByRole('button', { name: 'Review incident 1' }).click();
  await page.getByRole('button', { name: 'Acknowledge' }).click();
  await expect(page.getByRole('combobox', { name: /Assignee/ })).toHaveValue('demo');
  await page.getByLabel('Internal note').fill('Check chat');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(page.getByRole('dialog')).toContainText('Note · Check chat');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByText('acknowledged', { exact: true })).toBeVisible();
});
