import { test as base, expect } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { FakeLemonade, model } from '../fake-lemonade.ts';
import { parseConfig } from '../../src/config.ts';
import { Fleet } from '../../src/collector.ts';
import { Settings } from '../../src/settings.ts';
import { Access } from '../../src/access.ts';
import { Store } from '../../src/store.ts';
import { createApp } from '../../src/http.ts';

const test = base.extend<{ backendLab: boolean }>({
  backendLab: [false, { option: true }],
  page: async ({ page, backendLab }, use, info) => {
    const fake = new FakeLemonade();
    let attempts = 0;
    const receiver = createServer((req, res) => {
      req.resume();
      res.writeHead(++attempts === 1 ? 503 : 204).end();
    });
    await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
    const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url: await fake.start(), requiredModels: ['chat'] }] });
    fake.models = [model('assistant', { pinned: true })];
    config.servers[0]!.commands = true;
    if (backendLab) {
      fake.testBackends();
      fake.models = [];
      config.servers[0]!.requiredModels = [];
      config.servers[0]!.backendCommands = true;
    }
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

test('percentiles, confirmed benchmark and synthetic check with saved anomaly settings', async ({ page }) => {
  await page.getByRole('link', { name: 'Models', exact: true }).click();
  await expect(page.getByRole('columnheader', { name: 'P95 / P99 tokens/s' })).toBeVisible();
  await page.getByRole('link', { name: 'Benchmarks and synthetic checks' }).click();
  await page.getByText('Alpha', { exact: true }).and(page.locator('span')).click();
  await page.getByRole('button', { name: 'Run benchmark' }).click();
  await page.getByRole('button', { name: 'Start benchmark' }).click();
  const results = page.getByRole('table', { name: 'Test results' });
  await expect(results).toContainText('benchmark');
  await expect(results).toContainText('passed');
  await page.getByRole('button', { name: 'Configure Alpha' }).click();
  await page.getByLabel(/Anomaly threshold/).fill('30');
  await page.getByRole('combobox', { name: 'Synthetic check' }).selectOption('15');
  await page.getByLabel('Type Alpha to confirm').fill('Alpha');
  await page.getByRole('button', { name: 'Save performance' }).click();
  await expect(page.getByText('Performance settings saved')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('cell', { name: '30%' })).toBeVisible();
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.getByRole('button', { name: 'Start check' }).click();
  await expect(results).toContainText('synthetic');
  await expect(results.getByRole('cell', { name: 'passed' })).toHaveCount(2);
  const summary = page.getByRole('table', { name: 'Test summary' });
  await expect(summary.getByRole('cell', { name: '1 / 1' })).toHaveCount(2);
  await expect(summary.getByRole('columnheader', { name: 'P95 / P99 elapsed' })).toBeVisible();
});

test('mobile bulk maintenance blocks a model command until maintenance ends', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('link', { name: 'Management', exact: true }).click();
  const preview = async (operation: string) => {
    await page.getByLabel('Select visible').check();
    await page.getByRole('combobox', { name: 'Operation' }).selectOption(operation);
    if (operation === 'model') {
      await page.getByRole('combobox', { name: 'Command' }).selectOption('unpin');
      await page.getByRole('textbox', { name: 'Model' }).fill('assistant');
    }
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  };
  const apply = async () => {
    await page.getByRole('button', { name: 'Confirm changes' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'Fleet inventory' })).toBeVisible();
  };
  await preview('start');
  await apply();
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);
  await preview('model');
  await expect(page.getByRole('dialog')).toContainText('maintenance');
  await expect(page.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await preview('end');
  await apply();
  await preview('model');
  await apply();
  await expect(page.getByText(/Alpha · Submitted/)).toBeVisible();
});

