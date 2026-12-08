import { verdictOf, graphMetrics, redactHeaders, toHar, CRED_HEADER, SECRET_HEADER } from './lib/model.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = { enforced: '#2e6b57', open: '#b4322a', varies: '#b7791f', unknown: '#8c929a' };
const VERDICT_NAME = { enforced: 'Needs a session', open: 'Open without a session', varies: 'Answers, but differently without a session', unknown: 'Not known yet' };
const FILTER_NAME = { enforced: 'Needs a session', open: 'Open', varies: 'Varies by session', unknown: 'Not known yet' };

const domainsLabel = () => (data.domains || []).join(', ');
const isMainHost = (host) => (data.domains || []).includes(host.split(':')[0]);
const exposed = (ep) => !!ep.exposure?.valuable && ['open', 'varies'].includes(verdictOf(ep).verdict);

const ui = { kinds: new Set(['page', 'api']), verdicts: new Set(['enforced', 'open', 'varies', 'unknown']), search: '', selected: null, view: 'graph', sort: { col: 'verdict', dir: 1 }, showSecrets: false };
let data = { domains: [], recording: false, endpoints: {}, edges: {}, probing: null };
let cy;

// ---------- data ----------

async function load() {
  data = { ...data, ...(await chrome.storage.local.get(['domains', 'effectiveConfig', 'recording', 'endpoints', 'edges', 'probing', 'logMeta'])) };
  data.endpoints ||= {}; data.edges ||= {};
}

function visibleEndpoints() {
  const q = ui.search.toLowerCase();
  return Object.values(data.endpoints).filter((ep) =>
    ui.kinds.has(ep.kind) && ui.verdicts.has(verdictOf(ep).verdict) && (!q || (ep.host + ep.path).toLowerCase().includes(q)));
}
const allEdges = () => Object.values(data.edges);

// ---------- graph ----------

function shortLabel(ep) {
  const p = ep.path.length > 34 ? '…' + ep.path.slice(-33) : ep.path;
  const host = isMainHost(ep.host) ? '' : ep.host.split('.')[0] + ' ';
  return (ep.method !== 'GET' ? ep.method + ' ' : '') + host + p;
}

function initGraph() {
  cy = cytoscape({
    container: $('graph'), wheelSensitivity: 0.25, minZoom: 0.1, maxZoom: 3,
    style: [
      { selector: 'node', style: {
        'background-color': (n) => COLORS[n.data('verdict')], width: 'data(size)', height: 'data(size)',
        label: 'data(label)', 'font-family': 'Plex Mono, monospace', 'font-size': 10, color: '#4b5662',
        'text-valign': 'bottom', 'text-margin-y': 5, 'min-zoomed-font-size': 7,
        'border-width': 2, 'border-color': '#f8f9f6',
      } },
      { selector: 'node[kind = "api"]', style: { shape: 'round-rectangle' } },
      { selector: 'node[kind = "static"]', style: { shape: 'ellipse', opacity: 0.7 } },
      { selector: 'node[verdict = "open"]', style: { color: '#b4322a', 'font-weight': 500 } },
      { selector: 'node[valuable = 1]', style: { 'outline-width': 4, 'outline-color': '#b4322a', 'outline-offset': 3, 'outline-opacity': 0.9, color: '#b4322a', 'font-weight': 600 } },
      { selector: 'edge', style: {
        width: 'data(w)', 'line-color': '#a3aaa2', 'target-arrow-color': '#a3aaa2', 'target-arrow-shape': 'triangle',
        'arrow-scale': 0.8, 'curve-style': 'bezier', opacity: 0.85,
      } },
      { selector: 'edge[kind = "navigation"]', style: { 'line-color': '#5d6873', 'target-arrow-color': '#5d6873' } },
      { selector: 'edge[kind = "redirect"]', style: { 'line-style': 'dashed', 'line-color': '#b7791f', 'target-arrow-color': '#b7791f' } },
      { selector: '.faded', style: { opacity: 0.12 } },
      { selector: 'node:selected', style: { 'border-color': '#18232e', 'border-width': 3 } },
    ],
  });
  cy.on('tap', 'node', (e) => select(e.target.id()));
  cy.on('tap', (e) => { if (e.target === cy) select(null); });
}

