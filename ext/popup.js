const $ = (id) => document.getElementById(id);

async function render() {
  const st = await chrome.storage.local.get(['domain', 'recording', 'endpoints', 'edges']);
  const n = Object.keys(st.endpoints || {}).length, e = Object.keys(st.edges || {}).length;
  if (!$('domain').value) $('domain').value = st.domain || '';
  $('toggle').textContent = st.recording ? 'Stop' : 'Start';
  $('toggle').className = st.recording ? 'btn rec' : 'btn primary';
  $('status').innerHTML = st.recording
    ? `<span class="live"></span>Recording <b>${st.domain}</b>. ${n} endpoints, ${e} links so far.`
    : n ? `Stopped. ${n} endpoints and ${e} links saved for <b>${st.domain}</b>.` : 'Not recording.';
}

$('toggle').onclick = async () => {
  const { recording } = await chrome.storage.local.get('recording');
  const res = await chrome.runtime.sendMessage(recording ? { type: 'stop' } : { type: 'start', domain: $('domain').value });
  $('err').hidden = !res.error; $('err').textContent = res.error || '';
  render();
};
$('domain').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('toggle').click(); });
$('open').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('map.html') });
chrome.storage.onChanged.addListener(render);
render();
