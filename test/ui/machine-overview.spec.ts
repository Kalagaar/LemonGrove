import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const now=1_800_000_000_000;
const node={id:'one',name:'Alpha',online:true,lastSeen:now-2000,machine:'vm',ramTotal:12,gpuMemTotal:8,
  specs:{cpu:'Example CPU',gpus:[{name:'Example GPU'}]},hasNpu:true,npuUsable:true,
  meters:{cpu:25,ram:4,gpu:0,gpuMem:3,npu:12}};
const fleet={t:now,nodes:[node]};
const link={node:'one',endpoint:'first'};
const registry={instances:[link],rows:[
  {id:'host',name:'Host',kind:'bare-metal',os:'Linux',links:[]},
  {id:'guest',name:'Guest',kind:'vm',os:'Linux',parent:'host',links:[link]}
]};

// Intercept every request, including the registry. Never start a server or contact a machine.
async function open(page:Page, initial:unknown, reply:unknown, wait=Promise.resolve(), samples?:unknown[],initialId='') {
  const calls:unknown[]=[];
  await page.route('**/*',async route=>{
    const req=route.request(), path=new URL(req.url()).pathname;
    if(path==='/') return route.fulfill({ contentType:'text/html',body:`<!doctype html>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="style.css"><link rel="stylesheet" href="machine-overview.css">
      <main></main><script type="module">import {machineOverview} from './machine-overview.js';
      window.update=machineOverview(document.querySelector('main'),${JSON.stringify(initial)},undefined,${JSON.stringify(initialId)})</script>` });
    if(path==='/api/settings/machines') {
      calls.push([req.method(),req.postDataJSON()]);
      await wait;
      if(req.postDataJSON().action==='telemetry')return samples?route.fulfill({json:{samples,intervalMs:30000}}):route.fulfill({status:503,json:{error:'No history'}});
      return route.fulfill({status:reply?200:503,json:reply??{error:'Unavailable'}});
    }
    if(!['/style.css','/machine-overview.css','/machine-overview.js','/agent-setup.js','/machine-checks.js','/machine-onboarding.js','/agent-service.js','/agent-life.js','/machine-telemetry.js','/icons.js','/login.js'].includes(path)) return route.abort();
    await route.fulfill({contentType:path.endsWith('css')?'text/css':'text/javascript',body:readFileSync('web'+path)});
  });
  await page.goto('https://console.example.org/');
  await expect(page.locator('h1')).toHaveText('Machines');
  return calls;
}

test('group by current links, preserve open hardware and focus, suppress stale values',async ({page})=>{
  const ready=Promise.withResolvers<void>();
  const calls=await open(page,fleet,registry,ready.promise);
  const summary=page.locator('summary');
  await summary.click();
  await page.evaluate('window.update('+JSON.stringify({...fleet,nodes:[{...node,meters:{...node.meters,cpu:48}}]})+')');
  ready.resolve();
  const host=page.locator('article').filter({has:page.getByRole('heading',{name:'Host',exact:true})});
  await expect(host).toContainText('No Lemonade instance linked');
  await expect(host.locator('.mo-meter')).toHaveCount(0);
  const guest=page.locator('article').filter({has:page.getByRole('heading',{name:'Guest'})});
  await expect(guest).toContainText('Parent · Host');
  await expect(guest.locator('.mo-value')).toHaveText(['48%','4 GB / 12 GB','0%','3 GB / 8 GB','12%']);
  await expect(guest.getByText('Example CPU',{exact:false})).toBeVisible();
  await expect(summary).toBeFocused();
  await page.evaluate('window.update('+JSON.stringify({...fleet,t:now+180000})+')');
  await expect(guest.locator('.mo-status')).toHaveText('Stale');
  await expect(guest.locator('.mo-value')).toHaveText(['—','—','—','—','—']);
  await expect(summary).toBeFocused();
  expect(calls).toEqual([['POST',{action:'list'}]]);
});

test('zero registrations and changed endpoints never hide unassigned instances',async ({page})=>{
  await page.setViewportSize({width:320,height:780});
  await open(page,fleet,{rows:[],instances:[link]});
  await expect(page.getByRole('heading',{name:'Unassigned instances'})).toBeVisible();
  await expect(page.locator('a')).toHaveAttribute('href','#machines/manage');
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(320);
  await page.evaluate('window.update({t:1,nodes:[]})');
  await expect(page.getByRole('status')).toContainText('No machines or servers yet');
  await open(page,fleet,{...registry,instances:[{...link,endpoint:'replacement'}]});
  await expect(page.getByText(/link missing or changed/)).toBeVisible();
  await expect(page.locator('article').filter({hasText:'Unassigned instances'})).toContainText('Alpha');
});