function syncGraph() {
  const eps = visibleEndpoints();
  const keys = eps.map((e) => e.key);
  const m = graphMetrics(keys, allEdges());
  const maxDeg = Math.max(1, ...Object.values(m.deg).map((d) => d.in + d.out));
  const want = new Set(keys);
  let added = 0;
  cy.batch(() => {
    cy.nodes().forEach((n) => { if (!want.has(n.id())) n.remove(); });
    for (const ep of eps) {
      const d = m.deg[ep.key];
      const nd = { id: ep.key, label: shortLabel(ep), verdict: verdictOf(ep).verdict, kind: ep.kind, valuable: exposed(ep) ? 1 : 0,
        size: ep.kind === 'static' ? 10 : 16 + 30 * Math.sqrt((d.in + d.out) / maxDeg) };
      const n = cy.getElementById(ep.key);
      if (n.length) n.data(nd); else { cy.add({ group: 'nodes', data: nd }); added++; }
    }
    const wantEdges = new Set();
    for (const ed of allEdges()) {
      if (!want.has(ed.from) || !want.has(ed.to) || ed.from === ed.to) continue;
      const id = ed.from + ' -> ' + ed.to;
      wantEdges.add(id);
      const w = 1 + Math.min(4, Math.log2(ed.count + 1));
      const e = cy.getElementById(id);
      if (e.length) e.data({ w, kind: ed.kind }); else { cy.add({ group: 'edges', data: { id, source: ed.from, target: ed.to, w, kind: ed.kind } }); added++; }
    }
    cy.edges().forEach((e) => { if (!wantEdges.has(e.id())) e.remove(); });
  });
  if (added) layout(false);
  highlight();
}

function layout(randomize = true) {
  if (!cy.nodes().length) return;
  cy.layout({ name: 'cose', animate: false, randomize, nodeRepulsion: () => 9000, idealEdgeLength: () => 70, padding: 30, nodeDimensionsIncludeLabels: true }).run();
}

function highlight() {
  cy.elements().removeClass('faded');
  cy.nodes().unselect();
  if (!ui.selected) return;
  const n = cy.getElementById(ui.selected);
  if (!n.length) return;
  n.select();
  cy.elements().not(n.closedNeighborhood()).addClass('faded');
}

// ---------- table ----------

const COLS = [
  ['verdict', 'Session', (ep) => verdictOf(ep).verdict],
  ['data', 'Data', (ep) => (exposed(ep) ? 0 : ep.exposure ? 1 : 2)],
  ['method', 'Method', (ep) => ep.method],
  ['path', 'Endpoint', (ep) => ep.host + ep.path],
  ['kind', 'Kind', (ep) => ep.kind],
  ['count', 'Hits', (ep) => ep.count],
  ['statuses', 'Statuses', (ep) => Object.keys(ep.statuses).join(' ')],
  ['in', 'In', (ep, m) => m.deg[ep.key]?.in ?? 0],
  ['out', 'Out', (ep, m) => m.deg[ep.key]?.out ?? 0],
];
const ORDER = { open: 0, varies: 1, unknown: 2, enforced: 3 };

function renderTable() {
  const eps = visibleEndpoints();
  const m = graphMetrics(eps.map((e) => e.key), allEdges());
  const col = COLS.find((c) => c[0] === ui.sort.col);
  const val = (ep) => (col[0] === 'verdict' ? ORDER[col[2](ep)] : col[2](ep, m));
  eps.sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * ui.sort.dir);
  $('table').innerHTML = `<table><thead><tr>${COLS.map(([k, label]) =>
    `<th data-col="${k}" aria-sort="${ui.sort.col === k ? (ui.sort.dir > 0 ? 'ascending' : 'descending') : 'none'}">${label}</th>`).join('')}</tr></thead><tbody>${
    eps.map((ep) => { const v = verdictOf(ep).verdict; return `<tr data-key="${esc(ep.key)}" class="${ep.key === ui.selected ? 'sel' : ''}">
      <td><span class="dot v-${v}"></span> ${FILTER_NAME[v]}</td><td>${exposed(ep) ? '<b class="leak">Valuable</b>' : ep.exposure ? 'Nothing valuable' : ''}</td><td class="mono">${esc(ep.method)}</td>
      <td class="mono path">${esc(where(ep))}</td><td>${ep.kind}</td><td>${ep.count}</td>
      <td class="mono">${esc(Object.keys(ep.statuses).join(' '))}</td><td>${m.deg[ep.key].in}</td><td>${m.deg[ep.key].out}</td></tr>`; }).join('')}</tbody></table>`;
}
$('table').addEventListener('click', (e) => {
  const th = e.target.closest('th');
  if (th) { ui.sort = { col: th.dataset.col, dir: ui.sort.col === th.dataset.col ? -ui.sort.dir : 1 }; renderTable(); return; }
  const tr = e.target.closest('tr[data-key]');
  if (tr) select(tr.dataset.key);
});