test('fleet management previews, filters, compares and reapplies a template', async ({ page }) => {
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('link', { name: 'Management', exact: true }).click();
  await expect(page.getByText(/Test CPU/)).toBeVisible();
  await page.getByLabel('Template name').fill('Standard');
  await page.getByRole('button', { name: 'Save template' }).click();
  await expect(page.getByText('Template saved')).toBeVisible();
  const select = () => page.getByLabel('Select visible').check();
  const preview = () => page.getByRole('button', { name: 'Preview changes' }).click();
  const confirm = async () => {
    await page.getByRole('button', { name: 'Confirm changes' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Alpha · Saved')).toBeVisible();
  };
  await select();
  await page.getByLabel('Group', { exact: true }).last().fill('Lab');
  await page.getByLabel('Tags', { exact: true }).fill('gpu, local');
  await preview();
  await expect(page.getByRole('dialog')).toContainText('Lab');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('table')).not.toContainText('Lab');
  await preview();
  await confirm();
  await page.getByRole('combobox', { name: 'Group' }).selectOption({ label: 'Lab' });
  await select();
  await page.getByRole('combobox', { name: 'Operation' }).selectOption('required');
  await page.getByLabel('Required models', { exact: true }).fill('assistant');
  await preview();
  await confirm();
  const reference = () => page.getByLabel('Compare with').selectOption({ label: 'Template · Standard' });
  await reference();
  await page.getByText('1 difference').click();
  await expect(page.getByText('Reference · chat')).toBeVisible();
  await select();
  await page.getByRole('combobox', { name: 'Operation' }).selectOption('template');
  await preview();
  await confirm();
  await reference();
  await expect(page.getByText('Matches')).toBeVisible();
  await page.getByRole('link', { name: 'Fleet', exact: true }).click();
  await page.getByLabel('Filter by group').selectOption('Lab');
  await page.getByLabel('Filter by tag').selectOption('gpu');
  await expect(page.locator('[data-node="alpha"]')).toBeVisible();
});

test.describe('Backend lab', () => {
  test.use({ backendLab: true });

  test('bulk install preview, download control and persistent history on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('link', { name: 'Backends' }).click();
    await page.getByRole('combobox', { name: 'Runtime' }).selectOption('llamacpp:rocm');
    await page.getByLabel('Select eligible').check();
    await page.getByRole('button', { name: 'Preview selected (1)' }).click();
    await expect(page.getByRole('dialog')).toContainText('rocm.zip');
    await page.getByRole('button', { name: 'Confirm changes' }).click();
    await expect(page.getByText(/20% ·/)).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(page.getByText('cancelled', { exact: true })).toBeVisible({ timeout: 10000 });
    await page.reload();
    await expect(page.getByText('cancelled', { exact: true })).toBeVisible();
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);
  });

  test('compares runtimes then selects one in the normal load dialog', async ({ page }) => {
    await page.getByRole('link', { name: 'Alpha', exact: true }).click();
    await page.getByRole('main').getByRole('link', { name: 'Backends' }).click();
    await page.getByRole('checkbox', { name: 'cpu', exact: true }).check();
    await page.getByRole('checkbox', { name: 'vulkan', exact: true }).check();
    await page.getByRole('button', { name: 'Preview comparison' }).click();
    await page.getByRole('button', { name: 'Confirm changes' }).click();
    const results = page.getByRole('table', { name: 'Comparison results' });
    await expect(results).toContainText('cpu · b3');
    await expect(results).toContainText('vulkan · b3');
    await page.getByRole('link', { name: 'Fleet', exact: true }).click();
    await page.getByRole('link', { name: 'Alpha', exact: true }).click();
    await page.getByRole('button', { name: 'Load a model' }).click();
    await page.getByRole('combobox', { name: /Model/ }).selectOption('chat');
    await page.getByRole('combobox', { name: 'Backend' }).selectOption('cpu');
    await expect(page.getByRole('dialog')).toContainText('llamacpp:cpu');
    await page.getByRole('button', { name: 'Load', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});

test('model tools distinguish declared storage, missing routes and idle chat measurements', async ({ page }) => {
  await page.getByRole('link', { name: 'Models', exact: true }).click();
  const tools = page.locator('#model-tools');
  await expect(tools.getByRole('searchbox')).toBeVisible();
  await tools.getByRole('button', { name: 'Storage', exact: true }).click();
  await expect(tools).toContainText('Download volumes');
  await tools.getByRole('button', { name: 'Distribution' }).click();
  await expect(tools).toContainText('No configured routes');
  await tools.getByRole('button', { name: 'Benchmark' }).click();
  await expect(tools).toContainText('Operator-declared storage');
  await tools.getByLabel('Execution profile').fill('Layered MoE');
  await tools.getByRole('button', { name: 'Measure' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Type Alpha to confirm').fill('Alpha');
  await dialog.getByRole('button', { name: 'Confirm benchmark' }).click();
  await expect(tools.getByRole('cell', { name: 'Layered MoE' })).toBeVisible();
  await expect(tools).toContainText('Insufficient matching measurements');
});

test('storage distinguishes scoped memory and repository links without granting actions', async ({ page }) => {
  let malformed = false;
  await page.route('**/api/settings/models', async route => {
    const action = route.request().postDataJSON().action;
    if (!['storage','inspect'].includes(action)) return route.continue();
    await route.fulfill({ json: { storage: [], audit: [], comparisons: [], agent: {
      ...(malformed ? { reads: 'false', moves: 1 } : {}),
      memory: { scope: 'container', total: 8e9, free: 2e9, available: 4e9 }, platform: 'linux',
      volume: 'pool', local: { free: 1e9 }, shared: { free: 5e9 }, at: Date.now(),
      entries: [{ repo: 'models--team--chat', location: 'shared', linked: true }],
      models: [{ repo: 'models--team--chat', model: 'chat', location: 'shared' }],
    } } });
  });
  await page.getByRole('link', { name: 'Models', exact: true }).click();
  const tools = page.locator('#model-tools');
  await tools.getByRole('button', { name: 'Storage', exact: true }).click();
  await expect(tools).toContainText('container · 4.00 GB available');
  await expect(tools.getByRole('row').filter({ hasText: 'models--team--chat' })).toContainText('Link');
  await tools.getByRole('button', { name: 'Distribution' }).click();
  await expect(tools.getByRole('button', { name: 'Test reads' })).toBeDisabled();
  await expect(tools.getByRole('button', { name: 'Review switch' })).toBeDisabled();
  malformed = true;
  await tools.getByRole('button', { name: 'Storage', exact: true }).click();
  await expect(tools).toContainText('container · 4.00 GB available');
  await tools.getByRole('button', { name: 'Distribution' }).click();
  await expect(tools.getByRole('button', { name: 'Test reads' })).toBeDisabled();
  await expect(tools.getByRole('button', { name: 'Review switch' })).toBeDisabled();
});
