// End-to-end: loads the unpacked extension into Chromium, records the fixture shop
// through the real popup, verifies sessions, and checks every label against EXPECTED.
// Usage: node test/e2e.mjs            (fixture)
//        node test/e2e.mjs real       (also records a few public sites, no assertions on labels)
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { start, USER, EXPECTED, EXPECTED_VALUABLE, DECISIONS, LEAKED_CARD } from './fixture-server.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)), '..');
const ext = path.join(root, 'ext');
const shots = path.join(root, 'docs');
fs.mkdirSync(shots, { recursive: true });

export async function launch() {
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-')), {
    channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  return { ctx, sw, id };
}

export async function record(ctx, id, domain) {
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 360, height: 300 });
  await pop.goto(`chrome-extension://${id}/popup.html`);
  if ((await pop.textContent('#toggle')) === 'Stop') { await pop.click('#toggle'); await pop.waitForSelector('#toggle:text("Start")'); }
  await pop.fill('#domain', domain);
  await pop.click('#toggle');
  await pop.waitForSelector('#toggle:text-is("Stop")'); // recording is really on
  return pop;
}

export async function verifyAndWait(map, sw) {
  await map.click('#verify');
  await map.waitForTimeout(500);
  for (let i = 0; i < 240; i++) {
    const { probing } = await sw.evaluate(() => chrome.storage.local.get('probing'));
    if (!probing) break;
    await map.waitForTimeout(500);
  }
  await map.waitForTimeout(800);
}

const state = (sw) => sw.evaluate(() => chrome.storage.local.get(['endpoints', 'edges']));