// ---------- side panel ----------

function counts() {
  const c = { enforced: 0, open: 0, varies: 0, unknown: 0 };
  for (const ep of Object.values(data.endpoints)) if (ui.kinds.has(ep.kind)) c[verdictOf(ep).verdict]++;
  return c;
}

// show the host only when it is not the domain being recorded
const where = (ep) => (isMainHost(ep.host) ? '' : ep.host) + ep.path;
const epButton = (ep, extra = '') => `<button data-key="${esc(ep.key)}"><span class="dot v-${verdictOf(ep).verdict}"></span><span class="mono">${ep.method !== 'GET' ? `<b>${esc(ep.method)}</b> ` : ''}${esc(where(ep))}</span>${extra}</button>`;

function renderOverview() {
  const eps = visibleEndpoints();
  const m = graphMetrics(eps.map((e) => e.key), allEdges());
  const c = counts();
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  const openEps = Object.values(data.endpoints).filter((ep) => ui.kinds.has(ep.kind) && verdictOf(ep).verdict === 'open')
    .sort((a, b) => (a.kind === 'api' ? -1 : 1) - (b.kind === 'api' ? -1 : 1));
  const openApi = openEps.filter((ep) => ep.kind === 'api').length;
  const leaks = Object.values(data.endpoints).filter((ep) => ui.kinds.has(ep.kind) && exposed(ep));
  const unverified = Object.values(data.endpoints).filter((ep) => ep.kind !== 'static' && !ep.probe && ['GET', 'HEAD'].includes(ep.method)).length;
  const p = data.probing;
  $('panel').innerHTML = `
    <p class="lede">${total} endpoint${total === 1 ? '' : 's'} on ${esc(domainsLabel() || 'no domain yet')}.${leaks.length ? ` <span class="open">${leaks.length} return${leaks.length === 1 ? 's' : ''} valuable data to anyone.</span>` : ''}${c.open ? ` <span class="open">${c.open} answer${c.open === 1 ? 's' : ''} without a session${openApi ? `, ${openApi} of them API calls` : ''}.</span>` : ''}</p>
    <p class="muted">${data.recording ? 'Recording. Keep using the site.' : 'Not recording.'} ${(data.logMeta?.total || 0).toLocaleString()} requests logged.${unverified ? ` ${unverified} not verified yet.` : ''}</p>
    ${data.logMeta?.full ? '<p>The request log is full (20,000 requests). The map keeps updating; export and clear to log more.</p>' : ''}
    ${p ? `<p>Verifying ${p.done} of ${p.total}…</p><div class="progress"><span style="width:${(100 * p.done) / Math.max(1, p.total)}%"></span></div>` : ''}
    ${leaks.length ? `<h2>Valuable data without a session</h2><ul class="list leaks">${leaks.map((ep) => `<li>${epButton(ep, `<span class="deg">${esc((ep.exposure.categories || []).slice(0, 2).join(', '))}</span>`)}</li>`).join('')}</ul>` : ''}
    <h2>Session</h2>
    <div class="filters">${Object.keys(c).map((v) => `<button data-verdict="${v}" aria-pressed="${ui.verdicts.has(v)}"><span class="dot v-${v}"></span><span>${FILTER_NAME[v]}</span><span class="n">${c[v]}</span></button>`).join('')}</div>
    <h2>Density</h2>
    <div class="density"><span class="big">${m.density.toFixed(3)}</span><span class="muted">${m.edges} links between ${m.nodes} endpoints</span></div>
    <p class="muted">${(m.density * 100).toFixed(1)}% of all possible links exist. On average an endpoint touches ${m.avgDegree.toFixed(1)} others.</p>
    ${m.hubs.length ? `<h2>Most connected</h2><ul class="list">${m.hubs.map((h) => `<li>${epButton(data.endpoints[h.key], `<span class="deg">${h.in} in, ${h.out} out</span>`)}</li>`).join('')}</ul>` : ''}
    ${openEps.length ? `<h2>Open without a session</h2><ul class="list">${openEps.map((ep) => `<li>${epButton(ep)}</li>`).join('')}</ul>` : ''}
  `;
}

