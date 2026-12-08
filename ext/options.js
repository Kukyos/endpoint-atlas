import { parseDomains } from './lib/model.js';

const $ = (id) => document.getElementById(id);
const FIELDS = ['domains', 'autoRecord', 'decisionsUrl', 'decisionsHeaderName', 'decisionsHeaderValue'];

async function load() {
  await chrome.runtime.sendMessage({ type: 'reloadConfig' });
  const { effectiveConfig: c } = await chrome.storage.local.get('effectiveConfig');
  for (const f of FIELDS) {
    const el = $(f), locked = c.locked.includes(f);
    if (el.type === 'checkbox') el.checked = !!c[f]; else el.value = f === 'domains' ? c.domains.join('\n') : c[f] || '';
    el.disabled = locked;
    document.querySelector(`[data-lock="${f}"]`).hidden = !locked;
  }
  $('policyNote').hidden = !c.locked.length;
  $('save').disabled = false;
}

$('save').onclick = async () => {
  const { config = {}, effectiveConfig: c } = await chrome.storage.local.get(['config', 'effectiveConfig']);
  const next = { ...config };
  for (const f of FIELDS) {
    if (c.locked.includes(f)) continue;
    const el = $(f);
    next[f] = el.type === 'checkbox' ? el.checked : f === 'domains' ? parseDomains(el.value) : el.value.trim();
  }
  await chrome.storage.local.set({ config: next });
  await load();
  $('saved').hidden = false;
  setTimeout(() => ($('saved').hidden = true), 2000);
};

load();
