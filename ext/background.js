import { endpointKey, inScope, kindOf, carriesSession, templatePath, probeVerdict, parseDomains, mergeConfig, localDecision, CRED_HEADER, SECRET_HEADER } from './lib/model.js';

// State lives in memory and is flushed to chrome.storage.local (the worker can be stopped at any time).
const S = { domains: [], recording: false, endpoints: {}, edges: {}, probing: null, config: mergeConfig() };
const tabs = {};      // tabId -> current page endpoint key (mirrored to storage.session)
const chains = {};    // requestId -> previous hop key (redirect chains)
const pending = {};   // requestId -> request headers

// Every single request is also kept, in chunks of 500 so each write stays small.
// ponytail: hard cap of 40 chunks (20,000 requests) per domain; logging stops there and the map says so.
const CHUNK = 500, MAX_CHUNKS = 40;
const L = { meta: { chunks: 0, total: 0, full: false }, cur: [] };

// Effective settings: admin policy (chrome.storage.managed) over the options page (local 'config').
// managed.get() can stall right after browser start until policy loads, so start from the last
// policy we saw (cached) and apply the real answer when it arrives.
let managedFetch;
async function loadConfig() {
  const { config, managedCache } = await chrome.storage.local.get(['config', 'managedCache']);
  managedFetch ||= chrome.storage.managed.get(null).then(async (m) => {
    await chrome.storage.local.set({ managedCache: m });
    if (JSON.stringify(m) !== JSON.stringify(managedCache || {})) await loadConfig();
    return m;
  }).catch(() => ({}));
  const managed = await Promise.race([managedFetch, new Promise((r) => setTimeout(() => r(managedCache || {}), 300))]);
  S.config = mergeConfig(managed, config || {});
  S.domains = S.config.domains;
  if (S.config.autoRecord && S.domains.length) S.recording = true;
  await chrome.storage.local.set({ effectiveConfig: S.config, domains: S.domains, recording: S.recording });
}

const ready = (async () => {
  const st = await chrome.storage.local.get(['recording', 'endpoints', 'edges', 'logMeta']);
  Object.assign(S, { recording: !!st.recording, endpoints: st.endpoints || {}, edges: st.edges || {} });
  await loadConfig();
  if (st.logMeta) { L.meta = st.logMeta; L.cur = (await chrome.storage.local.get(`log:${L.meta.chunks - 1}`))[`log:${L.meta.chunks - 1}`] || []; }
  Object.assign(tabs, (await chrome.storage.session.get('tabs')).tabs || {});
})();
ready.catch((e) => chrome.storage.local.set({ startupError: String(e?.stack || e) })); // visible in the map if startup breaks

function logRequest(entry) {
  if (L.meta.full) return;
  if (!L.meta.chunks || L.cur.length >= CHUNK) {
    if (L.meta.chunks) chrome.storage.local.set({ [`log:${L.meta.chunks - 1}`]: L.cur }); // seal the full chunk
    if (L.meta.chunks >= MAX_CHUNKS) { L.meta.full = true; return; }
    L.cur = []; L.meta.chunks++;
  }
  L.cur.push(entry); L.meta.total++;
}

async function clearAll() {
  const keys = Array.from({ length: L.meta.chunks }, (_, i) => `log:${i}`);
  S.endpoints = {}; S.edges = {}; L.meta = { chunks: 0, total: 0, full: false }; L.cur = [];
  await chrome.storage.local.remove(keys);
  await chrome.storage.local.set({ endpoints: {}, edges: {}, logMeta: L.meta });
}

let flushTimer;
function save() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    const set = { endpoints: S.endpoints, edges: S.edges, logMeta: L.meta };
    if (L.meta.chunks) set[`log:${L.meta.chunks - 1}`] = L.cur;
    chrome.storage.local.set(set);
    chrome.storage.session.set({ tabs });
  }, 300);
}

const ownOrigin = `chrome-extension://${chrome.runtime.id}`;
function wanted(d) {
  if (!S.recording || !inScope(d.url, S.domains)) return false;
  if (d.initiator === ownOrigin || (d.tabId < 0 && !d.initiator)) return false; // our own Verify probes
  return d.url.startsWith('http');
}

