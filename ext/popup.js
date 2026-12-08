const $ = (id) => document.getElementById(id);

async function render() {
  const st = await chrome.storage.local.get(['domains', 'recording', 'endpoints', 'edges', 'effectiveConfig']);
  const n = Object.keys(st.endpoints || {}).length, e = Object.keys(st.edges || {}).length;
  const locked = st.effectiveConfig?.locked || [];
  const list = (st.domains || []).join(', ');
  if (document.activeElement !== $('domain')) $('domain').value = list;
  $('domain').disabled = locked.includes('domains');
  $('managed').hidden = !locked.length;
  $('toggle').textContent = st.recording ? 'Stop' : 'Start';
  $('toggle').className = st.recording ? 'btn rec' : 'btn primary';
  $('toggle').disabled = st.recording && locked.includes('autoRecord') && st.effectiveConfig.autoRecord;
  $('status').innerHTML = '';
  const b = document.createElement('b'); b.textContent = list;
  if (st.recording) {
    $('status').append(Object.assign(document.createElement('span'), { className: 'live' }), 'Recording ', b, `. ${n} endpoints, ${e} links so far.`);
  } else if (n) {
    $('status').append(`Stopped. ${n} endpoints and ${e} links saved for `, b, '.');
  } else $('status').textContent = 'Not recording.';
}

$('toggle').onclick = async () => {
  const { recording } = await chrome.storage.local.get('recording');
  const res = await chrome.runtime.sendMessage(recording ? { type: 'stop' } : { type: 'start', domains: $('domain').disabled ? undefined : $('domain').value });
  $('err').hidden = !res.error; $('err').textContent = res.error || '';
  render();
};
$('domain').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('toggle').click(); });
$('open').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('map.html') });
$('settings').onclick = (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
chrome.storage.onChanged.addListener(render);
render();
