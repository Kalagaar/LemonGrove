import { test as base, expect } from '@playwright/test';
import type { AddressInfo } from 'node:net';
import { FakeLemonade } from '../fake-lemonade.ts';
import { parseConfig } from '../../src/config.ts';
import { Fleet } from '../../src/collector.ts';
import { Settings } from '../../src/settings.ts';
import { Access } from '../../src/access.ts';
import { Store } from '../../src/store.ts';
import { createApp } from '../../src/http.ts';

const test = base.extend<{ empty:boolean }>({
  empty:[false,{option:true}],
  page:async({page,empty},use,info)=>{
    const fake=new FakeLemonade();
    fake.testBackends();
    fake.onDisk.push({id:'search',recipe:'llamacpp',labels:['embeddings'],size:1,recipe_options:{llamacpp_backend:'cpu'}});
    const url=await fake.start();
    const config=parseConfig({servers:empty?[]:[{id:'alpha',name:'Alpha',url}]});
    const store=new Store(info.outputPath('fleet.db'));
    const fleet=new Fleet(config,store);
    const settings=new Settings(store,fleet,config,{});
    const access=new Access(store);
    await access.setup({code:access.setupCode,name:'demo',password:'testing-only'},'','');
    const app=createApp(fleet,[],settings,access);
    const errors:string[]=[];
    page.on('pageerror',e=>errors.push(e.message));
    try {
      await new Promise<void>(done=>app.listen(0,'127.0.0.1',done));
      fleet.start();
      await page.goto('http://127.0.0.1:'+(app.address() as AddressInfo).port);
      await page.getByLabel('Name',{exact:true}).fill('demo');
      await page.getByLabel('Password',{exact:true}).fill('testing-only');
      await page.getByRole('button',{name:'Log in'}).click();
      await expect(page.locator('#tonas')).toBeVisible();
      await use(page);
      expect(errors).toEqual([]);
      expect(fake.orders).toEqual([]);
    } finally {
      settings.notifications.stop();
      app.close();
      app.closeAllConnections();
      await fleet.drain();
      await fake.stop();
      store.close();
    }
  },
});

test('workload selectors share labels and clear a stale runtime',async({page})=>{
  await page.locator('#tobackends').click();
  const runtime=page.locator('[data-key]');
  await runtime.selectOption('llamacpp:rocm');
  await page.getByLabel('Backend function').selectOption('embedding');
  await expect(runtime).toHaveValue('');
  await expect(runtime.locator('option')).toHaveCount(2);
  await expect(runtime).toContainText('llamacpp:cpu');
  await page.getByLabel('Backend function').selectOption('chat');
  await expect(runtime).toContainText('llamacpp:rocm');
  await expect(runtime).not.toContainText('llamacpp:cuda');
  await page.locator('nav a[href="#models"]').first().click();
  await page.getByLabel('Model function').selectOption('embedding');
  await expect(page.locator('[data-rows]')).toContainText('search');
  await expect(page.locator('[data-rows]')).not.toContainText('chat');
});

test('node diagnostics label the scope and separate absent log sources',async({page})=>{
  await page.locator('a[href="#node-alpha"]').first().click();
  const report=page.locator('[data-insights]');
  await expect(report).toContainText('Lemonade process');
  await expect(report).toContainText('System logs');
  await expect(report).toContainText('Not collected');
  await report.getByRole('button',{name:'Activity timeline'}).click();
  const timeline=page.getByRole('dialog',{name:'Activity timeline'});
  await expect(timeline).toContainText('No matching machine link');
  await page.keyboard.press('Escape');
  await expect(timeline).toHaveCount(0);
});

test('a group can require common runtimes and diagnostics do not enable bulk actions',async({page})=>{
  await page.route('**/api/settings/backends',async route=>{
    const data=await (await route.fetch()).json();
    const first=data.nodes[0];
    data.nodes.push({...first,id:'beta',name:'Beta',items:first.items.filter((b:{backend:string})=>b.backend==='cpu')});
    await route.fulfill({json:data});
  });
  await page.locator('#tobackends').click();
  await page.getByLabel('Backend function').selectOption('chat');
  await page.getByText('More filters').click();
  await page.getByLabel('Common runtimes only').check();
  const runtime=page.locator('[data-key]');
  await expect(runtime.locator('option')).toHaveCount(2);
  await runtime.selectOption('llamacpp:cpu');
  await expect(page.locator('[data-bulk]')).toBeDisabled();
  await expect(page.locator('[data-row]:enabled')).toHaveCount(0);
});

test('viewer cannot open setup, NAS setup or administrative activity',async({page})=>{
  // End the administrator document before observing requests from the viewer.
  // Its first fleet snapshot can still be requesting the setup notice.
  const consoleUrl=page.url();
  await page.goto('about:blank');
  const calls:string[]=[];
  await page.route('**/api/session',route=>route.fulfill({json:{user:{name:'Reader',role:'viewer'}}}));
  page.on('request',req=>{if(req.url().includes('/api/settings/'))calls.push(req.url());});
  await page.goto(consoleUrl);
  await expect(page.locator('#me')).toHaveAttribute('aria-label','Reader: your account');
  for (const hash of ['setup','setup-monitor','nas-setup','machines','node-alpha']) {
    await page.goto(new URL('/#'+hash,page.url()).href);
    await expect(page.locator('.top nav [aria-current]')).toHaveText('Fleet');
    await expect(page.locator('#nas-setup,#setup,.quick-add,#machine-overview,[data-node-activity]')).toHaveCount(0);
  }
  expect(calls).toEqual([]);
});