async function fixture() {
  const server = await start(5177);
  const { ctx, sw, id } = await launch();
  // settings page: whitelist + the (mock) decisions API, like an admin would set
  const opt = await ctx.newPage();
  await opt.goto(`chrome-extension://${id}/options.html`);
  await opt.waitForSelector('#save:not([disabled])');
  await opt.fill('#domains', 'localhost');
  await opt.fill('#decisionsUrl', 'http://localhost:5177/decide');
  await opt.fill('#decisionsHeaderName', 'X-Decisions-Key');
  await opt.fill('#decisionsHeaderValue', DECISIONS.key);
  await opt.click('#save'); await opt.waitForSelector('#saved:not([hidden])');
  await opt.setViewportSize({ width: 760, height: 1000 });
  await opt.screenshot({ path: path.join(shots, 'settings.png'), fullPage: true });
  await opt.close();
  const pop = await record(ctx, id, 'localhost');
  await pop.screenshot({ path: path.join(shots, 'popup.png') });

  const p = await ctx.newPage();
  const B = 'http://localhost:5177';
  await p.goto(B + '/');
  await p.click('text=Browse products');
  await p.click('text=Brass lamp');
  await p.click('text=Products');
  await p.click('text=Linen shirt');
  await p.click('nav >> text=Account');           // not logged in: redirected to /login
  await p.fill('#user', USER.name); await p.fill('#pass', USER.pass);
  await Promise.all([p.waitForURL('**/account'), p.click('#go')]);
  await p.waitForFunction(() => document.querySelector('#w')?.textContent);
  await p.click('#settings');                      // SPA route, no request
  await p.goto(B + '/account');
  await p.click('#order');
  await p.waitForTimeout(400);
  await p.click('text=Back to account');
  await p.waitForTimeout(400);
  // stay logged in so Verify can replay with the session, then log out at the end

  const map = await ctx.newPage();
  await map.goto(`chrome-extension://${id}/map.html`);
  await verifyAndWait(map, sw);

  const { endpoints, edges } = await state(sw);
  const { verdictOf } = await import('../ext/lib/model.js');
  const got = {};
  for (const ep of Object.values(endpoints)) got[`${ep.method} ${ep.path}`] = verdictOf(ep);
  let fails = 0;
  console.log('\nLabel check against the fixture:');
  for (const [k, want] of Object.entries(EXPECTED)) {
    const v = got[k];
    const okk = v?.verdict === want;
    if (!okk) fails++;
    console.log(`${okk ? 'PASS' : 'FAIL'}  ${k.padEnd(26)} want ${want.padEnd(9)} got ${v?.verdict ?? 'missing'}${okk ? '' : '  (' + (v?.why ?? '') + ')'}`);
  }
  const E = Object.values(edges).map((e) => `${e.kind}: ${e.from.split(' ')[1].replace('localhost:5177', '')} -> ${e.to.split(' ')[1].replace('localhost:5177', '')}`);
  const mustHave = [
    'navigation: / -> /products', 'navigation: /products -> /products/:id', 'call: /products/:id -> /api/products/:id',
    'redirect: /account -> /login', 'redirect: /login -> /account', 'navigation: /account -> /account/settings', 'call: /account -> /api/v2/wallet',
  ];
  console.log('\nLink check:');
  for (const e of mustHave) { const okk = E.includes(e); if (!okk) fails++; console.log(`${okk ? 'PASS' : 'FAIL'}  ${e}`); }
  console.log('\nValuable data check (via the decisions API):');
  for (const [k, want] of Object.entries(EXPECTED_VALUABLE)) {
    const ep = Object.values(endpoints).find((e) => `${e.method} ${e.path}` === k);
    const x = ep?.exposure;
    const okk = x && x.valuable === want && x.source === 'decisions-api';
    if (!okk) fails++;
    console.log(`${okk ? 'PASS' : 'FAIL'}  ${k.padEnd(26)} want ${String(want).padEnd(5)} got ${x ? `${x.valuable} (${x.source}: ${x.reason})` : 'not checked'}`);
  }
  const protectedChecked = Object.values(endpoints).filter((e) => e.exposure && verdictOf(e).verdict === 'enforced').length;
  console.log(`${DECISIONS.calls > 0 && DECISIONS.badAuth === 0 && !protectedChecked ? 'PASS' : 'FAIL'}  decisions API called ${DECISIONS.calls}x with the right key, protected endpoints sent: ${protectedChecked}`);
  if (!(DECISIONS.calls > 0 && DECISIONS.badAuth === 0 && !protectedChecked)) fails++;
  const stored = JSON.stringify(await sw.evaluate(() => chrome.storage.local.get(null)));
  const inStorage = stored.includes(LEAKED_CARD);
  console.log(`${inStorage ? 'FAIL' : 'PASS'}  leaked card number ${inStorage ? 'FOUND' : 'not found'} in extension storage (${(stored.length / 1024).toFixed(0)} KB checked)`);
  if (inStorage) fails++;
  console.log(`\n${Object.keys(endpoints).length} endpoints, ${E.length} links. ${fails} failure(s).`);
  if (process.env.DUMP) console.log(E.join('\n'));

  // screenshots for the README
  await map.reload(); await map.waitForTimeout(1200);
  await map.click('#relayout'); await map.waitForTimeout(400);
  await map.screenshot({ path: path.join(shots, 'map-overview.png') });
  await map.click(`.panel button[data-key="GET localhost:5177/api/orders/:id"] >> nth=0`);
  await map.waitForTimeout(500);
  await map.screenshot({ path: path.join(shots, 'map-open-endpoint.png') });
  await map.click('#back');
  await map.click(`.panel button[data-key="GET localhost:5177/account"]`).catch(() => {});
  await map.waitForTimeout(400);
  await map.screenshot({ path: path.join(shots, 'map-enforced.png') });
  await map.click('#tabTable'); await map.waitForTimeout(300);
  await map.screenshot({ path: path.join(shots, 'map-table.png') });
  await map.click('#tabGraph');
  await map.locator('[data-kind="static"]').check(); await map.waitForTimeout(500);
  await map.screenshot({ path: path.join(shots, 'map-with-static.png') });

  // export works and redacts
  await map.click('#exportBtn');
  const [dl] = await Promise.all([map.waitForEvent('download'), map.click('[data-x="json"]')]);
  const out = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
  const leaked = JSON.stringify(out).match(new RegExp(`sid=[0-9a-f]{8}|Bearer [0-9a-f]{8}|${LEAKED_CARD}`));
  console.log(`Export: ${out.endpoints.length} endpoints, density ${out.metrics.density.toFixed(3)}, secrets ${leaked ? 'LEAKED ' + leaked[0] : 'redacted'}`);
  if (leaked) fails++;
  fs.copyFileSync(await dl.path(), path.join(shots, 'sample-export.json'));

  // every request is in the HAR, with headers, and secrets are redacted
  const [dlh] = await Promise.all([map.waitForEvent('download'), map.click('[data-x="har"]')]);
  const har = JSON.parse(fs.readFileSync(await dlh.path(), 'utf8'));
  const hits = Object.values(endpoints).reduce((a, ep) => a + ep.count, 0) - Object.values(endpoints).filter((ep) => ep.spa && !ep.types.main_frame).reduce((a, ep) => a + ep.count, 0);
  const wallet = har.log.entries.find((e) => e.request.url.endsWith('/api/v2/wallet'));
  const authz = wallet?.request.headers.find((h) => /^authorization$/i.test(h.name));
  const harOk = har.log.entries.length >= hits && authz?.value === '<redacted>' && !JSON.stringify(har).match(new RegExp(`sid=[0-9a-f]{8}|Bearer [0-9a-f]{8}|${LEAKED_CARD}`));
  console.log(`${harOk ? 'PASS' : 'FAIL'}  HAR: ${har.log.entries.length} requests logged (endpoint hits ${hits}), wallet Authorization ${authz?.value ?? 'missing'}`);
  if (!harOk) fails++;

  await ctx.close(); server.close();
  return fails;
}