function headerTable(headers) {
  const cred = (h) => CRED_HEADER.test(h.name) || SECRET_HEADER.test(h.name);
  const hs = (ui.showSecrets ? headers : redactHeaders(headers)).slice().sort((a, b) => cred(b) - cred(a));
  if (!hs.length) return '<p class="muted">None captured.</p>';
  return `<table class="hdrs">${hs.map((h) => `<tr class="${CRED_HEADER.test(h.name) || SECRET_HEADER.test(h.name) ? 'cred' : ''}"><td>${esc(h.name)}</td><td>${esc(h.value)}</td></tr>`).join('')}</table>`;
}

function renderDetail(ep) {
  const v = verdictOf(ep);
  const ins = allEdges().filter((e) => e.to === ep.key && data.endpoints[e.from]);
  const outs = allEdges().filter((e) => e.from === ep.key && data.endpoints[e.to]);
  const s = ep.probe?.samples;
  $('panel').innerHTML = `
    <button class="back" id="back">All endpoints</button>
    <p class="ep-title"><span class="method">${esc(ep.method)}</span>${esc(ep.path)}</p>
    <p class="muted mono">${esc(ep.host)}</p>
    <div class="verdict ${v.verdict}"><strong>${VERDICT_NAME[v.verdict]}</strong><p>${esc(v.why)}</p>
      <p class="muted">${v.how === 'verified' ? `Verified by replaying the request${s ? `: with session ${s.withSession}, without ${s.without}` : ''}.` : 'Based on what the browser saw.'}${ep.probeSkipped ? ' ' + esc(ep.probeSkipped) : ''}</p></div>
    ${ep.exposure ? `<div class="verdict ${ep.exposure.valuable ? 'open' : 'enforced'} data"><strong>${ep.exposure.valuable ? 'Returns valuable data to anyone' : 'Nothing valuable in what it returns'}</strong><p>${esc(ep.exposure.reason)}</p>
      <p class="muted">Checked by ${ep.exposure.source === 'decisions-api' ? 'your decisions API' : 'the built-in check'}${ep.exposure.categories?.length ? `: ${esc(ep.exposure.categories.join(', '))}` : ''}. The response itself was not kept.</p></div>` : ''}
    ${['GET', 'HEAD'].includes(ep.method) && ep.kind !== 'static' ? '<p><button class="btn" id="verifyOne">Verify this endpoint</button></p>' : ''}
    <h2>Seen</h2>
    <dl class="facts">
      <dt>Kind</dt><dd>${ep.kind === 'page' ? (ep.spa ? 'Page (app route)' : 'Page') : ep.kind === 'api' ? 'API call' : 'Static file'}</dd>
      <dt>Hits</dt><dd>${ep.count}</dd>
      <dt>Statuses</dt><dd class="mono">${esc(Object.entries(ep.statuses).map(([k, n]) => `${k} ×${n}`).join(', '))}</dd>
      <dt>Sent a session</dt><dd>${ep.auth.withSession} of ${ep.count} requests</dd>
      ${ep.queryKeys.length ? `<dt>Query</dt><dd class="mono">${esc(ep.queryKeys.join(', '))}</dd>` : ''}
    </dl>
    <h2>Examples</h2><ul class="list">${ep.examples.map((x) => `<li class="mono" style="padding:5px 0;word-break:break-all">${esc(x)}</li>`).join('')}</ul>
    <h2>Reached from (${ins.length})</h2>${ins.length ? `<ul class="list">${ins.map((e) => `<li>${epButton(data.endpoints[e.from], `<span class="deg">${e.kind}</span>`)}</li>`).join('')}</ul>` : '<p class="muted">Entry point, or reached from outside the domain.</p>'}
    <h2>Leads to (${outs.length})</h2>${outs.length ? `<ul class="list">${outs.map((e) => `<li>${epButton(data.endpoints[e.to], `<span class="deg">${e.kind}</span>`)}</li>`).join('')}</ul>` : '<p class="muted">Nothing recorded after this one.</p>'}
    <h2>Request headers</h2>
    <label class="toggle-secrets"><input type="checkbox" id="secrets" ${ui.showSecrets ? 'checked' : ''}> Show cookie and token values</label>
    ${headerTable(ep.lastRequest?.headers || [])}
    <h2>Response headers (${esc(ep.lastResponse?.status)})</h2>
    ${headerTable(ep.lastResponse?.headers || [])}
  `;
  $('back').onclick = () => select(null);
  $('secrets').onchange = (e) => { ui.showSecrets = e.target.checked; renderDetail(ep); };
  $('verifyOne')?.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'verify', keys: [ep.key] }));
}

