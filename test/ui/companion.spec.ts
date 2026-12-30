import { test, expect, type Page } from '@playwright/test';
import { portalPage } from '../../src/companion-web.ts';

async function open(page:Page, limited=false) {
  const view = {
    csrf:'fixture',name:'Orchard',primary:'hub',roots:['hub'],configured:!limited,permissions:{ login:!limited,smb:!limited },
    status:{ applianceId:'nas-01',metrics:null,at:Date.now(),hostname:limited?null:'storage.example.org',
      version:limited?null:'TrueNAS 25.10',uptime:limited?null:90060,
      pools:limited?[]:[{ poolId:'pool-a',total:8*2**40,free:2*2**40,health:'online' }],
      datasets:[{ poolId:'pool-a',datasetId:'cache',available:2**40 }] },shares:[
      { group:'Models',folder:'Models/hub',rootId:'hub',datasetId:'cache',poolId:'pool-a',protocols:['NFS','SMB'],count:2,issue:'' },
      { group:'Models',folder:'Models/cache/nested',rootId:'extra',datasetId:'cache',poolId:'pool-a',protocols:['SMB'],count:1,issue:'' },
      { group:'Archive',folder:'Archive',rootId:'',protocols:['NFS'],count:0,issue:'Unmounted' },
      { group:'Vault',folder:'Vault',rootId:'vault',protocols:['NFS'],count:0,issue:'Locked' }
    ]
  };
  const writes:string[] = [];
  await page.route('**/*',async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path === '/') return route.fulfill({ contentType:'text/html',body:portalPage('demo'),headers:{
      'Content-Security-Policy':"default-src 'none'; script-src 'nonce-demo'; style-src 'nonce-demo'; connect-src 'self'; frame-ancestors 'none'"
    } });
    if (path === '/api/view') return route.fulfill({ json:view });
    if (req.method() !== 'POST' || req.headers()['x-csrf-token'] !== view.csrf) return route.abort();
    writes.push(path);
    if (path === '/api/preview') return route.fulfill({ json:{ ...req.postDataJSON(),token:'plan' } });
    if (path === '/api/apply' && req.postDataJSON().token === 'plan') {
      Object.assign(view,{ primary:'extra',roots:['extra','hub'],name:'Garden' });
      return route.fulfill({ json:{ ok:true } });
    }
    await route.abort();
  });
  await page.goto('https://portal.example.org/');
  await expect(page.getByRole('heading',{ name:'Orchard' })).toBeVisible();
  return writes;
}

test('desktop groups protocols, keeps host and dataset capacity separate and explains blocked choices',async ({page}) => {
  await page.emulateMedia({ colorScheme:'light' });
  const writes = await open(page);
  const hero = page.getByRole('region',{ name:'NAS identity' });
  await expect(hero).toContainText('Up 1d 1h 1m');
  await expect(hero).toContainText('75%');
  await expect(hero).toContainText('2 TiB free');
  await expect(page.locator('#detail')).toContainText('1 TiB');
  await expect(page.locator('#list button')).toHaveCount(3);
  const left = await page.locator('#list').boundingBox(), right = await page.locator('#detail').boundingBox();
  expect(right!.x).toBeGreaterThan(left!.x);
  await page.getByLabel('Model folder').selectOption({ label:'Models/cache/nested' });
  await expect(page.locator('#facts')).toContainText('extra');
  await page.getByRole('button',{ name:/Archive/ }).click();
  await expect(page.locator('#detail')).toContainText('separate read-only Host Path');
  await expect(page.getByRole('button',{ name:'Use for models' })).toBeDisabled();
  await page.getByRole('button',{ name:/Vault/ }).click();
  await expect(page.locator('#detail')).toContainText('dataset is locked');
  await expect(page.getByRole('button',{ name:'Use for models' })).toBeDisabled();
  await page.getByRole('button',{ name:'Dark mode' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await page.getByLabel('Search shares').fill('absent');
  await expect(page.locator('#detail')).toBeHidden();
  await expect(page.locator('#list')).toContainText('No matching shares');
  expect(writes).toEqual([]);
});

test('mobile filters nested hubs and reviews primary, additional cache and alias before confirming',async ({page}) => {
  await page.setViewportSize({ width:390,height:844 });
  const writes = await open(page);
  await page.getByLabel('Protocol').selectOption('SMB');
  await page.getByLabel('Search shares').fill('nested');
  await expect(page.locator('#list button')).toHaveCount(1);
  await page.getByRole('button',{ name:/Models.*SMB/ }).click();
  await expect(page.getByLabel('Model folder').locator('option:checked')).toHaveText('Models/cache/nested');
  await page.getByRole('button',{ name:'Use for models' }).click();
  await page.getByRole('button',{ name:'Make primary' }).click();
  await page.getByRole('button',{ name:'Model storage' }).click();
  await expect(page.getByRole('article')).toHaveCount(2);
  await page.getByRole('button',{ name:'Connection',exact:true }).click();
  await page.getByLabel('Display name').fill('Garden');
  await page.getByRole('button',{ name:'Preview changes' }).click();
  const review = page.getByRole('dialog');
  await expect(review).toContainText('Orchard → Garden');
  await expect(review).toContainText('hub → extra');
  await expect(review).toContainText('Add');
  expect(writes).toEqual(['/api/preview']);
  await page.getByRole('button',{ name:'Confirm selection' }).click();
  await expect(page.getByRole('heading',{ name:'Garden' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('storage registry');
  expect(writes).toEqual(['/api/preview','/api/apply']);
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);
});

test('inventory-only mobile leaves unknowns empty and cancels escaped alias changes',async ({page}) => {
  await page.setViewportSize({ width:320,height:680 });
  const writes = await open(page,true);
  await expect(page.locator('#health')).toHaveText('Inventory only');
  await expect(page.locator('#dial')).toBeHidden();
  await expect(page.locator('#free')).toHaveText('Unavailable');
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(320);
  await page.getByRole('button',{ name:'Connection',exact:true }).click();
  await page.getByLabel('Display name').fill('<b>Garden</b>');
  await page.getByRole('button',{ name:'Preview changes' }).click();
  await expect(page.getByRole('dialog')).toContainText('<b>Garden</b>');
  await expect(page.locator('#diff b')).toHaveCount(0);
  await page.getByRole('button',{ name:'Cancel' }).click();
  await page.getByRole('button',{ name:'Discard' }).click();
  await expect(page.getByLabel('Display name')).toHaveValue('Orchard');
  expect(writes).toEqual(['/api/preview']);
});