async function real(sites) {
  const { ctx, sw, id } = await launch();
  const results = [];
  for (const s of sites) {
    const pop = await record(ctx, id, s.domain);
    await pop.close();
    const p = await ctx.newPage();
    let err = '';
    try { await s.walk(p); } catch (e) { err = String(e).split('\n')[0]; }
    await p.waitForTimeout(1500);
    const map = await ctx.newPage();
    await map.goto(`chrome-extension://${id}/map.html`);
    await map.waitForTimeout(800);
    if (s.verify) await verifyAndWait(map, sw);
    await map.click('#relayout'); await map.waitForTimeout(500);
    await map.screenshot({ path: path.join(shots, `real-${s.domain.replace(/\./g, '_')}.png`) });
    const { endpoints, edges } = await state(sw);
    const { verdictOf, graphMetrics } = await import('../ext/lib/model.js');
    const eps = Object.values(endpoints);
    const tally = {};
    for (const ep of eps) if (ep.kind !== 'static') { const v = verdictOf(ep).verdict; tally[v] = (tally[v] || 0) + 1; }
    const kinds = {}; for (const ep of eps) kinds[ep.kind] = (kinds[ep.kind] || 0) + 1;
    const m = graphMetrics(eps.filter((e) => e.kind !== 'static').map((e) => e.key), Object.values(edges));
    results.push({ site: s.domain, endpoints: eps.length, kinds, links: Object.keys(edges).length, density: +m.density.toFixed(4), verdicts: tally, hub: m.hubs[0]?.key, walkError: err || undefined,
      detail: process.env.DUMP ? eps.filter((e) => e.kind !== 'static').map((e) => `${verdictOf(e).verdict.padEnd(8)} ${e.key}  [${Object.keys(e.statuses)}] ${verdictOf(e).why}`) : undefined });
    await map.close(); await p.close();
  }
  await ctx.close();
  console.log(JSON.stringify(results, null, 2));
}

const mode = process.argv[1].endsWith("e2e.mjs") ? process.argv[2] : "lib";
if (mode === 'real') {
  const clickFirst = async (p, sel) => { await p.locator(sel).first().click({ timeout: 8000 }); await p.waitForLoadState('domcontentloaded'); await p.waitForTimeout(800); };
  await real([
    { domain: 'news.ycombinator.com', verify: true, walk: async (p) => {
      await p.goto('https://news.ycombinator.com/'); await clickFirst(p, 'a:has-text("new")');
      await clickFirst(p, 'a:has-text("comments")'); await clickFirst(p, 'a:has-text("past")'); await clickFirst(p, 'a:has-text("login")');
      await p.goto('https://news.ycombinator.com/submit'); } },
    { domain: 'github.com', verify: true, walk: async (p) => {
      await p.goto('https://github.com/Kukyos'); await p.waitForTimeout(1500);
      await p.goto('https://github.com/Kukyos/AccessNull'); await p.waitForTimeout(1500);
      await clickFirst(p, 'a[href$="/issues"]'); await p.goto('https://github.com/settings/profile'); await p.waitForTimeout(1000); } },
    { domain: 'demo.owasp-juice.shop', verify: true, walk: async (p) => {
      await p.goto('https://demo.owasp-juice.shop/'); await p.waitForTimeout(4000);
      await p.keyboard.press('Escape'); await p.goto('https://demo.owasp-juice.shop/#/search?q=apple'); await p.waitForTimeout(2500);
      await p.goto('https://demo.owasp-juice.shop/#/about'); await p.waitForTimeout(2000);
      await p.goto('https://demo.owasp-juice.shop/#/basket'); await p.waitForTimeout(2000); } },
  ]);
} else if (mode !== "lib") {
  const fails = await fixture();
  process.exit(fails ? 1 : 0);
}