$('panel').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-key]');
  if (b) return select(b.dataset.key);
  const f = e.target.closest('button[data-verdict]');
  if (f) { const v = f.dataset.verdict; ui.verdicts.has(v) ? ui.verdicts.delete(v) : ui.verdicts.add(v); render(); }
});

function select(key) {
  ui.selected = key && data.endpoints[key] ? key : null;
  if (ui.selected && cy.getElementById(key).length) cy.animate({ center: { eles: cy.getElementById(key) }, duration: 200 });
  renderPanel(); highlight(); if (ui.view === 'table') renderTable();
}
function renderPanel() { ui.selected && data.endpoints[ui.selected] ? renderDetail(data.endpoints[ui.selected]) : renderOverview(); }

// ---------- header controls ----------

function renderBar() {
  const locked = data.effectiveConfig?.locked || [];
  if (document.activeElement !== $('domain')) $('domain').value = domainsLabel();
  $('domain').disabled = locked.includes('domains');
  $('domain').title = locked.includes('domains') ? 'Set by your administrator' : '';
  $('rec').disabled = data.recording && locked.includes('autoRecord') && data.effectiveConfig.autoRecord;
  $('rec').textContent = data.recording ? 'Stop recording' : 'Start recording';
  $('rec').className = data.recording ? 'btn rec' : 'btn primary';
  $('verify').disabled = !!data.probing || !Object.keys(data.endpoints).length;
  $('verify').textContent = data.probing ? `Verifying ${data.probing.done}/${data.probing.total}` : 'Verify sessions';
  const empty = !Object.keys(data.endpoints).length;
  $('empty').hidden = !empty;
}

$('domainForm').onsubmit = async (e) => {
  e.preventDefault();
  const res = await chrome.runtime.sendMessage(data.recording ? { type: 'stop' } : { type: 'start', domains: $('domain').disabled ? undefined : $('domain').value });
  if (res.error) { $('domain').setCustomValidity(res.error); $('domain').reportValidity(); $('domain').setCustomValidity(''); }
};
$('verify').onclick = () => chrome.runtime.sendMessage({ type: 'verify' });
$('settings').onclick = () => chrome.runtime.openOptionsPage();
$('clear').onclick = () => { if (confirm(`Clear everything recorded for ${domainsLabel()}?`)) { ui.selected = null; chrome.runtime.sendMessage({ type: 'clear' }); } };
$('relayout').onclick = () => { layout(true); cy.fit(undefined, 30); };
$('search').oninput = (e) => { ui.search = e.target.value; render(); };
document.querySelectorAll('[data-kind]').forEach((cb) => cb.onchange = () => { cb.checked ? ui.kinds.add(cb.dataset.kind) : ui.kinds.delete(cb.dataset.kind); render(); });