function addEdge(from, to, kind) {
  if (!from || !to || from === to) return;
  const k = `${from} -> ${to}`;
  const e = S.edges[k] ||= { from, to, kind, count: 0 };
  e.count++;
  if (kind === 'redirect') e.kind = 'redirect';
}

function touch(key, d, type) {
  const u = new URL(d.url);
  const path = templatePath(u.pathname);
  const ep = S.endpoints[key] ||= {
    key, method: d.method || 'GET', host: u.host, path, kind: kindOf(type, u.pathname),
    count: 0, statuses: {}, types: {}, examples: [], queryKeys: [],
    auth: { withSession: 0, okWithout: 0, denied: 0 }, firstSeen: Date.now(), probe: null,
  };
  if (type === 'main_frame' || type === 'sub_frame') ep.kind = 'page';
  ep.count++; ep.lastSeen = Date.now(); ep.lastUrl = d.url;
  ep.types[type] = (ep.types[type] || 0) + 1;
  const ex = u.pathname + u.search;
  if (!ep.examples.includes(ex) && ep.examples.length < 6) ep.examples.push(ex);
  for (const q of u.searchParams.keys()) if (!ep.queryKeys.includes(q)) ep.queryKeys.push(q);
  return ep;
}

function record(d, status, responseHeaders) {
  const key = endpointKey(d.method, d.url);
  logRequest({ ts: d.timeStamp || Date.now(), tabId: d.tabId, type: d.type, method: d.method, url: d.url, status,
    reqHeaders: pending[d.requestId] || [], resHeaders: responseHeaders || [], redirectUrl: d.redirectUrl, key });
  const ep = touch(key, d, d.type);
  const reqHeaders = pending[d.requestId] || [];
  ep.statuses[status] = (ep.statuses[status] || 0) + 1;
  ep.lastRequest = { url: d.url, headers: reqHeaders };
  ep.lastResponse = { status, headers: responseHeaders || [] };
  const withSession = carriesSession(reqHeaders);
  if (withSession) ep.auth.withSession++;
  if (status === 401 || status === 403) ep.auth.denied++;
  if (!withSession && status >= 200 && status < 300) ep.auth.okWithout++;

  // where did this request come from?
  const prevHop = chains[d.requestId];
  if (prevHop) addEdge(prevHop, key, 'redirect');
  else if (d.type === 'main_frame') addEdge(d.requestId in navFrom ? navFrom[d.requestId] : tabs[d.tabId], key, 'navigation');
  else addEdge(tabs[d.tabId], key, d.type === 'sub_frame' ? 'navigation' : 'call');
  save();
  return key;
}

const filter = { urls: ['<all_urls>'] };

