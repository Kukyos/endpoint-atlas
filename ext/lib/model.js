// Pure logic shared by the service worker, the map page and the node tests.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{16,}$/i;
const TOKEN = /^(?=.*\d)(?=.*[a-z])[\w~.-]{20,}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^@/]+@[^@/]+\.[a-z]{2,}$/i;

// /api/orders/8812/items -> /api/orders/:id/items
export function templatePath(path) {
  return path.split('/').map((s) => {
    if (!s) return s;
    let d = s;
    try { d = decodeURIComponent(s); } catch {}
    if (/^\d+$/.test(d)) return ':id';
    if (UUID.test(d)) return ':uuid';
    if (DATE.test(d)) return ':date';
    if (EMAIL.test(d)) return ':email';
    if (HEX.test(d)) return ':hash';
    if (TOKEN.test(d)) return ':token';
    return s;
  }).join('/');
}

export function endpointKey(method, url) {
  const u = new URL(url);
  return `${method} ${u.host}${templatePath(u.pathname)}`;
}

// domains: one domain or a list; subdomains are included
export function inScope(url, domains) {
  const list = Array.isArray(domains) ? domains : [domains];
  let host;
  try { host = new URL(url).hostname; } catch { return false; }
  return list.some((d) => d && (host === d || host.endsWith('.' + d)));
}

// "a.com, https://b.com/x c.com" -> ['a.com', 'b.com', 'c.com']
export function parseDomains(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[\s,;]+/);
  return [...new Set(raw.map(normalizeDomain).filter(Boolean))];
}

// Settings an admin pushes through Chrome policy (chrome.storage.managed) win over local ones and lock them.
export const CONFIG_KEYS = { domains: 'allowedDomains', autoRecord: 'autoRecord', decisionsUrl: 'decisionsApiUrl', decisionsHeaderName: 'decisionsApiHeaderName', decisionsHeaderValue: 'decisionsApiHeaderValue' };
export const DEFAULT_CONFIG = { domains: [], autoRecord: false, decisionsUrl: '', decisionsHeaderName: '', decisionsHeaderValue: '' };
export function mergeConfig(managed = {}, local = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...local, locked: [] };
  for (const [k, mk] of Object.entries(CONFIG_KEYS)) {
    if (managed[mk] === undefined) continue;
    cfg[k] = managed[mk];
    cfg.locked.push(k);
  }
  cfg.domains = parseDomains(cfg.domains);
  return cfg;
}

// user may paste "https://app.example.com/x" or "example.com"
export function normalizeDomain(input) {
  const s = String(input || '').trim().toLowerCase();
  if (!s) return '';
  try { return new URL(s.includes('://') ? s : 'https://' + s).hostname.replace(/^www\./, ''); } catch { return ''; }
}

const STATIC_TYPES = new Set(['script', 'stylesheet', 'image', 'font', 'media', 'imageset', 'object']);
const STATIC_EXT = /\.(js|mjs|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|map|mp4|webm|mp3)$/i;

export function kindOf(type, path) {
  if (type === 'main_frame' || type === 'sub_frame' || type === 'spa_route') return 'page';
  if (STATIC_TYPES.has(type) || STATIC_EXT.test(path)) return 'static';
  return 'api';
}

// headers that carry a session or credential
// Deliberately broad: missing a credential header would turn into a false "Open" verdict.
export const CRED_HEADER = /^cookie$|token|auth|session|api-?key|jwt|csrf|secret|signature/i;
export const SECRET_HEADER = /^(set-)?cookie$|token|auth|session|api-?key|jwt|csrf|secret|signature/i;

export function carriesSession(headers = []) {
  return headers.some((h) => CRED_HEADER.test(h.name) && h.value !== '');
}

export function redactHeaders(headers = []) {
  return headers.map((h) => SECRET_HEADER.test(h.name) ? { name: h.name, value: '<redacted>' } : h);
}

const denied = (s) => s === 401 || s === 403 || s === 'redirect' || (s >= 300 && s < 400);
const ok = (s) => typeof s === 'number' && s >= 200 && s < 300;

// What the browser itself showed while you clicked around.
export function passiveVerdict(ep) {
  const a = ep.auth || {};
  if (a.okWithout > 0) return { verdict: 'open', how: 'observed', why: 'Answered 2xx to a request that carried no cookie or token.' };
  if (a.denied > 0) return { verdict: 'enforced', how: 'observed', why: `Returned ${Object.keys(ep.statuses).filter((s) => +s === 401 || +s === 403).join('/') || 'a denial'} during browsing.` };
  if (a.withSession > 0) return { verdict: 'unknown', how: 'observed', why: 'Every request carried a session, so it is not yet known whether it needs one. ' + (['GET', 'HEAD', undefined].includes(ep.method) ? 'Run Verify.' : `${ep.method} requests are not replayed because they could change data; log out and repeat the action to check.`) };
  return { verdict: 'unknown', how: 'observed', why: 'No successful response seen yet.' };
}