test('failed registry keeps independent readings and late results cannot replace a different page',async ({page})=>{
  await open(page,fleet,null);
  await expect(page.getByRole('status')).toContainText('registry unavailable');
  await expect(page.locator('.mo-instance')).toContainText('Alpha');
  const ready=Promise.withResolvers<void>();
  await open(page,fleet,registry,ready.promise);
  await page.evaluate("document.querySelector('main').textContent='Another view'");
  const response=page.waitForResponse('**/api/settings/machines');
  ready.resolve();
  await response;
  await page.evaluate('window.update({t:1,nodes:[]})');
  await expect(page.locator('main')).toHaveText('Another view');
});

test('guest telemetry shows history failure and stale samples independently of service readings',async({page})=>{
  const sample={t:now-5000,at:now-5000,source:'agent',scope:'vm',error:null,cpu:46,rx:0,ramUsed:2**30};
  const data={...registry,revision:7,rows:[registry.rows[0],{...registry.rows[1],
    pair:{node:'@machine',version:'0.15.0',scope:'vm'}}],
    standalone:{guest:{eligible:true,configured:true,latest:sample}}};
  await open(page,fleet,data);
  await expect(page.locator('.mt-source')).toContainText('Connected');
  await expect(page.locator('.mt-metrics')).toContainText('46%');
  await expect(page.locator('.mt-chart')).toContainText('History unavailable');
  await page.evaluate('window.update('+JSON.stringify({t:now+120000,nodes:[{...node,lastSeen:now+120000}]})+')');
  await expect(page.locator('.mt-source')).toContainText('Stale');
  await expect(page.locator('.mt-metrics')).not.toContainText('46%');
  await expect(page.locator('.mo-instance .mo-status')).toHaveText('Online');
});

test('chart preserves reporting gaps, distinct units, scopes and keyboard access',async({page})=>{
  const sample={t:now-5000,at:now-5000,source:'agent',scope:'vm',error:null,cpu:46,rx:0,ramUsed:2**30};
  const data={...registry,revision:7,rows:[registry.rows[0],{...registry.rows[1],
    pair:{node:'@machine',version:'0.15.0',scope:'vm'}}],
    standalone:{guest:{eligible:true,configured:true,latest:sample}}};
  const samples=Array.from({length:25},(_,i)=>({...sample,t:sample.t-(24-i)*30000,cpu:i%5*12}));
  samples[3]!.scope='host';
  const replies=[...samples.slice(0,10),{...samples[10],error:'Agent unavailable',cpu:null},...samples.slice(11,15),...samples.slice(17)];
  const calls=await open(page,fleet,data,Promise.resolve(),replies);
  const chart=page.locator('.mt-chart');
  await expect(chart.locator('svg path[stroke]')).toHaveCount(4);
  await expect(page.locator('.mo-summary b')).toHaveText(['2','1','1 / 1','0']);
  await expect(page.locator('.mt-metrics')).toContainText('1 GiB');
  await expect(page.locator('.mt-metrics')).toContainText('0 B/s');
  const slider=chart.getByRole('slider');
  await slider.focus();
  await slider.press('Home');
  await expect(chart.locator('output')).toContainText('0%');
  for(let i=0;i<3;i++)await slider.press('ArrowRight');
  await expect(chart.locator('output')).toContainText('No data');
  await page.getByRole('button',{name:/RAM/}).click();
  await expect(chart).toContainText('1 GiB');
  await page.setViewportSize({width:320,height:800});
  const compact=page.getByLabel('Select machine');
  await compact.selectOption('host');
  await expect(page.locator('.mt-panel')).toBeHidden();
  await compact.selectOption('guest');
  await expect(chart).toBeVisible();
  expect(calls).toEqual([['POST',{action:'list'}],['POST',{action:'telemetry',id:'guest',revision:7}]]);
});

for(const networkConfigured of [true,false])test('Windows telemetry with adapter '+(networkConfigured?'unavailable':'disabled'),async({page})=>{
  const sample={t:now-5000,at:now-5000,source:'agent',scope:'vm',error:null,cpu:0,ramUsed:2**30,
    ramTotal:2**34,diskUsed:2**31,diskTotal:2**34,tx:null,rx:null};
  const data={...registry,revision:7,rows:[registry.rows[0],{...registry.rows[1],os:'Windows',
    pair:{node:'@machine',version:'0.19.0',scope:'vm'}}],
    standalone:{guest:{eligible:true,configured:true,networkConfigured,latest:sample}}};
  await open(page,fleet,data,Promise.resolve(),[{...sample,t:sample.t-30000},sample]);
  await expect(page.locator('.mt-quality')).toContainText(networkConfigured?'Partial':'Active');
  await expect(page.locator('.mt-note')).toContainText(networkConfigured?'adapter':'Network collection disabled');
  await expect(page.locator('.mt-note')).toContainText('RAM visible to Windows · 16 GiB');
  await expect(page.locator('.mt-metrics button').filter({hasText:'RAM'})).toHaveAttribute('title','RAM visible to Windows · 16 GiB');
  await expect(page.locator('.mt-source')).toContainText('Manual startup');
  const visible=page.locator('.mt-metrics button:visible');
  await expect(visible).toHaveCount(networkConfigured?5:3);
  await expect(visible.filter({hasText:'CPU'})).toContainText('0%');
  await expect(visible.filter({hasText:'GPU'})).toHaveCount(0);
});