test.describe('NAS first',()=>{
  test.use({empty:true});
  test('an administrator can pause and resume the manual share guide with no nodes',async({page})=>{
    await page.setViewportSize({width:390,height:844});
    await page.locator('#tonas').click();
    await page.locator('main a[href="#nas-setup"]').first().click();
    await page.getByRole('button',{name:/SMB or NFS/}).click();
    await page.getByRole('button',{name:'Save and exit'}).click();
    await expect(page).toHaveURL(/#setup$/);
    await page.goto(new URL('/#nas-setup',page.url()).href);
    await page.reload();
    await expect(page.locator('main')).toContainText('Mount on the server');
    await expect(page.locator('main')).toContainText('Add a server');
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);
    await page.getByRole('button',{name:'Finish guide'}).click();
    await expect(page).toHaveURL(/#setup$/);
  });

  test('an inventory-only NAS works before servers, even with no portal or telemetry',async({page})=>{
    const actions:string[]=[];
    await page.route('**/api/settings/nas/dashboard',route=>route.fulfill({json:{
      configured:['orchard'],device:{id:'orchard',enabled:false,metricsLive:false,status:null}
    }}));
    await page.route('**/api/settings/nas',route=>{
      const action=route.request().postDataJSON().action;
      actions.push(action);
      const at=Date.now();
      return route.fulfill({json:{snapshot:{at,sources:[{applianceId:'orchard',at,status:'Ready'}],
        shares:[{applianceId:'orchard',rootId:'hub',poolId:'pool',datasetId:'cache',protocols:['NFS'],
          count:17,skippedLinks:0,at,total:null,free:null}]}}});
    });
    await page.goto(new URL('/#nas-setup',page.url()).href);
    await page.getByRole('button',{name:/Existing Companion/}).click();
    await expect(page.locator('main')).toContainText('orchard');
    await expect(page.locator('main')).toContainText('Inventory only');
    expect(actions).toEqual([]);
    await page.getByRole('button',{name:'Check read-only inventory'}).click();
    await expect(page.locator('main')).toContainText('17 entries');
    expect(actions).toEqual(['refresh']);
    await page.getByRole('button',{name:'Finish guide'}).click();
    await expect(page).toHaveURL(/#setup$/);
  });

  test('a restored console asks for review without granting permissions',async({page})=>{
    let restored:number|null=100;
    await page.route('**/api/settings/setup-notice',route=>route.fulfill({json:{restored,duplicates:0}}));
    await page.route('**/api/settings/setup',route=>{
      const {action,servers}=route.request().postDataJSON();
      if (action==='acknowledge') {
        expect(servers).toEqual([{id:'alpha',name:'Alpha',url:'http://alpha.example.org'}]);
        restored=null;
      }
      if (action==='review'||action==='acknowledge') return route.fulfill({json:{restored,duplicates:[],servers:[
        {id:'alpha',name:'Alpha',url:'http://alpha.example.org'}]}});
      return route.continue();
    });
    await page.reload();
    await page.getByRole('link',{name:'Review restored settings'}).click();
    const done=page.getByRole('button',{name:'Complete review'});
    await expect(done).toBeDisabled();
    await page.locator('[data-restore] input').first().check();
    await page.locator('[data-restore] input').last().check();
    await done.click();
    await expect(done).toHaveCount(0);
    expect(restored).toBeNull();
  });

  test('a partial report and missing primary stay visible after a failed scan retry',async({page})=>{
    let attempts=0;
    await page.route('**/api/settings/nas/dashboard',route=>route.fulfill({json:{
      configured:['orchard'],device:{id:'orchard',enabled:true,metricsLive:false,status:{primary:'hub'}}
    }}));
    await page.route('**/api/settings/nas',route=>{
      if(++attempts===1)return route.fulfill({status:503,json:{error:'No current report'}});
      const at=Date.now();
      return route.fulfill({json:{snapshot:{at,sources:[{applianceId:'orchard',at,status:'Partial'}],shares:[]}}});
    });
    await page.goto(new URL('/#nas-setup',page.url()).href);
    await page.getByRole('button',{name:/Existing Companion/}).click();
    const verify=page.getByRole('button',{name:'Check read-only inventory'});
    await verify.click();
    await expect(page.locator('#nas-setup')).toContainText('No current report');
    await verify.click();
    await expect(page.locator('#nas-setup')).toContainText('Inventory incomplete');
    await expect(page.locator('#nas-setup')).toContainText('Primary cache absent');
  });
});

test('navigation separates monitoring from settings on desktop and mobile', async ({page})=>{
  for (const width of [1440,390,320]) {
    await page.setViewportSize({width,height:840});
    const nav=page.locator('.top nav');
    await expect(nav.locator('a:visible')).toHaveText(['Fleet','Machines','Backends','Models','Storage','History','Availability','Incidents','Settings']);
    await page.locator('#tomachines').click();
    await expect(page).toHaveURL(/#machines$/);
    await expect(page.locator('main h1')).toHaveText('Machines');
    await expect(page.locator('main')).toContainText('Alpha');
    await expect(nav.locator('[aria-current]')).toHaveText('Machines');
    await page.locator('#tosettings').click();
    await expect(page.locator('main h1')).toHaveText('Settings');
    await expect(nav.locator('[aria-current]')).toHaveText('Settings');
    await page.locator('#tonas').click();
    await expect(page.locator('main h1')).toHaveText('Storage');
    await expect(page.getByRole('button',{name:'Refresh',exact:true})).toBeEnabled();
    await expect(page.locator('#storage-overview')).not.toContainText('Block storage');
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);
  }
});

test('storage distinguishes observed, declared and disconnected volumes without scanning the NAS',async({page})=>{
  let stale=false,scans=0;
  await page.route('**/api/settings/nas',r=>{scans++;return r.abort()});
  await page.route('**/api/settings/nas/dashboard',r=>r.fulfill({json:{configured:['orchard'],device:{
    id:'orchard',revision:4,status:{name:'Orchard',pools:[{poolId:'tank',health:'online'}]}}}}));
  await page.route('**/api/settings/storage',r=>r.fulfill({json:{
    revision:4,servers:[{node:'alpha',name:'Alpha',endpoint:'new',status:'ready',pool:'tank',kind:'view',local:{free:0,total:2**30}},
      {node:'beta',name:'Beta',endpoint:'new',status:'ready',pool:'tank',kind:'direct',local:null}],
    rows:[{node:'alpha',pool:'tank',root:'hub',mode:'filtered',protocol:'NFS',endpoint:stale?'old':'new',path:'/mnt/data'},
      {node:'beta',pool:'tank',root:'hub',mode:'direct',protocol:'NFS',endpoint:stale?'old':'new',path:'/mnt/share'},
      {node:'alpha',pool:'disk',root:'copy',mode:'block',protocol:'iSCSI',endpoint:'new',path:'/mnt/lun'}],
    evidence:[{protocol:'NFS',state:'pool-reported'},{protocol:'NFS',state:'pool-reported'},{protocol:'iSCSI',state:'declared'}],
    pools:[{id:'tank',total:8*2**30,free:2**30}]}}));
  await page.locator('#tonas').click();
  const panel=page.locator('#storage-overview');
  await expect(panel.locator('.vol-links')).toContainText('Alpha');
  await expect(panel.locator('.vol-links')).toContainText('Beta');
  await expect(panel).toContainText('No separate local model cache');
  const local=panel.locator('section').filter({hasText:'Local storage'});
  await expect(local).toContainText('Alpha');
  await expect(local).not.toContainText('Beta');
  await expect(panel).toContainText('Pool reported · Mount unverified');
  await expect(panel).toContainText('LUN identity unverified');
  await expect(panel).toContainText('iSCSI');
  await expect(panel).toContainText('0 GiB free');
  await expect(panel).toContainText('1 GiB free');
  stale=true;
  await panel.getByRole('button',{name:'Refresh'}).click();
  await expect(panel).toContainText('Disconnected mappings');
  await expect(panel.locator('.vol-links')).toHaveCount(0);
  await expect(panel).not.toContainText('/mnt/data');
  expect(scans).toBe(0);
});

async function storageTopology(page:import('@playwright/test').Page) {
  const state={conflict:false,stale:false,mismatch:false,declared:false,detached:false,
    provider:'unique' as 'unique'|'duplicate'|'offline'|'behind'};
  const forbidden:string[]=[];
  const endpoint='a'.repeat(64), other='b'.repeat(64), pool='tank', root='hub';
  // Keep the block mapping first to catch indexing evidence after filtering shares.
  const mappings=()=>[
    {node:'alpha',pool:'archive',root:'lun01',mode:'block',protocol:'iSCSI',endpoint,path:'/mnt/archive'},
    {node:'alpha',pool,root,mode:'filtered',protocol:'NFS',endpoint:state.detached?'c'.repeat(64):endpoint,path:'/mnt/view'},
    {node:'beta',pool,root,mode:'direct',protocol:'NFS',endpoint:other,path:'/mnt/shared'}
  ];
  await page.route(/\/api\/settings\/(?:storage|nas)(?:[/?].*)?$/,route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    const body=req.postData()?req.postDataJSON():null;
    const at=Date.now(),revision=7,rows=mappings(),total=8*2**30,free=2**30;
    if(req.method()==='POST' && path==='/api/settings/storage' && JSON.stringify(body)==='{}'){
      const ready=!state.stale, known=!state.conflict && (ready||!state.declared);
      return route.fulfill({json:{revision,rows,servers:[
        {node:'alpha',name:'Alpha',endpoint,declared:pool,status:ready?'ready':'stale',pool,
          kind:state.mismatch?'direct':'view',at:ready?at:at-600000,
          shared:ready?{total,free}:null,local:ready&&!state.mismatch?{total:2**30,free:0}:null},
        {node:'beta',name:'Beta',endpoint:other,declared:pool,status:state.declared?'unbound':'ready',
          pool:state.declared?null:pool,kind:state.declared?null:'direct',at:state.declared?null:at,
          shared:state.declared?null:{total:state.conflict?total*2:total,free},local:null}],
        pools:[{id:'archive',conflict:false,total:null,free:null},
          {id:pool,conflict:state.conflict,total:known?total:null,free:known?free:null}],
        evidence:rows.map(({protocol,node})=>{
          const detached=node==='alpha' && protocol==='NFS' && state.detached;
          const reported=protocol==='NFS' && !detached && (node==='alpha'?ready:!state.declared);
          return {protocol,verified:false,at:reported?at:null,
            state:detached?'detached':!reported?'declared':state.conflict?'conflict':'pool-reported'};
        })}});
    }
    const configured=state.provider==='unique'?['orchard']:['orchard','grove'];
    const id=body?.id??'orchard';
    if(req.method()==='POST' && path==='/api/settings/nas/dashboard' && body?.action==='show' &&
      configured.includes(id) && Object.keys(body).every(k=>k==='action'||k==='id')){
      const second=id==='grove';
      return route.fulfill({json:{configured,device:{id,now:at,enabled:true,at,
        revision:second && state.provider==='behind'?revision-1:revision,
        mappings:rows.filter(r=>r.protocol==='NFS').map(({node,pool,root,mode,protocol})=>({node,pool,root,mode,protocol})),
        status:second && state.provider==='offline'?null:{protocol:1,applianceId:id,at,name:second?'Grove NAS':'Orchard NAS',
          hostname:null,version:null,uptime:null,cores:null,primary:root,metrics:null,
          pools:[{poolId:second && state.provider==='behind'?'backup':pool,health:'online',total,free}],datasets:[]}}}});
    }
    forbidden.push(path);
    return route.abort();
  });
  await page.locator('#tonas').click();
  const panel=page.locator('#storage-overview'), map=panel.locator('[data-topology]');
  const select=map.getByLabel('Inspect volume',{exact:true});
  await expect(map.getByRole('heading',{name:'Storage topology'})).toBeVisible();
  const refresh=async()=>{
    await panel.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(select).toBeVisible();
  };
  return {state,forbidden,refresh,map,select,source:map.locator('.resource-map'),
    links:map.locator('.volume-members a[data-linked]'),uncertain:map.locator('.volume-members a[data-unverified]'),
    paths:map.locator('.volume-links path')};
}

test('storage topology prioritizes the shared root and redraws only its members on resize and selection',async({page})=>{
  const {map,select,source,links,paths,forbidden}=await storageTopology(page);
  const selected=select.locator('option:checked');
  for(const label of ['tank','hub','NFS']) await expect(selected).toContainText(label);
  await expect(select).toHaveJSProperty('selectedIndex',0);
  await expect(source).toContainText('Orchard NAS');
  await expect(source.locator('svg:not(.volume-links)').first()).toBeVisible();
  await expect(links).toHaveCount(2);
  await expect(links.filter({hasText:'Shared + local'})).toHaveAttribute('href','#node-alpha');
  await expect(links.filter({hasText:'Direct share'})).toHaveAttribute('href','#node-beta');
  for(const width of [1280,390,1100]){
    await page.setViewportSize({width,height:820});
    await expect(links.filter({visible:true})).toHaveCount(2);
    await expect(paths).toHaveCount(2);
    await expect.poll(()=>paths.evaluateAll(items=>items.filter(p=>
      (p as unknown as {getTotalLength():number}).getTotalLength()>0).length)).toBe(2);
    await expect.poll(()=>map.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  }
  const options=await select.locator('option').allTextContents();
  const lun=options.findIndex(label=>label.includes('iSCSI'));
  expect(lun).toBeGreaterThan(0);
  await select.selectOption({index:lun});
  await expect(source).not.toContainText('Orchard NAS');
  await expect(links).toHaveCount(0);
  await expect(paths).toHaveCount(0);
  await select.selectOption({index:0});
  await expect(paths).toHaveCount(2);
  expect(forbidden).toEqual([]);
});

test('storage refresh clears stale paths and never assigns an ambiguous or outdated NAS',async({page})=>{
  const {state,refresh,source,links,uncertain,paths,forbidden}=await storageTopology(page);
  await expect(source).toContainText('Orchard NAS');
  await expect(paths).toHaveCount(2);
  for(const provider of ['duplicate','offline','behind'] as const){
    state.provider=provider;
    await refresh();
    await expect(source).not.toHaveText(/Orchard NAS|Grove NAS/);
  }
  state.provider='unique';
  state.conflict=true;
  await refresh();
  await expect(uncertain).toHaveCount(2);
  await expect(links).toHaveCount(0);
  await expect(paths).toHaveCount(0);
  state.conflict=false;
  state.stale=state.declared=true;
  await refresh();
  await expect(uncertain).toHaveCount(2);
  await expect(paths).toHaveCount(0);
  state.stale=state.declared=false;
  state.mismatch=true;
  await refresh();
  await expect(uncertain).toHaveAttribute('href','#node-alpha');
  await expect(links).toHaveAttribute('href','#node-beta');
  await expect(paths).toHaveCount(1);
  state.mismatch=false;
  state.detached=true;
  await refresh();
  await expect(uncertain).toHaveCount(0);
  await expect(links).toHaveAttribute('href','#node-beta');
  await expect(paths).toHaveCount(1);
  expect(forbidden).toEqual([]);
});

test('storage keeps distinct share roots and local cache selection without a companion',async({page})=>{
  const servers=['alpha','beta'].map(node=>({node,name:node,endpoint:node,status:'ready',pool:'tank',
    kind:node==='alpha'?'view':'direct',local:node==='alpha'?{total:2**30,free:0}:null}));
  const rows=servers.map(({node,endpoint,kind})=>({node,endpoint,pool:'tank',root:node+'-root',protocol:'SMB',
    mode:kind==='view'?'mixed':'direct',path:'/mnt/'+node}));
  let empty=false;
  await page.route('**/api/settings/nas/dashboard',r=>r.fulfill({json:{configured:[],device:null}}));
  await page.route('**/api/settings/storage',r=>r.fulfill({json:empty?{servers:[],rows:[],pools:[]}:
    {servers,rows,revision:1,pools:[{id:'tank',conflict:false}],evidence:rows.map(r=>({protocol:r.protocol,state:'pool-reported'}))}}));
  await page.locator('#tonas').click();
  const panel=page.locator('#storage-overview'), map=panel.locator('[data-topology]');
  const select=map.getByLabel('Inspect volume');
  await expect(select.locator('option')).toHaveCount(3);
  await expect(map.locator('.volume-members a')).toHaveAttribute('href','#node-alpha');
  await expect(map.locator('a[href^="#nas/"]')).toHaveCount(0);
  await select.selectOption({label:'SMB · tank / beta-root'});
  await expect(map.locator('.volume-members a')).toHaveAttribute('href','#node-beta');
  await select.selectOption({label:'Local cache · alpha'});
  const refresh=panel.getByRole('button',{name:'Refresh',exact:true});
  await refresh.click();
  await expect(select.locator('option:checked')).toHaveText('Local cache · alpha');
  await expect(map.locator('.volume-links path')).toHaveCount(1);
  await expect(map).toContainText('0 GiB free');
  empty=true;
  await refresh.click();
  await expect(panel).toContainText('No storage reported or mapped yet');
  await expect(map).toHaveCount(0);
});

test('machine-first onboarding can stop before trust and link an existing service later',async({page})=>{
  await page.locator('#tomachines').click();
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await button('Add machine').click();
  const form=page.getByRole('dialog');
  await form.getByText('New machine',{exact:true}).click();
  await form.getByLabel('Machine name').fill('Studio');
  await form.getByLabel('Machine ID').fill('studio');
  await form.getByLabel('Machine type').selectOption('vm');
  await button('Save draft').click();
  await expect(page.locator('.mo-groups')).not.toContainText('Studio');
  await button('Resume draft').click();
  await expect(form.getByLabel('Machine ID')).toHaveValue('studio');
  await button('Register machine').click();
  await expect(form).toContainText('No enrollment');
  await button('Finish later').click();
  const machine=page.locator('.mo-group').filter({hasText:'Studio'});
  await expect(machine).toContainText('No Lemonade instance linked');
  await expect(machine).toContainText('Not paired');
  await machine.getByRole('button',{name:'Link Lemonade'}).click();
  await form.getByLabel('Instance').selectOption({label:'Alpha · alpha'});
  await button('Link instance').click();
  await expect(machine.locator('.mo-instance')).toContainText('Alpha');
  await page.reload();
  await expect(page.locator('.mo-group').filter({hasText:'Studio'})).toContainText('Alpha');
});

test('standalone agent onboarding checks trust again after a failed confirmation',async({page})=>{
  let verified=0,confirmed=0;
  const row={id:'unit',name:'Unit',kind:'vm',os:'Linux',parent:'',links:[]};
  const data={revision:1,rows:[row],instances:[],standalone:{unit:{eligible:true,configured:true}}};
  await page.route('**/api/settings/machines',route=>{
    const body=route.request().postDataJSON();
    if(body.action==='list')return route.fulfill({json:data});
    expect(body.node).toBe('@machine');
    if(body.action==='verify'){
      verified++;
      return route.fulfill({json:{ticket:'ticket-'+verified,until:Date.now()+60000,proof:{
        agentId:'1d64f8db-c3f2-4c8f-a12e-8ee220314ea5',scope:'vm',protocol:2,
        version:'0.15.0',expires:Date.now()+86400000,fingerprint:'ab'.repeat(32),clientFingerprint:'cd'.repeat(32)
      }}});
    }
    expect(body.action).toBe('confirm');
    expect(body.ticket).toBe('ticket-'+verified);
    expect(body.inventoryOnly).toBe(true);
    confirmed++;
    return route.fulfill({status:409,json:{error:'Identity changed'}});
  });
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Connect agent'}).click();
  const d=page.getByRole('dialog');
  await d.getByRole('button',{name:'Verify agent'}).click();
  await expect(d).toContainText('ab'.repeat(32));
  await expect(d.getByRole('button',{name:'Confirm pairing'})).toBeDisabled();
  await d.getByRole('checkbox').check();
  await d.getByLabel('Independent agent SHA-256').fill('ab'.repeat(32));
  await d.getByLabel('Independent console SHA-256').fill('ee'.repeat(32));
  await expect(d.getByRole('button',{name:'Confirm pairing'})).toBeDisabled();
  await d.getByLabel('Independent console SHA-256').fill('cd'.repeat(32));
  await d.getByRole('button',{name:'Confirm pairing'}).click();
  await expect(d).toContainText('Identity changed');
  await d.getByRole('button',{name:'Verify agent'}).click();
  await expect(d.getByRole('checkbox')).not.toBeChecked();
  expect(verified).toBe(2);
  expect(confirmed).toBe(1);
});

test.describe('Empty fleet',()=>{
  test.use({empty:true});
  test('download a checked package without a server or storage, reopen and start monitoring',async({page})=>{
    await page.locator('#tomachines').click();
    const modal=page.getByRole('dialog');
    const add=page.getByRole('button',{name:'Add machine'});
    await add.click();
    await modal.getByText('New machine',{exact:true}).click();
    await modal.getByLabel('Machine name').fill('Studio');
    await modal.getByLabel('Machine ID').fill('studio');
    await modal.getByRole('button',{name:'Register machine'}).click();
    const service=modal.locator('details.svc');
    await service.locator('summary').click();
    await service.getByLabel('Target platform').selectOption('other');
    await expect(service).toContainText('Unsupported');
    for(const label of ['Ubuntu · x64','Debian · x64']){
      await service.getByLabel('Target platform').selectOption({label});
      await expect(service).toContainText('Installation blocked');
      await expect(service.locator('[data-plan]')).toBeHidden();
    }
    const archive=modal.locator('details.join-package:not(.svc)');
    await expect(archive).toHaveJSProperty('open',true);
    await archive.locator('summary').click();
    await expect(archive).toHaveJSProperty('open',false);
    await archive.locator('summary').click();
    const waiting=page.waitForEvent('download');
    await modal.getByRole('button',{name:'Download archive'}).click();
    expect((await waiting).suggestedFilename()).toMatch(/linux-x64\.tar$/);
    await expect(modal).toContainText('Digest checked');
    await modal.getByRole('button',{name:'Finish later'}).click();
    await page.reload();
    await expect(page.locator('.mo-group')).toContainText('Studio');
    await add.click();
    await modal.getByText('Existing Lemonade server',{exact:true}).click();
    await expect(page.locator('#setup [data-row]')).toHaveCount(1);
    await expect(page.getByRole('heading',{name:'Monitor only'})).toBeVisible();
  });
});

test('guided machine setup builds local templates and never submits device or credential data',async({page})=>{
  const requests:string[]=[];
  page.on('request',req=>{if(req.postData())requests.push(req.postData()!);});
  await page.setViewportSize({width:390,height:844});
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Add machine'}).click();
  const d=page.getByRole('dialog');
  const step=(name:string)=>d.getByRole('button',{name,exact:true});
  await d.getByText('New machine',{exact:true}).click();
  await d.getByLabel('Machine name').fill('Atlas');
  await d.getByLabel('Machine ID').fill('atlas');
  await d.getByLabel('Machine type').selectOption('lxc');
  await step('Register machine').click();
  await expect(d).toContainText('Prerequisites');
  await step('Review preflight').click();
  await expect(d).toContainText('preflight.json');
  await step('Back').click();
  await step('Configure agent').click();
  await expect(d.getByLabel('GPU device')).toHaveCount(0);
  await d.getByLabel('Network interface').fill('ens1234');
  await d.getByLabel('Agent UUID').fill('bad-value');
  await step('Preview files').click();
  await expect(d.getByRole('alert')).toContainText('UUID');
  const uuid='c8831551-b27a-4518-8fb2-6af663d59024';
  await d.getByLabel('Agent UUID').fill(uuid);
  const host=d.getByLabel('Agent hostname or IPv4');
  await expect(host).toHaveValue('');
  await step('Preview files').click();
  await expect(d.getByRole('alert')).toContainText('hostname');
  await host.fill('atlas.example');
  await step('Preview files').click();
  const pre=d.locator('pre');
  const agent=JSON.parse(await pre.first().innerText());
  expect(agent).toMatchObject({machine:'atlas',scope:'container',interface:'ens1234',agentId:uuid,protocol:2});
  expect(agent).not.toHaveProperty('device');
  expect(JSON.parse(await pre.nth(1).innerText())[0].agentId).toBe(uuid);
  await expect(d).toContainText('preflight');
  const upload=d.locator('[data-report]');
  const file=(report:unknown)=>({name:'preflight.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(report))});
  await upload.setInputFiles(file({machine:'private-field',key:'private-file'}));
  await expect(d.locator('[data-local]')).toContainText('Choose a preflight JSON');
  await expect(d).not.toContainText('private-file');
  const checks=['platform','runtime','config','tls','scope','cpu','ram','gpu','npu','disk','network'].map(id=>({
    id,state:id==='cpu'?'warn':'pass',observed:'Offline observation',expected:'Local reading',remediation:id==='cpu'?'Check quota':'',
  }));
  await upload.setInputFiles(file({checkedAt:Date.now(),checks}));
  await expect(d.locator('[data-local]')).toContainText('Check quota');
  expect(requests.join('')).not.toContain('Offline observation');
  expect(await d.evaluate(x=>x.scrollWidth<=x.clientWidth)).toBe(true);
  await step('Save and exit').click();
  await page.getByRole('button',{name:'Resume draft'}).click();
  await expect(d.getByLabel('Network interface')).toHaveValue('ens1234');
  await expect(d.getByLabel('Agent UUID')).toHaveValue('');
  expect(requests.join('')).not.toContain('ens1234');
  expect(requests.join('')).not.toContain(uuid);
});

test('explicit machine diagnostics distinguish missing telemetry from connection and trust',async({page})=>{
  const now=Date.now();
  const pair={node:'@machine',version:'0.16.0',scope:'vm'};
  const row={id:'unit',name:'Unit',kind:'vm',os:'Linux',parent:'',links:[],pair};
  const latest={t:now,at:now,source:'agent',scope:'vm',error:null,cpu:null,ramUsed:null};
  const data={revision:7,rows:[row],instances:[],standalone:{unit:{eligible:true,configured:true,latest}}};
  const checks:Array<Record<string,string>>=[{id:'connection',state:'pass',observed:'Reachable',expected:'HTTPS',remediation:''},
    {id:'cpu',state:'warn',observed:'No CPU',expected:'CPU ticks',remediation:'Check the guest quota.'}];
  const probes:unknown[]=[];
  await page.route('**/api/settings/machines',route=>{
    const body=route.request().postDataJSON();
    if(body.action==='list')return route.fulfill({json:data});
    if(body.action==='telemetry')return route.fulfill({json:{samples:[latest]}});
    probes.push(body);
    return route.fulfill({json:{checkedAt:now,checks}});
  });
  await page.locator('#tomachines').click();
  await expect(page.locator('.mt-quality')).toContainText('No metrics');
  await page.getByRole('button',{name:'Diagnostics'}).click();
  const d=page.getByRole('dialog');
  expect(probes).toHaveLength(0);
  await d.getByRole('button',{name:'Run diagnostics'}).click();
  await expect(d).toContainText('Check the guest quota.');
  expect(probes).toEqual([{action:'diagnose',revision:7,id:'unit'}]);
  checks[1]={id:'cpu',state:'skip',observed:'First reading',expected:'Two samples',remediation:'Retry shortly.',note:'waiting'};
  checks.push({id:'gpu',state:'skip',observed:'No reading',expected:'GPU',remediation:'',note:'optional'});
  await d.getByRole('button',{name:'Run diagnostics'}).click();
  await expect(d.locator('.join-result')).toContainText('Waiting for a second sample');
  await expect(d.getByText('Optional',{exact:true})).toBeVisible();
  checks[1]={id:'cpu',state:'pass',observed:'0%',expected:'Two samples',remediation:''};
  await d.getByRole('button',{name:'Run diagnostics'}).click();
  await expect(d.locator('.join-result')).toContainText('Checks passed');
  await expect(d.getByRole('button',{name:'Confirm pairing'})).toHaveCount(0);
});

test('suspended machine keeps diagnostics local and cannot be probed',async({page})=>{
  const pair={node:'@machine',version:'0.15.0',scope:'vm',suspended:true};
  const row={id:'saved',name:'Saved',kind:'vm',os:'Linux',parent:'',links:[],pair};
  const data={revision:8,rows:[row],instances:[],standalone:{saved:{eligible:false,configured:true}}};
  const other:string[]=[];
  await page.route('**/api/settings/machines',route=>{
    const {action}=route.request().postDataJSON();
    if(action==='list')return route.fulfill({json:data});
    if(action!=='telemetry')other.push(action);
    return route.fulfill({json:{samples:[]}});
  });
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Diagnostics'}).click();
  const d=page.getByRole('dialog');
  await expect(d).toContainText('Verify & resume');
  await expect(d.getByRole('link',{name:'Manage agent'})).toHaveAttribute('href','#machines/manage?id=saved');
  await expect(d.getByRole('button',{name:'Run diagnostics'})).toHaveCount(0);
  expect(other).toEqual([]);
});

test('assisted installation keeps local stages separate and builds both enrollment files',async({page})=>{
  const sent:string[]=[];
  page.on('request',req=>{if(req.postData())sent.push(req.postData()!);});
  await page.setViewportSize({width:390,height:844});
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Add machine'}).click();
  const d=page.getByRole('dialog'), step=(name:string)=>d.getByRole('button',{name,exact:true});
  await d.getByText('New machine',{exact:true}).click();
  await d.getByLabel('Machine name').fill('Satellite');
  await d.getByLabel('Machine ID').fill('satellite');
  await step('Register machine').click();
  await step('Configure agent').click();
  await step('Generate UUID').click();
  const host=d.getByLabel('Agent hostname or IPv4');
  const uuid=await d.getByLabel('Agent UUID').inputValue();
  expect(uuid).toMatch(/^[a-f0-9-]{36}$/);
  await host.fill('bad;name');
  await step('Preview files').click();
  await expect(d.getByRole('alert')).toContainText('hostname');
  await host.fill('guest.example');
  await d.getByLabel('Agent port').fill('65536');
  await step('Preview files').click();
  await expect(d.getByRole('alert')).toContainText('port');
  await d.getByLabel('Agent port').fill('9555');
  await step('Preview files').click();
  await expect(d).toContainText('agent guided guest.example');
  await expect(d).toContainText('console guided guest.example');
  const files=d.locator('pre');
  expect(JSON.parse(await files.first().innerText())).toMatchObject({bind:'guest.example',port:9555,protocol:2});
  expect(JSON.parse(await files.nth(1).innerText())[0]).toMatchObject({endpoint:'https://guest.example:9555'});
  await d.getByLabel('Certificate source').selectOption('enterprise');
  await expect(files).toHaveCount(0);
  await step('Preview files').click();
  await expect(d).toContainText('request.csr');
  await expect(d).toContainText('agent enterprise guest.example');
  for(const back of ['Return to prerequisites','Back']){
    await step(back).click();
    await expect(d).toContainText('Assisted installation');
    await step('Configure agent').click();
    await expect(d.getByLabel('Agent UUID')).toHaveValue(uuid);
    await expect(host).toHaveValue('guest.example');
    await expect(d.getByLabel('Agent port')).toHaveValue('9555');
    await expect(d.getByLabel('Certificate source')).toHaveValue('enterprise');
  }
  expect(await d.evaluate(x=>x.scrollWidth<=x.clientWidth)).toBe(true);
  await step('Save and exit').click();
  await page.getByRole('button',{name:'Resume draft'}).click();
  await expect(host).toHaveValue('guest.example');
  await expect(d.getByLabel('Agent UUID')).toHaveValue('');
  await expect(d.getByLabel('Certificate source')).toHaveValue('enterprise');
  expect(sent.join('')).not.toContain('guest.example');
});

test('certificate center separates approved pins from replacements and protects static inventory',async({page})=>{
  const day=86400000,now=Date.now();
  const pair={node:'@machine',version:'0.16.1',scope:'vm',agentId:'1d64f8db-c3f2-4c8f-a12e-8ee220314ea5',
    expires:now+5*day,clientExpires:now+70*day,fingerprint:'ab'.repeat(32),clientFingerprint:'cd'.repeat(32)};
  const row={id:'unit',name:'Unit',kind:'vm',os:'Linux',parent:'',links:[],pair};
  const data={revision:7,rows:[row,{...row,name:'Archive',id:'legacy',pair:{...pair,node:'alpha'}}],instances:[],
    standalone:{unit:{eligible:true,configured:true}},status:{unit:{configured:true,tls:{
      caExpires:now+365*day,clientExpires:now+80*day,clientFingerprint:'ee'.repeat(32)}}}};
  const calls:string[]=[];
  await page.route('**/api/settings/machines',route=>{
    const action=route.request().postDataJSON().action;
    calls.push(action);
    return route.fulfill({json:action==='telemetry'?{samples:[],intervalMs:30000}:data});
  });
  await page.setViewportSize({width:320,height:780});
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:/^Certificates/}).click();
  const d=page.getByRole('dialog');
  await expect(d).toContainText('Unit');
  await expect(d).not.toContainText('Archive');
  await expect(d).toContainText('Client review required');
  await expect(d).toContainText('5d left');
  await expect(d).toContainText('70d left');
  await d.getByText('Trust details').click();
  await expect(d).toContainText(pair.clientFingerprint);
  expect(await d.evaluate(x=>x.scrollWidth<=x.clientWidth)).toBe(true);
  await d.getByRole('button',{name:'Renew console'}).click();
  await d.getByText(/Stage a replacement/).click();
  await expect(d).toContainText('NEW_TRUST_DIR');
  expect(await d.evaluate(x=>x.scrollWidth<=x.clientWidth)).toBe(true);
  await d.getByRole('button',{name:'Cancel'}).click();
  expect(calls.every(a=>a==='list'||a==='telemetry')).toBe(true);
});

test('machine management keeps the chosen ID, supports the same wizard and refuses missing targets',async({page})=>{
  const rows=['first','second'].map(id=>({id,name:id.toUpperCase(),kind:'vm',os:'Linux',parent:'',links:[]}));
  await page.route('**/api/settings/machines',route=>{
    expect(route.request().postDataJSON().action).toBe('list');
    return route.fulfill({json:{revision:1,rows,instances:[],changes:[],status:{},standalone:{}}});
  });
  await page.goto(new URL('/#machines?id=second',page.url()).href);
  await expect(page.locator('.mo-group:visible h2')).toHaveText('SECOND');
  const manage=page.getByRole('link',{name:'Manage',exact:true});
  await expect(manage).toHaveAttribute('href','#machines/manage?id=second');
  await manage.click();
  await expect(page.locator('.mc-banner h2')).toHaveText('SECOND');
  await page.locator('.mc [data-select=first]').click();
  await expect(page).toHaveURL(/#machines\/manage\?id=first$/);
  await page.getByRole('button',{name:'Add machine',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByText('Existing agent',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Cancel'}).click();
  const view=page.locator('.mc-content').getByRole('link',{name:'View telemetry'});
  await expect(view).toHaveAttribute('href','#machines?id=first');
  await view.click();
  await expect(page.locator('.mo-group:visible h2')).toHaveText('FIRST');
  await page.setViewportSize({width:390,height:844});
  await page.getByLabel('Select machine').selectOption('second');
  await expect(page).toHaveURL(/#machines\?id=second$/);
  await expect(manage).toHaveAttribute('href','#machines/manage?id=second');
  await page.goto(new URL('/#machines/manage?id=missing',page.url()).href);
  await expect(page.locator('.mc-panel')).toContainText('Requested machine unavailable');
  await expect(page.locator('.mc [data-select][aria-pressed=true]')).toHaveCount(0);
  await expect(page.locator('.mc [data-mc=edit]')).toHaveCount(0);
});

const desktopId='4c56e48b-06e1-4cc7-904d-10cfce9a008b';
const winArchive={target:'win32-x64',version:'0.19.0',protocol:2,filename:'agent-win32-x64.tar',
  sha256:'13'.repeat(32),size:30,detached:{signer:'15'.repeat(32),signature:'dGVzdA=='}};
function desktopFixture(){
  return {revision:1,rows:[{id:'desk',name:'Desktop',kind:'vm',os:'Windows',links:[]}],instances:[],
    standalone:{desk:{configured:true,agentId:desktopId,eligible:true}},
    packages:[{...winArchive,target:'linux-x64',sha256:'16'.repeat(32),filename:'agent-linux.tar'}],
    windowsPackages:[winArchive]};
}

test('Windows wizard limits setup to a signed Windows build and fixed drive letters',async({page})=>{
  const data=desktopFixture();
  const calls:string[]=[];
  await page.route('**/api/settings/machines',route=>{
    const body=route.request().postDataJSON();
    calls.push(body.action);
    if(body.action==='package'){
      expect(body.target).toBe('win32-x64');
      expect(body.digest).toBe(winArchive.sha256);
      return route.fulfill({body:'different archive'});
    }
    return route.fulfill({json:data});
  });
  await page.setViewportSize({width:390,height:844});
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Connect agent'}).click({timeout:4000});
  const d=page.getByRole('dialog'),step=(name:string)=>d.getByRole('button',{name,exact:true});
  await expect(d).toContainText('Windows 11 x64');
  await expect(d).not.toContainText('Linux');
  await expect(d).not.toContainText('systemd');
  await step('Install a new agent').click();
  await step('Download archive').click();
  await expect(d.getByRole('alert')).toContainText('integrity');
  await step('Configure agent').click();
  await expect(d.getByLabel('Agent UUID')).toHaveValue(desktopId);
  await d.getByLabel('Agent hostname or IPv4').fill('desktop.example');
  await d.getByLabel('Local IPv4').fill('192.0.2.43');
  await d.getByLabel('Network adapter').fill('Ethernet 2');
  await d.getByLabel('Fixed drive letter').fill('Z:');
  await step('Preview files').click();
  await expect(d.getByRole('alert')).toContainText('drive letter');
  await d.getByLabel('Fixed drive letter').fill('D');
  await step('Preview files').click();
  await expect(d.locator('[data-preview]')).toContainText('preflight');
  const files=(await d.locator('pre').allTextContents()).map(s=>JSON.parse(s));
  expect(files[0]).toMatchObject({machine:'desk',agentId:desktopId,protocol:2,scope:'vm',bind:'192.0.2.43',volume:'D',interface:'Ethernet 2'});
  expect(files[1][0].endpoint).toBe('https://desktop.example:9443');
  await expect(d).not.toContainText('systemd');
  expect(await d.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await step('Return to prerequisites').click();
  await step('Configure agent').click();
  await expect(d.getByLabel('Fixed drive letter')).toHaveValue('D');
  expect(calls.every(s=>['list','package'].includes(s))).toBe(true);
});

test('Windows pairing refuses wrong targets and digests, expires and rechecks both pins',async({page})=>{
  const data=desktopFixture();
  let checks=0,confirmations=0;
  await page.clock.install();
  await page.route('**/api/settings/machines',async route=>{
    const body=route.request().postDataJSON();
    if(body.action==='list')return route.fulfill({json:data});
    if(body.action==='verify'){
      checks++;
      const until=await page.evaluate(()=>Date.now()+120000);
      return route.fulfill({json:{ticket:'pair-'+checks,until,proof:{
        target:checks===1?'linux-x64':'win32-x64',scope:'vm',agentId:desktopId,protocol:2,version:winArchive.version,
        fingerprint:'ab'.repeat(32),clientFingerprint:'cd'.repeat(32)
      }}});
    }
    expect(body.action).toBe('confirm');
    expect(body.ticket).toBe('pair-3');
    expect(body.packageDigest).toBe(winArchive.sha256);
    expect(body.inventoryOnly).toBe(true);
    confirmations++;
    return route.fulfill({status:409,json:{error:'Identity changed'}});
  });
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Connect agent'}).click({timeout:4000});
  const d=page.getByRole('dialog'),step=(name:string)=>d.getByRole('button',{name,exact:true});
  await step('Verify agent').click();
  await expect(d.getByRole('alert')).toContainText('Windows');
  for(const retry of [false,true]){
    await step('Verify agent').click();
    await expect(d.getByRole('checkbox')).not.toBeChecked();
    await d.getByLabel('Independent agent SHA-256').fill('ab'.repeat(32));
    await d.getByLabel('Independent console SHA-256').fill('cd'.repeat(32));
    await d.getByRole('checkbox').check();
    const confirm=step('Confirm pairing');
    await expect(confirm).toBeDisabled();
    await d.locator('[name=packageDigest]').fill(data.packages[0]!.sha256);
    await expect(confirm).toBeDisabled();
    await d.locator('[name=packageDigest]').fill(winArchive.sha256);
    await expect(confirm).toBeEnabled();
    if(!retry){
      await page.clock.fastForward(121000);
      await expect(d).toContainText('Verification expired');
    }else{
      await confirm.click();
      await expect(d).toContainText('Identity changed');
    }
  }
  expect(confirmations).toBe(1);
});

test('Windows without a matching signed package keeps registration and linking only',async({page})=>{
  const data=desktopFixture();
  data.windowsPackages=data.packages;
  await page.route('**/api/settings/machines',route=>route.fulfill({json:data}));
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Connect agent'}).click({timeout:4000});
  const d=page.getByRole('dialog');
  await expect(d).toContainText('No verified Windows package');
  await expect(d.locator('[data-step=download],[data-step=verify],[data-step=config]')).toHaveCount(0);
  await expect(d).not.toContainText('agent-linux.tar');
  await expect(d.getByRole('button',{name:'Link Lemonade'})).toBeVisible();
});

for (const os of ['Windows','Other']) test(os+' registration offers linking without Linux prerequisites',async({page})=>{
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Add machine'}).click();
  const d=page.getByRole('dialog');
  await d.getByText('New machine',{exact:true}).click();
  await d.getByLabel('Machine name').fill('Desktop');
  await d.getByLabel('Machine ID').fill('desktop');
  await d.getByLabel('Operating system').selectOption(os);
  await expect(d.locator('[data-platform]')).toBeVisible();
  await expect(d.locator('.join-progress')).toBeHidden();
  await d.getByRole('button',{name:'Register machine'}).click();
  await expect(d.getByRole('heading')).toContainText('Link Lemonade');
  await expect(d.getByRole('button',{name:'Configure agent'})).toHaveCount(0);
  await d.getByRole('button',{name:'Link instance'}).click();
  await expect(page.locator('.mo-group:visible .mo-instance')).toContainText('Alpha');
});

test('return from diagnostics preserves adoption path, certificate choice and local inputs',async({page})=>{
  const data={revision:1,rows:[{id:'unit',name:'Unit',kind:'vm',os:'Linux',parent:'',links:[]}],
    instances:[],standalone:{unit:{eligible:true,configured:true}}};
  await page.route('**/api/settings/machines',route=>{
    expect(route.request().postDataJSON()).toEqual({action:'list'});
    return route.fulfill({json:data});
  });
  await page.locator('#tomachines').click();
  await page.getByRole('button',{name:'Connect agent'}).click();
  const d=page.getByRole('dialog'),step=(name:string)=>d.getByRole('button',{name,exact:true});
  for(const install of [false,true]){
    if(install)await step('Install a new agent').click();
    await step('Configure agent').click();
    const host=install?'fresh.example':'adopt.example';
    await d.getByLabel('Agent hostname or IPv4').fill(host);
    await d.getByLabel('Certificate source').selectOption('enterprise');
    const uuid='c8831551-b27a-4518-8fb2-6af663d59024';
    await d.getByLabel('Agent UUID').fill(uuid);
    await step('Preview files').click();
    await step('Return to prerequisites').click();
    await step('Diagnostics').click();
    await step('Back').click();
    await expect(d).toContainText(install?'Assisted installation':'Check the installed agent');
    await step('Configure agent').click();
    await expect(d.getByLabel('Agent hostname or IPv4')).toHaveValue(host);
    await expect(d.getByLabel('Agent UUID')).toHaveValue(uuid);
    await expect(d.getByLabel('Certificate source')).toHaveValue('enterprise');
    await step('Back').click();
  }
});