// Differential probe. a1, a2 = replay with session; b = replay with no cookies or tokens.
// Each is { status: number|'redirect'|'error', hash, len }.
export function probeVerdict(a1, a2, b, observedOk) {
  const sessionOk = ok(a1.status) || observedOk;
  if (b.status === 'error') return { verdict: 'unknown', how: 'verified', why: 'The request without a session failed at the network level.' };
  if (denied(b.status) && sessionOk) {
    return { verdict: 'enforced', how: 'verified', why: `Without a session it answered ${b.status === 'redirect' ? 'with a redirect (likely to login)' : b.status}; with one it answered ${ok(a1.status) ? a1.status : '2xx while browsing'}.` };
  }
  if (denied(b.status) && !sessionOk) return { verdict: 'enforced', how: 'verified', why: `Without a session it answered ${b.status === 'redirect' ? 'with a redirect (likely to login)' : b.status}. You were not logged in, so the logged-in answer was not seen.` };
  if (ok(b.status)) {
    if (!ok(a1.status)) return { verdict: 'open', how: 'verified', why: `Answered ${b.status} with no session at all.` };
    if (b.hash === a1.hash || b.hash === a2.hash) return { verdict: 'open', how: 'verified', why: 'Identical response with and without a session.' };
    if (a1.hash === a2.hash) return { verdict: 'varies', how: 'verified', why: 'Answers without a session, but returns different content than with one (stable across repeats).' };
    const diff = Math.abs(b.len - a1.len) / Math.max(1, a1.len);
    if (diff < 0.05) return { verdict: 'open', how: 'verified', why: `Dynamic content, but the no-session response is the same size (${b.len} vs ${a1.len} bytes).` };
    return { verdict: 'varies', how: 'verified', why: `Answers without a session but with ${b.len} bytes instead of ${a1.len}.` };
  }
  return { verdict: 'unknown', how: 'verified', why: `Unexpected status without a session: ${b.status}.` };
}

export function verdictOf(ep) {
  return ep.probe || passiveVerdict(ep);
}

// Per-request log -> HAR 1.2. Bodies are never stored, so content size is 0.
export function toHar(log, redact) {
  const h = (hs) => (redact ? redactHeaders(hs) : hs).map(({ name, value }) => ({ name, value: value ?? '' }));
  return { log: { version: '1.2', creator: { name: 'Endpoint Atlas', version: '0.1.0' }, entries: log.map((e) => {
    const u = new URL(e.url);
    return {
      startedDateTime: new Date(e.ts).toISOString(), time: 0,
      request: { method: e.method, url: e.url, httpVersion: '', headers: h(e.reqHeaders), queryString: [...u.searchParams].map(([name, value]) => ({ name, value })), cookies: [], headersSize: -1, bodySize: -1 },
      response: { status: e.status, statusText: '', httpVersion: '', headers: h(e.resHeaders), cookies: [], content: { size: 0, mimeType: (e.resHeaders.find((x) => /^content-type$/i.test(x.name)) || {}).value || '' }, redirectURL: e.redirectUrl || '', headersSize: -1, bodySize: -1 },
      cache: {}, timings: { send: 0, wait: 0, receive: 0 },
      _endpoint: e.key, _type: e.type, _tabId: e.tabId,
    };
  }) } };
}

// Directed density over the visible graph: E / (N * (N - 1)).
export function graphMetrics(nodeKeys, edges) {
  const keys = new Set(nodeKeys);
  const deg = Object.fromEntries(nodeKeys.map((k) => [k, { in: 0, out: 0 }]));
  let e = 0;
  for (const ed of edges) {
    if (!keys.has(ed.from) || !keys.has(ed.to) || ed.from === ed.to) continue;
    e++; deg[ed.from].out++; deg[ed.to].in++;
  }
  const n = keys.size;
  const density = n > 1 ? e / (n * (n - 1)) : 0;
  const hubs = Object.entries(deg).map(([k, d]) => ({ key: k, ...d, total: d.in + d.out }))
    .sort((x, y) => y.total - x.total).slice(0, 5).filter((h) => h.total > 0);
  return { nodes: n, edges: e, density, avgDegree: n ? (2 * e) / n : 0, deg, hubs };
}

// ---------- does an unprotected response carry valuable data? ----------
// Local detector, used when no decisions API is configured. Only counts are kept, never the matched values.

function luhn(num) {
  let sum = 0, alt = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let n = +num[i];
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

const DETECTORS = [
  ['card number', /\b(?:\d[ -]?){13,19}\b/g, (m) => { const d = m.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d) && !/^(\d)\1+$/.test(d); }],
  ['Aadhaar number', /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g, (m, text, i) => /aadha?ar|uid/i.test(text.slice(Math.max(0, i - 60), i))],
  ['PAN', /\b[A-Z]{3}[PCHABGJLFT][A-Z]\d{4}[A-Z]\b/g],
  ['bank account / IFSC', /\b[A-Z]{4}0[A-Z0-9]{6}\b/g],
  ['email address', /\b[\w.+-]+@[\w-]+\.[\w.-]{2,}\b/g],
  ['phone number', /(?:\+91[ -]?|\b0?)[6-9]\d{9}\b/g],
  ['token or key', /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}|\b(?:sk|pk|rk)_(?:live|test)_\w{10,}|\bAKIA[0-9A-Z]{16}\b/g],
  ['secret field', /"(?:password|passwd|otp|cvv|cvc|pin|secret|api_?key|access_?token|refresh_?token|card_?number|account_?number|dob|date_?of_?birth)"\s*:\s*"[^"]+"/gi],
];
const STRONG = new Set(['card number', 'Aadhaar number', 'PAN', 'token or key', 'secret field', 'bank account / IFSC']);

export function detectSensitive(text) {
  const found = {};
  for (const [name, re, check] of DETECTORS) {
    for (const m of String(text).matchAll(re)) if (!check || check(m[0], text, m.index)) found[name] = (found[name] || 0) + 1;
  }
  return found;
}

export function localDecision(text) {
  const f = detectSensitive(text);
  const cats = Object.keys(f);
  const valuable = cats.some((c) => STRONG.has(c)) || cats.length >= 2;
  return {
    valuable, categories: cats, source: 'local',
    reason: cats.length ? `Found ${cats.map((c) => `${f[c]} ${c}${f[c] > 1 ? 's' : ''}`).join(', ')}.` : 'No personal, financial or credential data found.',
  };
}