chrome.webRequest.onSendHeaders.addListener(async (d) => {
  await ready;
  if (wanted(d)) pending[d.requestId] = d.requestHeaders || [];
}, filter, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onBeforeRedirect.addListener(async (d) => {
  await ready;
  if (!wanted(d)) return;
  chains[d.requestId] = record(d, d.statusCode, d.responseHeaders);
  if (!inScope(d.redirectUrl, S.domains)) delete chains[d.requestId];
}, filter, ['responseHeaders', 'extraHeaders']);

// Subresources of a new page can start before the page finishes loading,
// so the tab's "current page" switches as soon as the page response starts.
const navFrom = {};
chrome.webRequest.onResponseStarted.addListener(async (d) => {
  await ready;
  if (!wanted(d)) return;
  navFrom[d.requestId] = chains[d.requestId] ? null : tabs[d.tabId];
  tabs[d.tabId] = endpointKey(d.method, d.url);
}, { urls: ['<all_urls>'], types: ['main_frame'] });

chrome.webRequest.onCompleted.addListener(async (d) => {
  await ready;
  if (wanted(d)) record(d, d.statusCode, d.responseHeaders);
  delete chains[d.requestId]; delete pending[d.requestId]; delete navFrom[d.requestId];
}, filter, ['responseHeaders', 'extraHeaders']);

chrome.webRequest.onErrorOccurred.addListener(async (d) => {
  await ready;
  if (wanted(d) && d.error !== 'net::ERR_ABORTED') record(d, 0, []);
  delete chains[d.requestId]; delete pending[d.requestId];
}, filter);

// Single-page apps change route without a request: treat each route as a page.
// Hash routers (#/search) keep the route in the fragment, so it becomes part of the path.
async function spaRoute(d) {
  await ready;
  if (d.frameId !== 0 || !S.recording || !inScope(d.url, S.domains)) return;
  const u = new URL(d.url);
  if (u.hash.startsWith('#/')) { u.pathname = (u.pathname.replace(/\/$/, '') + '/' + u.hash.slice(1).split('?')[0]).replace(/\/+/g, '/'); u.hash = ''; }  d = { ...d, url: u.href };
  const key = endpointKey('GET', d.url);
  const ep = touch(key, { url: d.url, method: 'GET' }, 'spa_route');
  ep.kind = 'page'; ep.spa = true;
  addEdge(tabs[d.tabId], key, 'navigation');
  tabs[d.tabId] = key;
  save();
}
chrome.webNavigation.onHistoryStateUpdated.addListener(spaRoute);
chrome.webNavigation.onReferenceFragmentUpdated.addListener((d) => { if (new URL(d.url).hash.startsWith('#/')) spaRoute(d); });

chrome.tabs.onRemoved.addListener((id) => { delete tabs[id]; });

// ---- Verify: replay safe requests with and without the session ----

async function hit(url, withSession, headers) {
  try {
    const r = await fetch(url, {
      method: 'GET', redirect: 'manual', cache: 'no-store',
      credentials: withSession ? 'include' : 'omit', headers,
    });
    if (r.type === 'opaqueredirect') return { status: 'redirect', hash: '', len: 0 };
    const buf = await r.arrayBuffer();
    const h = await crypto.subtle.digest('SHA-256', buf);
    const out = { status: r.status, len: buf.byteLength, contentType: r.headers.get('content-type') || '', hash: [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('') };
    // The body only lives in memory long enough to be checked for valuable data; it is never stored.
    Object.defineProperty(out, 'body', { value: new TextDecoder().decode(buf.slice(0, BODY_LIMIT)), enumerable: false });
    return out;
  } catch (e) {
    return { status: 'error', hash: '', len: 0, error: String(e) };
  }
}

// Both replays send the same headers as the original request; the only difference is the session.
// Cookies ride on credentials: 'include'. Browser-controlled headers can't be set from fetch.
const BROWSER_OWNED = /^(cookie|host|content-length|connection|origin|referer|accept-encoding|user-agent|sec-|proxy-|keep-alive|te|upgrade|priority)/i;

async function verify(ep) {
  if (ep.spa && !ep.types.main_frame) {
    ep.probe = { verdict: 'unknown', how: 'observed', why: 'App route: the page changed in the browser without asking the server. Its protection is whatever its API calls enforce.' };
    return;
  }
  if (!['GET', 'HEAD'].includes(ep.method)) {
    ep.probe = null; ep.probeSkipped = `${ep.method} is not replayed, it could change data. Verdict comes from browsing.`;
    return;
  }
  const withS = {}, withoutS = {};
  for (const h of ep.lastRequest?.headers || []) {
    if (BROWSER_OWNED.test(h.name)) continue;
    withS[h.name] = h.value;
    if (!CRED_HEADER.test(h.name) && !SECRET_HEADER.test(h.name)) withoutS[h.name] = h.value;
  }
  const url = ep.lastUrl;
  const a1 = await hit(url, true, withS);
  const a2 = await hit(url, true, withS);
  const b = await hit(url, false, withoutS);
  const observedOk = Object.keys(ep.statuses).some((s) => s >= 200 && s < 300);
  ep.probe = { ...probeVerdict(a1, a2, b, observedOk), at: Date.now(), samples: { withSession: a1.status, withSessionAgain: a2.status, without: b.status, lenWith: a1.len, lenWithout: b.len } };
  // Not protected? Ask whether what it returns to anyone is worth protecting.
  ep.exposure = ['open', 'varies'].includes(ep.probe.verdict) && b.status >= 200 && b.status < 300 ? await decide(ep, b) : null;
}

// ---- Decide whether an unprotected response carries valuable data ----
// With a decisions API configured, it gets the (truncated) body and answers { valuable, reason, categories }.
// Without one, the local detector answers. Either way only the verdict is kept.
const BODY_LIMIT = 16384;

async function decide(ep, res) {
  const local = localDecision(res.body);
  const cfg = S.config;
  if (!cfg.decisionsUrl) return { ...local, at: Date.now() };
  try {
    const headers = { 'content-type': 'application/json' };
    if (cfg.decisionsHeaderName) headers[cfg.decisionsHeaderName] = cfg.decisionsHeaderValue;
    const r = await fetch(cfg.decisionsUrl, {
      method: 'POST', headers, credentials: 'omit',
      body: JSON.stringify({
        endpoint: `${ep.method} ${ep.host}${ep.path}`, url: ep.lastUrl, method: ep.method, status: res.status,
        contentType: res.contentType, body: res.body, truncated: res.len > BODY_LIMIT, localFindings: local.categories,
      }),
    });
    if (!r.ok) throw new Error(`answered ${r.status}`);
    const j = await r.json();
    if (typeof j.valuable !== 'boolean') throw new Error('reply had no "valuable" true/false');
    return { valuable: j.valuable, reason: String(j.reason || '').slice(0, 300), categories: (j.categories || []).map(String).slice(0, 10), source: 'decisions-api', at: Date.now() };
  } catch (e) {
    return { ...local, reason: `Decisions API failed (${e.message}); local check: ${local.reason}`, at: Date.now() };
  }
}

async function verifyAll(keys) {
  const list = (keys || Object.keys(S.endpoints)).map((k) => S.endpoints[k]).filter((ep) => ep && ep.kind !== 'static');
  S.probing = { done: 0, total: list.length };
  chrome.storage.local.set({ probing: S.probing });
  for (const ep of list) {
    await verify(ep);
    S.probing.done++;
    chrome.storage.local.set({ probing: S.probing, endpoints: S.endpoints });
    await new Promise((r) => setTimeout(r, 120)); // be polite to the server
  }
  S.probing = null;
  chrome.storage.local.set({ probing: null, endpoints: S.endpoints });
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    await ready;
    if (msg.type === 'start') {
      // Domains typed in the popup are saved as settings, unless an admin has locked the list.
      if (msg.domains !== undefined && !S.config.locked.includes('domains')) {
        const domains = parseDomains(msg.domains);
        if (!domains.length) return reply({ error: 'Enter a domain like app.example.com' });
        const { config } = await chrome.storage.local.get('config');
        await chrome.storage.local.set({ config: { ...(config || {}), domains } });
        await loadConfig();
      }
      if (!S.domains.length) return reply({ error: 'Enter a domain like app.example.com' });
      S.recording = true;
      // seed the current page of every open tab on those domains so the first click has a source
      for (const t of await chrome.tabs.query({})) if (t.url && inScope(t.url, S.domains)) tabs[t.id] = endpointKey('GET', t.url);
      await chrome.storage.local.set({ recording: true });
    } else if (msg.type === 'stop') {
      if (S.config.locked.includes('autoRecord') && S.config.autoRecord) return reply({ error: 'Recording is kept on by your administrator.' });
      S.recording = false;
      await chrome.storage.local.set({ recording: false });
    } else if (msg.type === 'reloadConfig') {
      await loadConfig();
    } else if (msg.type === 'clear') {
      await clearAll();
    } else if (msg.type === 'verify') {
      if (!S.probing) verifyAll(msg.keys);
    }
    reply({ ok: true, domains: S.domains, recording: S.recording });
  })();
  return true;
});

// An admin changing the policy takes effect without a restart.
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'managed') { managedFetch = null; ready.then(loadConfig); } });