test('small guest rates use adaptive units in tiles, axes and accessible chart values',async({page})=>{
  const sample={t:now-5000,at:now-5000,source:'agent',scope:'vm',error:null,cpu:0,ramUsed:2**30,
    rx:275,tx:1024,read:0,write:2**30};
  const data={...registry,revision:7,rows:[registry.rows[0],{...registry.rows[1],
    pair:{node:'@machine',version:'0.16.0',scope:'vm'}}],
    standalone:{guest:{eligible:true,configured:true,latest:sample}}};
  await open(page,fleet,data,Promise.resolve(),[{...sample,t:sample.t-30000,rx:2**20},sample]);
  const tiles=page.locator('.mt-metrics');
  for(const text of ['275 B/s','1 KiB/s','0 B/s','1 GiB/s'])await expect(tiles).toContainText(text);
  await tiles.getByRole('button',{name:/Network in/}).click();
  const chart=page.locator('.mt-chart');
  await expect(chart.locator('b')).toHaveText('Network in · MiB/s');
  await expect(chart.locator('output')).toContainText('275 B/s');
  await chart.getByRole('slider').press('Home');
  await expect(chart.getByRole('slider')).toHaveAttribute('aria-valuetext',/1 MiB\/s$/);
  await tiles.getByRole('button',{name:/Network out/}).click();
  await expect(chart.locator('b')).toHaveText('Network out · KiB/s');
  await expect(chart.locator('.mt-plot span').first()).toHaveText('1');
});

for(const first of [true,false])test('missing guest rates '+(first?'wait for a second reading':'remain unknown after two readings'),async({page})=>{
  const sample={t:now-5000,at:now-5000,source:'agent',scope:'vm',error:null,cpu:null,rx:null,ramUsed:2**30};
  const data={...registry,revision:7,rows:[registry.rows[0],{...registry.rows[1],
    pair:{node:'@machine',version:'0.16.0',scope:'vm'}}],
    standalone:{guest:{eligible:true,configured:true,latest:sample}}};
  await open(page,fleet,data,Promise.resolve(),first?[sample]:[{...sample,t:sample.t-30000},sample]);
  await expect(page.locator('.mt-quality')).toContainText(first?'Waiting for second sample':'Partial');
  await expect(page.locator('.mt-note')).toContainText(first?'30 seconds':'sensor access');
  await expect(page.locator('.mt-metrics')).not.toContainText('0 B/s');
  await expect(page.locator('.mt-chart')).toContainText(first?'Waiting for second sample':'No CPU samples');
});

test('search stays applied to unassigned instances across live updates and clears a filtered selection',async({page})=>{
  const data={...registry,instances:[],rows:registry.rows.map(row=>({...row,links:[]}))};
  await open(page,fleet,data);
  const picker=page.locator('.mo-picker');
  await picker.locator('[data-id=":free"]').click();
  const search=page.getByRole('searchbox');
  await search.fill('Guest');
  await expect(page.locator('.mo-group:visible h2')).toHaveText('Guest');
  await expect(picker.locator('[aria-pressed=true][hidden]')).toHaveCount(0);
  await page.evaluate('window.update('+JSON.stringify(fleet)+')');
  await expect(picker.locator('[data-id=":free"]')).toBeHidden();
  await expect(page.locator('.mo-group:visible h2')).toHaveText('Guest');
  await picker.locator('[data-id=guest]').click();
  await expect(page.getByRole('link',{name:'Manage'})).toHaveAttribute('href','#machines/manage?id=guest');
  await search.fill('zzz');
  await expect(page.locator('.mo-group:visible')).toHaveCount(0);
  await expect(page.locator('.mo-message')).toContainText('No matching');
  await expect(page.getByRole('link',{name:'Manage'})).toHaveAttribute('href','#machines/manage');
  await search.fill('');
  await expect(picker.locator('[data-id=":free"]')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
});

test('missing requested ID never opens another machine or reads its telemetry',async({page})=>{
  const data={...registry,rows:registry.rows.map(row=>({...row,pair:{node:'@machine',scope:'vm'}}))};
  const calls=await open(page,fleet,data,Promise.resolve(),[],'retired');
  await expect(page.locator('.mo-message')).toContainText('Requested machine unavailable');
  await expect(page.locator('.mo-group:visible')).toHaveCount(0);
  await expect(page.getByRole('link',{name:'Manage'})).toHaveAttribute('href','#machines/manage?id=retired');
  expect(calls).toEqual([['POST',{action:'list'}]]);
});
