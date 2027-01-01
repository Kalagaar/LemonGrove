import { test as base, expect } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { FakeLemonade, model } from '../fake-lemonade.ts';
import { parseConfig } from '../../src/config.ts';
import { Fleet } from '../../src/collector.ts';
import { Settings } from '../../src/settings.ts';
import { Access } from '../../src/access.ts';
import { Store } from '../../src/store.ts';
import { createApp } from '../../src/http.ts';
import { agentPackage, windowsAgentPackage } from '../../src/agent-package.ts';
import { machineLab } from './agent-fixture.ts';

const test = base.extend<{ signedLab:boolean; multiLab: boolean; peer: FakeLemonade | null; hardwareLab: boolean; backendLab: boolean; resourceLab: boolean; enrollmentLab: boolean | "upgrade" | "standalone" | "windows" }>({
  signedLab: [false,{option:true}],
  enrollmentLab: [false, { option: true }],
  hardwareLab: [false, { option: true }],
  resourceLab: [false, { option: true }],
  backendLab: [false, { option: true }],
  multiLab: [false, { option: true }],
  peer: async ({ multiLab }, use) => {
    const peer = multiLab ? new FakeLemonade() : null;
    try { await use(peer); } finally { await peer?.stop(); }
  },
  page: async ({ page, peer, backendLab, resourceLab, hardwareLab, enrollmentLab, signedLab }, use, info) => {
    const fake = new FakeLemonade();
    let attempts = 0;
    const receiver = createServer((req, res) => {
      req.resume();
      res.writeHead(++attempts === 1 ? 503 : 204).end();
    });
    await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
    const config = parseConfig({ servers: [
      ...(peer ? [{ id: 'peer', name: 'Peer', url: await peer.start() }] : []),
      { id: 'alpha', name: 'Alpha', url: await fake.start(), requiredModels: ['chat'] }] });
    fake.models = [model('assistant', { pinned: true })];
    if (resourceLab) {
      const path = '/private/cache/models--demo--story/snapshots/' + 'a'.repeat(40) + '/story.gguf';
      fake.onDisk = ['story','second-id'].map(id => ({
        id, labels: ['chat'], recipe: 'llamacpp', size: 2, checkpoint_status: [{ type: 'main', path, present: true }],
      }));
    }
    config.servers[0]!.commands = true;
    if (backendLab) {
      fake.testBackends();
      fake.models = [];
      config.servers[0]!.requiredModels = [];
      config.servers[0]!.backendCommands = true;
    }
    if (hardwareLab) {
      fake.testBackends();
      fake.models = [];
      fake.onDisk.push(...['cuda','rocm','cpu'].map(backend => ({ id: 'only-' + backend, labels: ['chat'],
        size: 2, recipe: 'llamacpp', recipe_options: { llamacpp_backend: backend } })));
      config.servers[0]!.requiredModels = ['only-cuda'];
    }
    const store = new Store(info.outputPath('fleet.db'));
    const fleet = new Fleet(config, store);
    const settings = new Settings(store, fleet, config, {
      LEMON_GROVE_WEBHOOK: 'http://127.0.0.1:' + (receiver.address() as AddressInfo).port,
    });
    const access = new Access(store);
    await access.setup({ code: access.setupCode, name: 'demo', password: 'testing-only' }, '', '');
    const windows=enrollmentLab==='windows';
    const lab = enrollmentLab ? await machineLab(config.servers[0]!.url,enrollmentLab==="upgrade",windows||enrollmentLab==="standalone",windows) : null;
    const previous = process.env.LEMON_GROVE_ENROLLMENT;
    if (lab) process.env.LEMON_GROVE_ENROLLMENT = lab.file;
    else delete process.env.LEMON_GROVE_ENROLLMENT;
    const releaseEnv={...process.env};
    delete process.env.LEMON_GROVE_AGENT_SIGNER;
    delete process.env.LEMON_GROVE_AGENT_SIGNATURE;
    delete process.env.LEMON_GROVE_WINDOWS_AGENT_SIGNER;
    delete process.env.LEMON_GROVE_WINDOWS_AGENT_SIGNATURE;
    if(windows){
      const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
      writeFileSync(info.outputPath('windows.pem'),publicKey.export({type:'spki',format:'pem'}));
      writeFileSync(info.outputPath('windows.sig'),sign('sha256',windowsAgentPackage().bytes,privateKey));
      process.env.LEMON_GROVE_WINDOWS_AGENT_SIGNER=info.outputPath('windows.pem');
      process.env.LEMON_GROVE_WINDOWS_AGENT_SIGNATURE=info.outputPath('windows.sig');
    }
    if(signedLab){
      const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
      writeFileSync(info.outputPath('signer.pem'),publicKey.export({type:'spki',format:'pem'}));
      writeFileSync(info.outputPath('archive.sig'),sign('sha256',agentPackage().bytes,privateKey));
      process.env.LEMON_GROVE_AGENT_SIGNER=info.outputPath('signer.pem');
      process.env.LEMON_GROVE_AGENT_SIGNATURE=info.outputPath('archive.sig');
    }
    const app = createApp(fleet, [], settings, access);
    for(const key of ['LEMON_GROVE_AGENT_SIGNER','LEMON_GROVE_AGENT_SIGNATURE','LEMON_GROVE_WINDOWS_AGENT_SIGNER','LEMON_GROVE_WINDOWS_AGENT_SIGNATURE']){
      if(releaseEnv[key]===undefined)delete process.env[key];
      else process.env[key]=releaseEnv[key];
    }
    if (previous === undefined) delete process.env.LEMON_GROVE_ENROLLMENT;
    else process.env.LEMON_GROVE_ENROLLMENT = previous;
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
      if(lab&&(windows||enrollmentLab==='standalone'))expect(lab.calls).toEqual(['telemetry','telemetry']);
      else if (lab) expect(lab.calls).toEqual(Array(enrollmentLab==='upgrade'?5:4).fill('inventory'));
    } finally {
      lab?.close();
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

test.describe('Multiple servers', () => {
  test.use({ multiLab: true });
  test('another server going offline does not redirect model actions', async ({ page, peer }) => {
    await page.locator('header a[href="#models"]').click();
    const target = page.getByLabel('Model server');
    await target.selectOption({ label: 'Alpha' });
    const placement = page.locator('[data-tab="Placement"]');
    await placement.click();
    const first = page.locator('[data-matrix-node]').first();
    await expect(first).toHaveText('Peer');
    await peer!.stop();
    await expect(first).toHaveText('Peer (offline)', { timeout: 16000 });
    await expect(target.locator('option:checked')).toHaveText('Alpha');
    await expect(placement).toHaveAttribute('aria-pressed', 'true');
  });
});

test('navigation keeps machine management in Machines and closes editors on Back', async ({page}) => {
  await page.locator('#tomachines').click();
  await page.getByRole('link',{name:'Manage',exact:true}).click();
  await expect(page).toHaveURL(/#machines\/manage/);
  await expect(page.locator('#tomachines')).toHaveAttribute('aria-current','page');
  await expect(page.locator('.settings')).toHaveCount(0);
  await page.getByRole('button',{name:'Register machine'}).click();
  await page.getByLabel('Machine type').selectOption('vm');
  await page.getByRole('button',{name:'Save machine'}).click();
  await expect(page.locator('.mc-banner')).toContainText('Virtual machine');
  await page.locator('header a[href="#fleet"]').click();
  await expect(page.locator('[data-about]').first()).toContainText('VM');
  await page.locator('#tosettings').click();
  await page.getByRole('button',{name:'Add a server'}).click();
  await page.goBack();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.goto(new URL('/#settings-machines',page.url()).href);
  await expect(page.locator('.mc-banner')).toContainText('Virtual machine');
  await expect(page).toHaveURL(/#machines\/manage/);
});

test('server filters update the address in History and Backends',async({page})=>{
  await page.locator('header a[href="#history"]').click();
  await page.getByLabel('Server',{exact:true}).selectOption('alpha');
  await expect(page).toHaveURL(/#history-alpha$/);
  await page.locator('#tobackends').click();
  await page.locator('[data-node-filter]').selectOption('alpha');
  await expect(page).toHaveURL(/#backends-alpha$/);
  await page.reload();
  await expect(page.locator('[data-node-filter]')).toHaveValue('alpha');
  await page.locator('[data-node-filter]').selectOption('');
  await expect(page).toHaveURL(/#backends$/);
});

test('Library refresh retains filters and mobile actions are in view',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.locator('header a[href="#models"]').click();
  const search=page.getByLabel('Search models');
  await expect(search).toBeVisible();
  expect(await page.locator('.model-tabs button').evaluateAll(buttons =>
    new Set(buttons.map(b=>b.getBoundingClientRect().top)).size)).toBeLessThanOrEqual(2);
  await search.fill('chat');
  await page.getByLabel('Model state').selectOption({label:'Installed'});
  await page.locator('#model-tools [data-refresh]').click();
  await expect(search).toHaveValue('chat');
  await expect(page.getByLabel('Model state')).toHaveValue('Installed');
  const box=page.locator('[data-rows] .scroll');
  await expect.poll(()=>box.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('button',{name:'Clear filters'}).click();
  await expect(search).toHaveValue('');
  await expect(page.getByLabel('Model state')).toHaveValue('Compatible');
});

test('short observation windows distinguish small coverage from zero', async ({ page }) => {
  await page.route('**/api/availability?days=7', async route => {
    const response = await route.fetch();
    const data = await response.json();
    Object.assign(data.rows[0], { up: 1000, down: 0, maintenance: 0 });
    await route.fulfill({ json: data });
  });
  await page.locator('header a[href="#availability"]').click();
  await expect(page.locator('.availability .kpi').nth(1)).toContainText('<0.01%');
  await expect(page.locator('.availability')).toContainText('Limited coverage');
});

test('a failed filter change cannot leave previous incidents or uptime under new filters',async({page})=>{
  await page.locator('header a[href="#incidents"]').click();
  await expect(page.locator('.issues [data-id]').first()).toBeVisible();
  const reject = (r: import('@playwright/test').Route)=>r.fulfill({status:503,json:{error:'Temporarily unavailable'}});
  await page.route('**/api/incidents?**',reject);
  await page.getByLabel('Status',{exact:true}).selectOption('closed');
  await expect(page.locator('#main [role=status]')).toContainText('Temporarily unavailable');
  await expect(page.locator('.issues [data-id]')).toHaveCount(0);
  await page.locator('header a[href="#availability"]').click();
  await expect(page.locator('.availability .kpi').first()).toBeVisible();
  await page.route('**/api/availability?days=1',reject);
  await page.getByText('1d',{exact:true}).click();
  await expect(page.locator('#main [role=status]')).toContainText('Temporarily unavailable');
  await expect(page.locator('.availability .kpi')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Export CSV'})).toBeDisabled();
  await page.unroute('**/api/availability?days=1');
  await page.getByRole('button',{name:'Refresh'}).click();
  await expect(page.locator('.availability .kpi').first()).toBeVisible();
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

test.describe('Hardware choices', () => {
  test.use({ hardwareLab: true });

  test('preserves an unsupported requirement and offers only verified loads', async ({ page }) => {
    await page.goto(new URL('/#settings-servers', page.url()).href);
    await page.locator('[data-id="alpha"] [data-edit]').first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('[name=requiredModels]')).toHaveValue('only-cuda');
    await expect(dialog).toContainText('Unverified references');
    await expect(dialog.locator('[data-suggest] option')).toHaveText(['Add from this server…', 'chat', 'only-cpu']);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.goto(new URL('/#node-alpha', page.url()).href);
    await page.getByRole('button', { name: 'Load a model' }).click();
    await dialog.locator('[name=model]').selectOption('only-cpu');
    await expect(dialog.locator('[name=model] option')).toHaveCount(3);
    await expect(dialog.locator('[name=backend] option')).toHaveText(['Server default', 'cpu']);
  });

  test('library hides incompatible variants while preserving the installed inventory', async ({page}) => {
    await page.goto(new URL('/#models',page.url()).href);
    const tools = page.locator('#model-tools');
    const choices = tools.locator('[data-rows]');
    await expect(choices).toContainText('only-cpu');
    await expect(choices).not.toContainText('only-cuda');
    const state = tools.getByLabel('Model state');
    await state.selectOption({label:'Runtime diagnostics'});
    await expect(choices).toContainText('only-cuda');
    await expect(choices).not.toContainText('only-cpu');
    await state.selectOption({label:'Installed'});
    await expect(choices).toContainText('only-cuda');
    await expect(choices).toContainText('only-cpu');
    await page.goto(new URL('/#backends',page.url()).href);
    await expect(page.locator('[data-state]')).not.toContainText('Unsupported');
  });

  test('bulk loads drop choices outside the selected intersection before preview', async ({ page }) => {
    await page.route('**/api/settings/management', async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.servers.push({ ...data.servers[0], id: 'other', name: 'Other', loadable: ['chat'] });
      await route.fulfill({ json: data });
    });
    await page.goto(new URL('/#settings-management', page.url()).href);
    const rows = page.getByRole('table', { name: 'Fleet inventory' });
    await rows.locator('input[value=alpha]').check();
    await page.locator('[name=operation]').selectOption('model');
    const picker = page.locator('[data-command-model] select');
    await picker.selectOption('only-cpu');
    await rows.locator('input[value=other]').check();
    await expect(picker).toHaveValue('');
    await expect(picker.locator('option')).toHaveText(['Choose a verified model…', 'chat']);
    await expect(page.locator('[data-exclusions]')).toContainText('only-cpu');
  });

  test('runtime diagnostics keep unsupported evidence and a target change clears an invalid choice', async ({ page }) => {
    await page.route('**/api/settings/backends*', async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.nodes.push({ ...data.nodes[0], id: 'other', name: 'Other', verified: false, models: [] });
      await route.fulfill({ json: data });
    });
    await page.goto(new URL('/#backends', page.url()).href);
    const runtime = page.locator('[data-key]');
    await runtime.selectOption('llamacpp:rocm');
    await expect(runtime).not.toContainText('cuda');
    await page.getByText('Runtime diagnostics').click();
    await expect(page.locator('[data-excluded]')).toContainText('llamacpp:cuda');
    await page.locator('[data-node-filter]').selectOption('other');
    await expect(runtime).toHaveValue('');
    await expect(runtime.locator('option')).toHaveCount(1);
    await expect(page.locator('[data-excluded]')).toContainText('Unverified');
  });
});

test.describe('Backend lab', () => {
  test.use({ backendLab: true });

  test('Backends replaces the legacy entry and stays independent of Settings on return', async ({ page }) => {
    await page.locator('#tosettings').click();
    const settings = page.getByRole('navigation', { name: 'Settings' });
    await expect(settings).toBeVisible();
    await expect(settings.getByRole('link', { name: 'Backends' })).toHaveCount(0);
    await page.goto(new URL('/#settings-backends', page.url()).href);
    await expect(page).toHaveURL(/#backends$/);
    await expect(page.locator('main h1')).toHaveText('Backends');
    await expect(page.locator('.top nav [aria-current]')).toHaveText(['Backends']);
    await expect(settings).toHaveCount(0);
    const refreshed = () => page.waitForResponse('**/api/settings/backends?node=alpha');
    await Promise.all([refreshed(), page.locator('[data-node-filter]').selectOption('alpha')]);
    await page.locator('[data-key]').selectOption('llamacpp:rocm');
    await Promise.all([refreshed(), page.getByRole('button', { name: 'Refresh', exact: true }).click()]);
    await expect(page.locator('[data-key]')).toHaveValue('llamacpp:rocm');
    await page.goBack();
    await expect(page).toHaveURL(/#settings$/);
    await expect(settings).toBeVisible();
    await expect(page.locator('[data-node-filter]')).toHaveCount(0);
    await page.goForward();
    await expect(page.locator('main h1')).toHaveText('Backends');
    await expect(page.locator('[data-node-filter]')).toHaveValue('alpha');
    await expect(page.locator('.top nav [aria-current]')).toHaveText(['Backends']);
  });

  test('viewer and open sessions cannot load the manager through direct or legacy links', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', request => {
      if (/\/api\/settings\/(backends|nas|machines|machine-types)/.test(request.url())) requests.push(request.url());
    });
    for (const user of [{ name: 'reader', role: 'viewer' }, null]) {
      await page.route('**/api/session', route => route.fulfill({ json: { user, openView: true, setup: false } }));
      await page.reload();
      await expect(page.locator('#me')).toBeVisible();
      await expect(page.locator('#tobackends')).toBeHidden();
      await expect(page.locator('#tonas')).toBeHidden();
      for (const hash of ['#backends', '#backends-alpha', '#settings-backends', '#nas', '#machines', '#machines/manage', '#settings-machines', '#storage']) {
        await page.goto(new URL('/' + hash, page.url()).href);
        await expect(page).toHaveURL(new URL('/' + (hash === '#settings-backends' ? '#backends' : hash === '#settings-machines' ? '#machines/manage' : hash), page.url()).href);
        await expect(page.locator('.top nav [aria-current]')).toHaveText(['Fleet']);
        await expect(page.locator('[data-node-filter]')).toHaveCount(0);
      }
      await page.unroute('**/api/session');
    }
    expect(requests).toEqual([]);
  });

  test('bulk install preview, download control and persistent history on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('link', { name: 'Backends' }).click();
    await expect(page.locator('main h1')).toHaveText('Backends');
    await expect(page.locator('.top nav [aria-current]')).toHaveText(['Backends']);
    await expect(page.getByRole('navigation', { name: 'Settings' })).toHaveCount(0);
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
    await expect(page).toHaveURL(/#backends-alpha$/);
    await expect(page.locator('main h1')).toHaveText('Backends');
    await expect(page.locator('[data-node-filter]')).toHaveValue('alpha');
    await expect(page.locator('[data-test-node]')).toHaveValue('alpha');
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

test.describe('resource intelligence', () => {
  test.use({ resourceLab: true });
  test('volume links reach current members across resize and exclude unrelated or stale nodes', async ({page})=>{
    const nodes=['Alpha','Beta','Gamma','Delta','Extra'].map((name,i)=>({
      id:name.toLowerCase(),name,agent:'ready',fresh:i!==3,kind:i===2?'direct':'view',volume:i===4?'other':'pool'
    }));
    const data={node:'alpha',at:Date.now(),nodes,models:[],benchmarks:[],volumes:[
      {id:'pool',kind:'shared',nodes:['alpha','beta','gamma','delta'],free:3,total:4},
      {id:'local:alpha',kind:'local',nodes:['alpha'],free:0,total:2},
      {id:'reported:extra',kind:'reported',nodes:['extra'],free:1,total:4},
      {id:'pool',kind:'shared',nodes:['alpha'],conflict:true}
    ]};
    await page.route('**/api/settings/models',async route=>{
      if (route.request().postDataJSON().action==='inspect') return route.fulfill({json:{intelligence:data}});
      await route.continue();
    });
    await page.getByRole('link',{name:'Models',exact:true}).click();
    const tools=page.locator('#model-tools');
    await tools.getByRole('button',{name:'Storage',exact:true}).click();
    const map=tools.locator('.resource-map');
    const paths=map.locator('.volume-links path');
    await expect(map.locator('[data-linked]')).toHaveCount(3);
    await expect(map.locator('[data-unverified]')).toContainText('Delta');
    await expect(map).not.toContainText('Extra');
    await expect(map).toContainText('Direct share');
    for (const width of [1440,390,320]) {
      await page.setViewportSize({width,height:900});
      // Check both ends of each actual path, not just its presence.
      await expect.poll(async()=>map.evaluate(el=>{
        const image=el.querySelector('.device')!.getBoundingClientRect();
        const list=el.querySelector('.volume-members')!.getBoundingClientRect();
        const rows=[...el.querySelectorAll('[data-linked]')].map(b=>b.getBoundingClientRect())
          .filter(b=>b.y+b.height/2>=list.top && b.y+b.height/2<=list.bottom);
        const wires=[...el.querySelectorAll('.volume-links path')];
        return rows.length>0 && wires.length===rows.length && wires.every((p,i)=>{
          const box=p.getBoundingClientRect(), row=rows[i]!;
          const top=image.y+image.height/2, bottom=row.y+row.height/2;
          return Math.abs(box.left-(image.x+image.width*190/202))<1 && Math.abs(box.right-row.left)<1 &&
            Math.abs(box.top-Math.min(top,bottom))<1 && Math.abs(box.bottom-Math.max(top,bottom))<1;
        });
      })).toBe(true);
    }
    const first=map.locator('.volume-members button').first();
    const list=map.locator('.volume-members');
    await list.evaluate(el=>{el.style.maxHeight='90px'; el.scrollTop=0;});
    await expect(paths).toHaveCount(1);
    await list.evaluate(el=>{el.scrollTop=el.scrollHeight;});
    await expect(paths).toHaveCount(0);
    await first.focus();
    await expect(paths).toHaveCount(1);
    await tools.getByLabel('Inspect volume').selectOption('1');
    await expect(paths).toHaveCount(1);
    await expect(map.locator('.device')).toHaveCount(0);
    for(const option of ['2','3']){
      await tools.getByLabel('Inspect volume').selectOption(option);
      await expect(paths).toHaveCount(0);
      await expect(map.locator('[data-unverified]')).toHaveCount(1);
    }
  });

  test('checkpoint details and protected planning use the authenticated inventory', async ({ page }) => {
    await page.getByRole('link', { name: 'Models', exact: true }).click();
    const tools = page.locator('#model-tools');
    await tools.getByRole('button', { name: 'story', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('models--demo--story');
    await expect(dialog).toContainText('second-id');
    await expect(dialog).not.toContainText('/private/');
    await dialog.getByRole('button', { name: 'Review placement' }).click();
    await expect(tools.getByLabel('Placement model')).toHaveValue('0');
    await expect(tools).toContainText('Blocked');
    await expect(tools).toContainText('Placement permission disabled');
    await tools.getByLabel('Placement model').selectOption({ label: 'second-id' });
    await tools.getByText('Simulate copy and rollback').click();
    const preview = tools.locator('.resource-preview');
    await preview.getByLabel('Local free · GiB').fill('12');
    await preview.getByLabel('Repository · GiB').fill('13');
    await expect(preview.getByRole('button', { name: 'Simulate copy' })).toBeDisabled();
    await preview.getByLabel('Repository · GiB').fill('5');
    await preview.getByRole('button', { name: 'Simulate copy' }).click();
    await expect(preview.locator('output')).toContainText('7 GiB free');
    await preview.getByLabel('Simulation conditions').selectOption({ label: 'Shared volume offline' });
    await expect(preview.getByRole('button', { name: 'Simulate rollback' })).toBeDisabled();
    await preview.getByLabel('Simulation conditions').selectOption('');
    await preview.getByRole('button', { name: 'Simulate rollback' }).click();
    await expect(preview.locator('output')).toContainText('Local copy retained · 7 GiB free');
    await preview.getByRole('button', { name: 'Simulate reuse' }).click();
    await expect(preview.locator('output')).toContainText('7 GiB free');
    await tools.getByRole('button', { name: 'Agent checks' }).click();
    await expect(tools).toContainText('No storage agent configured');
    await tools.getByRole('button', { name: 'Storage', exact: true }).click();
    await expect(tools).toContainText('Storage topology');
    await tools.getByLabel('Checkpoint filter').selectOption('aliases');
    await expect(tools.locator('[data-checkpoints] button')).toHaveCount(2);
    await tools.getByLabel('Checkpoint filter').selectOption('split');
    await expect(tools).toContainText('No matching checkpoints');
    await tools.getByLabel('Checkpoint filter').selectOption('unknown');
    await tools.getByRole('button', { name: 'second-id', exact: true }).click();
    await expect(dialog).toContainText('story');
    await page.keyboard.press('Escape');
    const download = page.waitForEvent('download');
    await tools.getByRole('button', { name: 'Export JSON' }).click();
    const file = await (await download).path();
    const summary = readFileSync(file, 'utf8');
    expect(summary).not.toContain('/private/');
    expect(JSON.parse(summary).models[0].aliases).toEqual(['second-id']);
  });

  test('mobile resource views separate shared capacity from container headroom', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const data = {
      node: 'alpha', at: Date.now(), volumes: [
        { id: 'pool', kind: 'shared', nodes: ['alpha'], free: 3 * 2**30, total: 4 * 2**30 },
        { id: 'disk', kind: 'local', nodes: ['alpha'], free: null, total: null },
      ], nodes: [{ id: 'alpha', name: 'Alpha', fresh: true, kind: 'view', agent: 'ready',
        scope: 'container', memory: { available: 2**30, total: 4 * 2**30 }, diagnostics: [] }],
      models: [], benchmarks: [],
    };
    await page.route('**/api/settings/models', async route => {
      const { action } = route.request().postDataJSON();
      if (action === 'inspect') return route.fulfill({ json: { intelligence: data } });
      if (action === 'intelligence') return route.fulfill({ json: data });
      await route.continue();
    });
    await page.getByRole('link', { name: 'Models', exact: true }).click();
    const tools = page.locator('#model-tools');
    await tools.getByRole('button', { name: 'Storage', exact: true }).click();
    await expect(tools).toContainText('75.0%');
    await tools.getByLabel('Volume filter').selectOption('local');
    await expect(tools.locator('[data-kind=shared]')).toBeHidden();
    await tools.getByLabel('Inspect volume').selectOption('1');
    await expect(tools).toContainText('Missing, stale or inconsistent');
    await tools.locator('[data-agent]').click();
    await expect(tools).toContainText('Alpha · readiness');
    await tools.getByRole('button', { name: 'Hosts' }).click();
    await tools.getByLabel('Parallel requests').fill('4');
    await expect(tools.locator('output')).toContainText('8 GiB required. Host headroom unknown.');
    await tools.getByLabel('Context · tokens').fill('-1');
    await expect(tools.locator('output')).toContainText('Check all values');
    expect(await tools.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  test('strategies show excluded runs and payback without requesting changes', async ({ page }) => {
    const commands: string[] = [];
    await page.route('**/api/settings/models', async route => {
      const { action } = route.request().postDataJSON();
      if (action !== 'intelligence') {
        if (!['library','summary'].includes(action)) commands.push(action);
        return route.continue();
      }
      const result = { local: { duration: 100 }, shared: { duration: 200 } };
      await route.fulfill({ json: { node: 'alpha', at: Date.now(), pending: true,
        benchmarks: [{ model: 'story', local: 4, shared: 3, profile: 'standard', tokens: 64,
          excluded: [{ reason: 'Different runtime', count: 2 }], reads: [], result }],
        models: [{ model: 'story', location: 'shared', advisor: {
          workload: 'idle', status: 'blocked', target: 'local', performance: 'local', balanced: 'local',
          storageSaving: 'shared', payback: 5, reasons: ['Unresolved storage switch'], eligible: false,
        } }],
      } });
    });
    await page.getByRole('link', { name: 'Models', exact: true }).click();
    const tools = page.locator('#model-tools');
    await tools.getByRole('button', { name: 'Placement', exact: true }).click();
    await expect(tools).toContainText('Unresolved storage switch');
    await expect(tools).toContainText('2 × Different runtime');
    const output = tools.locator('[data-strategy] output');
    await expect(output).toContainText('Matched medians · local');
    await tools.getByLabel('Copy seconds').fill('25');
    await expect(output).toContainText('shared · Local copy breaks even after 250 requests');
    await tools.getByRole('button', { name: 'Performance', exact: true }).click();
    await expect(output).toContainText('local · Local copy');
    await tools.getByRole('button', { name: 'Storage saving' }).click();
    await expect(output).toContainText('shared · Local copy');
    await tools.getByText('Cold load and storage reads (0)').click();
    await expect(tools).toContainText('Not measured');
    expect(commands).toEqual([]);
  });
});
test('Storage registry previews, saves and removes metadata without changing a server', async ({page}) => {
  await page.getByRole('link',{name:'Settings'}).click();
  await page.locator('main').getByRole('link',{name:'Storage',exact:true}).click();
  const panel = page.locator('#section');
  await panel.getByRole('button',{name:'Add mapping'}).click();
  await panel.getByLabel('Volume ID').fill('pool');
  await panel.getByLabel('Cache root ID').fill('hub');
  await panel.getByLabel('Mapped server').selectOption({label:'Alpha'});
  await panel.getByLabel('Folder on server').fill('/srv/models');
  await panel.getByRole('button',{name:'Preview mapping'}).click();
  await expect(panel).toContainText('Preview only');
  await panel.getByRole('button',{name:'Save registry'}).click();
  await expect(panel).toContainText('Registry saved');
  await page.reload();
  await expect(panel).toContainText('/srv/models');
  await expect(panel).toContainText('Declared only');
  await page.setViewportSize({width:390,height:844});
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await panel.getByRole('button',{name:'Remove',exact:true}).click();
  await panel.getByRole('button',{name:'Save registry'}).click();
  await expect(panel).toContainText('Revision 2');
  await expect(panel).not.toContainText('/srv/models');
});

test('Configuration profiles compare launch values locally without issuing orders', async ({page}) => {
  const commands: string[] = [];
  page.on('request',req => { if (req.method() !== 'GET') commands.push(req.method()); });
  await page.getByRole('link',{name:'Settings'}).click();
  await page.getByRole('link',{name:'Profiles',exact:true}).click();
  const panel = page.locator('#section');
  await expect(panel).toContainText('assistant');
  await panel.getByRole('combobox',{name:'Profile',exact:true}).selectOption({label:'Long context'});
  await expect(panel).toContainText('4096 → 16384');
  await expect(panel).toContainText('Unknown');
  await panel.getByLabel('Context tokens').fill('2048');
  await expect(panel).toContainText('-2048 to target');
  await panel.getByLabel('Parallel requests').fill('0');
  await expect(panel).toContainText('Enter a valid context');
  expect(commands).toEqual([]);
});

test('Machines register and group instances without an agent, retain metadata and remove safely', async ({page})=>{
  await page.locator('#tomachines').click();
  await page.getByRole('link',{name:'Manage',exact:true}).click();
  const box=page.locator('#section');
  await box.getByText('Register machine',{exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Name',{exact:true}).fill('Studio');
  await dialog.getByRole('button',{name:'Save machine'}).click();
  await expect(box).toContainText('1 registered');
  await page.reload();
  await expect(box).toContainText('Studio');
  await box.getByText('Agent details').click();
  await expect(box).toContainText('No matching enrollment');
  await box.getByText('Prepare this agent').click();
  await expect(box.getByText(/Provision mutual TLS/)).toBeVisible();
  await box.getByText('Resources',{exact:true}).click();
  await expect(box).toContainText('No verified host totals');
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>page.evaluate('document.documentElement.scrollWidth<=document.documentElement.clientWidth+1')).toBe(true);
  await box.getByText('Overview',{exact:true}).click();
  await box.getByRole('button',{name:'Remove',exact:true}).click();
  await dialog.getByRole('button',{name:'Confirm'}).click();
  await expect(box).toContainText('0 registered');
  await expect(box).toContainText('Alpha');
});

test.describe('Inventory enrollment',()=>{
  test.use({enrollmentLab:true});
  test('Machines pair an inventory-only agent over mTLS and recheck before saving', async ({page})=>{
    await page.locator('#tomachines').click();
    await page.getByRole('link',{name:'Manage',exact:true}).click();
    const box=page.locator('#section'), d=page.getByRole('dialog');
    await box.getByText('Register machine',{exact:true}).click();
    await d.getByRole('button',{name:'Save machine'}).click();
    await box.getByText('Agent details').click();
    for (const cancel of [true,false]) {
      await box.getByRole('button',{name:'Pair agent'}).click();
      await d.getByText('Continue').click();
      await expect(d.getByText('Continue')).toBeDisabled();
      await d.getByRole('checkbox').check();
      await d.getByText('Continue').click();
      await d.getByText('Run checks').click();
      await expect(d).toContainText('Certificate SHA-256');
      if (cancel) {
        await d.getByText('Cancel').click();
        await expect(box).toContainText('Revision 1');
      }
    }
    await expect(d.getByText('Confirm pairing')).toBeDisabled();
    await d.getByRole('checkbox').check();
    await d.getByText('Confirm pairing').click();
    await expect(box).toContainText('Revision 2');
    await page.reload();
    await box.getByText('Agent details').click();
    await box.getByText('Check inventory').click();
    await expect(box).toContainText('Inventory checked');
    await box.getByText('Resources',{exact:true}).click();
    await expect(box).toContainText('1 reporting host');
    await box.getByText('Agent',{exact:true}).click();
    await box.getByText('Forget pairing').click();
    await d.getByText('Confirm',{exact:true}).click();
    await expect(box).toContainText('Revision 3');
  });
});

test('Linux inventory package is admin-served, checked and downloadable without enrollment', async ({page})=>{
  await page.locator('#tomachines').click();
  await page.getByRole('link',{name:'Manage',exact:true}).click();
  const box=page.locator('#section'), d=page.getByRole('dialog');
  await box.getByText('Register machine',{exact:true}).click();
  await d.getByRole('button',{name:'Save machine'}).click();
  await box.getByText('Agent details').click();
  await box.getByText('Prepare install',{exact:true}).click();
  await expect(d).toContainText('Unsigned lab package');
  const expected=agentPackage();
  await expect(d).toContainText(expected.sha256);
  const waiting=page.waitForEvent('download');
  await d.getByText('Download archive').click();
  const file=await waiting;
  expect(file.suggestedFilename()).toBe(expected.filename);
  expect(readFileSync(await file.path())).toEqual(expected.bytes);
  await d.getByText('Cancel').click();
  await box.getByText('Activity',{exact:true}).click();
  await expect(box).toContainText('package · served');
});

test.describe('Agent lifecycle',()=>{
  test.use({enrollmentLab:'upgrade'});
  test('Agent update waits for approval and suspension persists across reload',async ({page})=>{
    await page.locator('#tomachines').click();
    await page.getByRole('link',{name:'Manage',exact:true}).click();
    const box=page.locator('#section'), d=page.getByRole('dialog');
    await box.getByText('Register machine',{exact:true}).click();
    await d.getByRole('button',{name:'Save machine'}).click();
    await box.getByText('Agent details').click();
    await box.getByRole('button',{name:'Pair agent'}).click();
    await d.getByText('Continue').click();
    await d.getByRole('checkbox').check();
    await d.getByText('Continue').click();
    await d.getByText('Run checks').click();
    await d.getByRole('checkbox').check();
    await d.getByText('Confirm pairing').click();
    await box.getByText('Agent details').click();
    await expect(box).toContainText('Review update');
    await box.getByText('Review change').click();
    await expect(d).toContainText('0.10.0');
    await expect(d.getByText('Approve update')).toBeDisabled();
    await d.getByRole('checkbox').check();
    await d.getByText('Approve update').click();
    await expect(box.locator('.ag-versions strong').first()).toHaveText(agentPackage().version);
    await box.getByText('Suspend',{exact:true}).click();
    await d.getByRole('checkbox').check();
    await d.getByRole('button',{name:'Suspend checks'}).click();
    await expect(box).toContainText('Verify & resume');
    await page.reload();
    await box.getByText('Agent details').click();
    await expect(box.getByText('Check inventory')).toHaveCount(0);
    await page.setViewportSize({width:390,height:844});
    await expect.poll(()=>page.evaluate('document.documentElement.scrollWidth<=document.documentElement.clientWidth+1')).toBe(true);
    await box.getByText('Verify & resume').click();
    await d.getByRole('checkbox').check();
    await d.getByRole('button',{name:'Verify & resume'}).click();
    await expect(box.getByText('Check inventory')).toBeVisible();
    await box.getByText('Activity',{exact:true}).click();
    await expect(box).toContainText('approve update · verified');
    await expect(box).toContainText('resume · verified');
    await box.getByText('Agent',{exact:true}).click();
    for (const side of ['server','client']) {
      await box.getByText('Rotate '+side,{exact:true}).click();
      await expect(d).toContainText('independent');
      await d.getByText('Cancel').click();
    }
    await box.getByText('Record revocation request').click();
    await d.getByRole('checkbox').check();
    await d.getByRole('button',{name:'Record revocation request'}).click();
    await expect(box.getByText('Check inventory')).toHaveCount(0);
    await box.getByText('Confirm CA revocation').click();
    await d.getByRole('checkbox').check();
    await d.getByRole('button',{name:'Confirm CA revocation'}).click();
    await expect(box).toContainText('Certificate revoked');
  });
});

test('NAS inventory is opt-in and separates mount evidence from historical checks', async ({page}) => {
  const panel = page.locator('[data-nas]');
  const open = async () => {
    await page.getByRole('link',{name:'Settings'}).click();
    await page.locator('main').getByRole('link',{name:'Storage',exact:true}).click();
  };
  await open();
  await expect(panel).toContainText('No companions configured');
  const scan = panel.getByRole('button',{name:'Check inventory'});
  await expect(scan).toBeDisabled();
  let requests = 0;
  await page.route('**/api/settings/nas', async route => {
    const at = Date.now();
    const refreshing = route.request().postDataJSON().action === 'refresh';
    if (refreshing) requests++;
    const sources = [{applianceId:'demo',status:'Ready',at,roots:1,observations:1}];
    const shares = [{applianceId:'demo',poolId:'pool-a',datasetId:'cache',rootId:'hub',at,
      protocols:['NFS','SMB'],count:1,total:8*2**30,free:2**30,skippedLinks:0}];
    const comparisons = [{node:'alpha',pool:'pool-a',root:'hub',mode:'mixed',protocol:'SMB',at,
      applianceId:'demo',status:'Compared',comparison:{count:1,items:[{name:'models--demo',id:'a'.repeat(64),result:'Local and NAS'}]}}];
    const snapshot = {at,revision:0,sources,shares,comparisons};
    await route.fulfill({json:{configured:['demo'],history:refreshing?[{at,revision:0,who:'admin',sources}]:[],
      snapshot:refreshing?snapshot:undefined}});
  });
  await page.locator('.planning [data-refresh]').click();
  await expect(scan).toBeEnabled();
  expect(requests).toBe(0);
  await scan.click();
  await expect(panel).toContainText('Physical capacity');
  await expect(panel).toContainText('Unknown');
  await panel.getByRole('button',{name:'Shares'}).click();
  await expect(panel).toContainText('NFS + SMB');
  await expect(panel).toContainText('1 GiB available of 8 GiB');
  await panel.getByRole('button',{name:'Reconcile'}).click();
  await panel.locator('summary').first().click();
  await expect(panel.getByText('Local and NAS')).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThan(3);
  await panel.getByRole('button',{name:'History'}).click();
  await expect(panel.locator('summary')).toContainText('admin');
  expect(requests).toBe(1);
});

test('NAS dashboard keeps host metrics separate from scans and reviews registry changes on mobile',async ({page})=>{
  const id='orchard', at=Date.now();
  const samples=Array.from({length:13},(_,i)=>({at:at-(12-i)*300000,cpu:20+i%5*7,ramTotal:64*2**30,
    ramAvailable:(30-i%4)*2**30,arc:17*2**30,hit:97,temperature:47,read:(40+i%5*20)*2**20,write:19*2**20,
    readOps:605,writeOps:80,rx:41*2**20,tx:112*2**20}));
  const status={name:'Orchard NAS',primary:'new',hostname:'orchard.local',version:'TrueNAS 25.10',cores:8,
    uptime:28*86400,at,metrics:samples.at(-1),pools:[{poolId:'tank',total:16*2**40,free:6*2**40,health:'online'}],
    datasets:[{datasetId:'models',poolId:'tank',used:6.5*2**40,quota:8*2**40,available:1.5*2**40}]};
  const source={applianceId:id,at,status:'Ready',observations:2,roots:2};
  let revision=2, scans=0, policy=15, delayed=false;
  await page.route('**/api/settings/nas/dashboard',async route=>{
    const req=route.request().postDataJSON();
    if (req.action==='preview'||req.action==='undo') {
      return route.fulfill({json:{token:'reviewed',pool:'tank',dataset:'models',from:'hub',to:'new',previous:1,count:1,
        nodes:[{node:'alpha',protocol:'NFS',mode:'direct',path:'/hub'}]}});
    }
    if(req.action==='apply'){ expect(req.token).toBe('reviewed');revision++; }
    if(req.action==='policy') policy=req.threshold;
    await route.fulfill({json:{configured:[id],device:{id,now:at,revision,enabled:true,status,metricsLive:!delayed,samples,
      alerts:delayed?['Host metrics unavailable or delayed']:[],policy:{threshold:policy,enabled:true,revision:0},events:[],
      mappings:[{node:'alpha',root:revision===3?'new':'hub',pool:'tank',mode:'direct'}],
      undo:revision===3?{from:'new',to:'hub'}:null}}});
  });
  await page.route('**/api/settings/nas', async route=>{
    if (route.request().postDataJSON().action==='list') return route.fulfill({json:{history:[]}});
    scans++;
    const shares=['hub','new'].map(rootId=>({applianceId:id,poolId:'tank',rootId,datasetId:'models',protocols:['NFS','SMB'],
      count:1,skippedLinks:0,at,total:8*2**30,free:2**30,repositories:[{repoId:'a'.repeat(64),revision:null}]}));
    await route.fulfill({json:{history:[{at,who:'admin',sources:[source],revision}],snapshot:{at,revision,sources:[source],shares,
      comparisons:[{node:'alpha',applianceId:id,mode:'direct',pool:'tank',root:'hub',at,protocol:'NFS',status:'Compared',
        comparison:{count:1,items:[{name:'models--demo',id:'a'.repeat(64),result:'Shared name'}]}}]}}});
  });
  const panel=page.locator('#nas-dashboard');
  const click=(name:string)=>panel.getByRole('button',{name,exact:true}).click();
  await page.locator('#tonas').click();
  await page.getByRole('link',{name:'NAS dashboard'}).click();
  await expect(page.locator('main h1')).toHaveText('Orchard NAS');
  await expect(panel).toContainText('6 TiB free');
  await click('Metrics');
  await click('24h');
  const range=panel.getByRole('button',{name:'24h',exact:true});
  await expect(range).toHaveAttribute('aria-pressed','true');
  await expect(range).toHaveCSS('color','rgb(20, 19, 13)');
  await expect(range).not.toHaveCSS('background-color','rgb(20, 19, 13)');
  await page.getByLabel('Inspect metric sample').press('ArrowLeft');
  await expect(panel.locator('output')).toContainText('Read 60 MiB/s');
  expect(scans).toBe(0);
  await click('Overview');
  await click('Check inventory');
  await expect(panel).toContainText('1.5 TiB');
  await expect(panel).toContainText('1 shared');
  await page.setViewportSize({width:390,height:844});
  await click('Reconcile');
  await expect(panel.getByRole('table')).toContainText('models--demo');
  await panel.getByRole('searchbox').fill('absent');
  await expect(panel.locator('[data-repo]')).toBeHidden();
  await click('Shares');
  await expect(panel).toContainText('NFS + SMB');
  await click('Review hub → new');
  await expect(panel.getByRole('dialog')).toContainText('/hub');
  expect(revision).toBe(2);
  await click('Confirm mappings');
  await expect(panel).toContainText('Registry saved');
  expect(revision).toBe(3);
  await click('Check inventory');
  await click('Undo mapping');
  await click('Confirm mappings');
  await expect(panel).toContainText('Registry 4');
  await click('History & alerts');
  await panel.getByLabel('Pool free space below (%)').fill('20');
  await click('Save alerts');
  await expect(panel).toContainText('Alert settings saved');
  expect(policy).toBe(20);
  delayed=true;
  await click('Overview');
  await click('Refresh dashboard');
  await expect(panel).toContainText('Host metrics unavailable or delayed');
  await expect(panel.locator('.nas-mini b').first()).toHaveText('Unknown');
  for(const width of [320,390,768,1024,1440]){
    await page.setViewportSize({width,height:844});
    expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThan(3);
  }
  expect(scans).toBe(2);
});

test('NAS dashboard has a safe initial state with no providers',async ({page})=>{
  await page.locator('#tonas').click();
  await expect(page.locator('main h1')).toHaveText('Storage');
  await expect(page.locator('main a[href^="#nas/"]')).toHaveCount(0);
  await page.getByRole('link',{name:'Storage settings'}).click();
  await expect(page.locator('[data-nas]')).toContainText('No companions configured');
});

test.describe('Windows agent',()=>{
  test.use({enrollmentLab:'windows'});
  test('signed download, fresh mTLS enrollment and telemetry without a Lemonade link',async({page})=>{
    const pkg=windowsAgentPackage();
    await page.locator('#tomachines').click();
    const modal=page.getByRole('dialog');
    const button=(name:string)=>modal.getByRole('button',{name,exact:true});
    await page.getByRole('button',{name:'Add machine'}).click();
    await modal.getByText('New machine',{exact:true}).click();
    await modal.getByLabel('Machine name').fill('Studio');
    await modal.getByLabel('Machine ID').fill('studio');
    await modal.getByLabel('Operating system').selectOption('Windows');
    await modal.getByLabel('Machine type').selectOption('vm');
    await modal.getByLabel('Agent platform').selectOption('other');
    await expect(modal.locator('.join-progress')).toBeHidden();
    await modal.getByLabel('Agent platform').selectOption('x64');
    await expect(modal.locator('.join-progress')).toBeVisible();
    await button('Register machine').click();
    await expect(modal).toContainText('Manual startup');
    await expect(modal).toContainText(pkg.filename);
    await expect(modal).not.toContainText('systemd');
    const download=page.waitForEvent('download');
    await button('Download archive').click();
    expect(readFileSync(await (await download).path()).equals(pkg.bytes)).toBe(true);
    await button('Verify agent').click();
    const pins=modal.locator('dd[data-pin]');
    await modal.getByLabel('Independently verified archive').fill(pkg.sha256);
    await modal.getByLabel('Independent agent SHA-256').fill(await pins.first().innerText());
    await modal.getByLabel('Independent console SHA-256').fill(await pins.last().innerText());
    await modal.getByRole('checkbox').check();
    await button('Confirm pairing').click();
    const panel=page.locator('.mt-panel');
    await expect(panel).toContainText('32 GiB');
    await expect(panel).toContainText('Network collection disabled');
    await expect(page.locator('.mo-group:visible')).toContainText('No Lemonade instance linked');
  });
});

test.describe('Machine agent',()=>{
  test.use({enrollmentLab:'standalone'});
  test('pair via mutual TLS, keep history on link, suspend without affecting the instance',async({page})=>{
    await page.locator('#tomachines').click();
    const modal=page.getByRole('dialog');
    await page.getByRole('button',{name:'Add machine'}).click();
    await modal.getByText('Existing agent',{exact:true}).click();
    await modal.getByLabel('Machine name').fill('Studio');
    await modal.getByLabel('Machine ID').fill('studio');
    await modal.getByLabel('Machine type').selectOption('vm');
    await modal.getByRole('button',{name:'Register machine'}).click();
    await modal.getByRole('button',{name:'Verify agent'}).click();
    await expect(modal).toContainText('Certificate SHA-256');
    const pins=modal.locator('dd[data-pin]');
    await modal.getByLabel('Independently verified archive').fill('a'.repeat(64));
    await modal.getByLabel('Independent agent SHA-256').fill(await pins.first().innerText());
    await modal.getByLabel('Independent console SHA-256').fill(await pins.last().innerText());
    await modal.getByRole('checkbox').check();
    await modal.getByRole('button',{name:'Confirm pairing'}).click();
    const panel=page.locator('.mt-panel');
    await expect(panel).toContainText('Connected');
    await expect(panel).toContainText('31%');
    await expect(panel).toContainText('4 GiB');
    await expect(panel).toContainText('0 B/s');
    await expect(panel.locator('.mt-plot')).toBeVisible();
    await expect(page.locator('.mo-group:visible')).toContainText('No Lemonade instance linked');
    await page.getByRole('button',{name:'Link Lemonade'}).click();
    await modal.getByRole('button',{name:'Link instance'}).click();
    await expect(page.locator('.mo-group:visible .mo-instance')).toContainText('Alpha');
    await expect(panel.locator('.mt-plot')).toBeVisible();
    await panel.getByRole('button',{name:'24 hours'}).click();
    await panel.getByRole('button',{name:/GPU/}).click();
    await expect(panel).toContainText('No GPU samples');
    await panel.getByRole('button',{name:/CPU/}).click();
    for(const width of [1440,768,390,320]){
      await page.setViewportSize({width,height:890});
      expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);
    }
    await page.goto(new URL('/#settings-machines',page.url()).href);
    await page.locator('[data-select="studio"]').click();
    await page.locator('[data-tab="Agent"]').click();
    await expect(page.locator('.mc-content')).toContainText('Protocol 2');
    await page.getByRole('button',{name:'Import status'}).click();
    const status={schema:1,machine:'studio',agentId:'1c810765-85d5-45a8-8462-d1dced91b45a',arch:'x64',distro:'debian',
      bootId:'1c810765-85d5-45a8-8462-d1dced91b45b',phase:'absent',at:Date.now(),active:false,enabled:false,
      digest:null,version:null,previous:null,staged:null};
    const upload=(value:object)=>modal.getByLabel('Service report').setInputFiles({
      name:'status.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(value))});
    await upload({...status,machine:'other'});
    await modal.getByRole('checkbox').check();
    await modal.getByRole('button',{name:'Record status'}).click();
    await expect(modal.getByRole('alert')).toContainText('UUID');
    await upload(status);
    await modal.getByRole('button',{name:'Record status'}).click();
    await expect(page.locator('.svc').first()).toContainText('absent · Operator report');
    await page.locator('[data-life="suspend"]').click();
    await modal.getByRole('checkbox').check();
    await modal.locator('.main').click();
    await expect(modal).not.toBeVisible();
    await page.locator('#tomachines').click();
    await expect(panel).toContainText('Suspended');
    await expect(panel.locator('.mt-metrics')).not.toContainText('31%');
    await expect(panel.locator('.mt-plot')).toBeVisible();
    await expect(page.locator('.mo-instance:visible')).toContainText('Alpha');
  });
});
test.describe('Permanent machine service',()=>{
  test.use({signedLab:true});
  test('signed installation plan and detached download work on mobile for Debian and Ubuntu only',async({page},info)=>{
    await page.setViewportSize({width:390,height:844});
    await page.locator('#tomachines').click();
    const modal=page.getByRole('dialog');
    await page.getByRole('button',{name:'Add machine'}).click();
    await modal.getByText('New machine',{exact:true}).click();
    await modal.getByLabel('Machine name').fill('Studio');
    await modal.getByLabel('Machine ID').fill('studio');
    await modal.getByRole('button',{name:'Register machine'}).click();
    const waiting=page.waitForEvent('download');
    await modal.getByRole('link',{name:'Download signature'}).click();
    const file=await waiting;
    expect(file.suggestedFilename()).toBe(agentPackage().filename+'.sig');
    expect(verify('sha256',agentPackage().bytes,readFileSync(info.outputPath('signer.pem')),readFileSync(await file.path()))).toBe(true);
    await modal.locator('.svc summary').click();
    const select=modal.getByLabel('Target platform');
    for(const label of ['Ubuntu · x64','Debian · x64']){
      await select.selectOption({label});
      await expect(modal.locator('[data-plan]')).toBeVisible();
      await expect(modal.locator('[data-plan]')).toContainText('activate --apply');
      await expect(modal.locator('[data-plan]')).toContainText('node -p "process.execPath"');
      await expect(modal.locator('[data-plan]')).toContainText('/opt/node24/bin/node');
      await expect(modal.locator('[data-plan]')).toContainText('retry only the status check');
      expect(await modal.evaluate(x=>x.scrollWidth<=x.clientWidth)).toBe(true);
    }
    await select.selectOption('other');
    await expect(modal.locator('[data-plan]')).toBeHidden();
  });
});