for (const [id, view] of [['tabGraph', 'graph'], ['tabTable', 'table']]) {
  $(id).onclick = () => {
    ui.view = view;
    $('tabGraph').setAttribute('aria-selected', view === 'graph'); $('tabTable').setAttribute('aria-selected', view === 'table');
    $('graph').hidden = view !== 'graph'; $('table').hidden = view !== 'table';
    $('relayout').hidden = view !== 'graph';
    render();
    if (view === 'graph') { cy.resize(); cy.fit(undefined, 30); }
  };
}

$('exportBtn').onclick = () => { const m = $('exportMenu'); m.hidden = !m.hidden; $('exportBtn').setAttribute('aria-expanded', !m.hidden); };
document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) { $('exportMenu').hidden = true; $('exportBtn').setAttribute('aria-expanded', 'false'); } });
$('exportMenu').addEventListener('click', async (e) => {
  const x = e.target.closest('button')?.dataset.x;
  if (!x) return;
  const redact = $('redact').checked;
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const name = `endpoint-atlas_${(data.domains || [])[0] || 'map'}${data.domains?.length > 1 ? `+${data.domains.length - 1}` : ''}_${stamp}`;
  if (x === 'png') return download(cy.png({ full: true, scale: 2, bg: '#f8f9f6' }), name + '.png');
  if (x === 'har') {
    const n = data.logMeta?.chunks || 0;
    const st = await chrome.storage.local.get(Array.from({ length: n }, (_, i) => `log:${i}`));
    const log = Array.from({ length: n }, (_, i) => st[`log:${i}`] || []).flat();
    return download(URL.createObjectURL(new Blob([JSON.stringify(toHar(log, redact), null, 1)], { type: 'application/json' })), name + '.har');
  }
  const eps = Object.values(data.endpoints);
  const m = graphMetrics(eps.filter((e) => e.kind !== 'static').map((e) => e.key), allEdges());
  if (x === 'json') {
    const clean = (h) => (redact ? redactHeaders(h) : h);
    const out = {
      domains: data.domains, exportedAt: new Date().toISOString(),
      metrics: { endpoints: m.nodes, links: m.edges, density: m.density, avgDegree: m.avgDegree, mostConnected: m.hubs },
      endpoints: eps.map((ep) => ({ ...ep, session: verdictOf(ep), inDegree: m.deg[ep.key]?.in ?? 0, outDegree: m.deg[ep.key]?.out ?? 0,
        lastRequest: ep.lastRequest && { ...ep.lastRequest, headers: clean(ep.lastRequest.headers) },
        lastResponse: ep.lastResponse && { ...ep.lastResponse, headers: clean(ep.lastResponse.headers) } })),
      edges: allEdges(),
    };
    return download('data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(out, null, 2)), name + '.json');
  }
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const rows = [['session', 'how', 'valuable_data', 'data_categories', 'method', 'host', 'path', 'kind', 'hits', 'statuses', 'in', 'out', 'why', 'data_reason']]
    .concat(eps.map((ep) => { const v = verdictOf(ep); return [v.verdict, v.how, ep.exposure ? String(ep.exposure.valuable) : '', (ep.exposure?.categories || []).join('; '), ep.method, ep.host, ep.path, ep.kind, ep.count, Object.keys(ep.statuses).join(' '), m.deg[ep.key]?.in ?? 0, m.deg[ep.key]?.out ?? 0, v.why, ep.exposure?.reason || '']; }));
  download('data:text/csv;charset=utf-8,' + encodeURIComponent(rows.map((r) => r.map(q).join(',')).join('\n')), name + '.csv');
});
function download(href, filename) { const a = document.createElement('a'); a.href = href; a.download = filename; a.click(); }

// ---------- render loop ----------

function render() {
  renderBar();
  if (ui.view === 'graph') syncGraph(); else renderTable();
  renderPanel();
}

let t;
chrome.storage.onChanged.addListener((changes) => {
  if (Object.keys(changes).every((k) => k.startsWith('log:'))) return; // the raw log does not change the map
  clearTimeout(t);
  t = setTimeout(async () => { await load(); render(); }, 250);
});

initGraph();
await load();
render();
cy.fit(undefined, 30);
