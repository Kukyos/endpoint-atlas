// Renders ext/icon.png from an inline SVG.
import { chromium } from 'playwright';
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
<rect width="128" height="128" rx="26" fill="#18232e"/>
<g stroke="#a3aaa2" stroke-width="5" stroke-linecap="round"><line x1="36" y1="40" x2="88" y2="34"/><line x1="36" y1="40" x2="52" y2="92"/><line x1="88" y1="34" x2="52" y2="92"/><line x1="52" y1="92" x2="96" y2="90"/></g>
<circle cx="36" cy="40" r="12" fill="#2e6b57" stroke="#f8f9f6" stroke-width="4"/>
<rect x="76" y="22" width="24" height="24" rx="6" fill="#2e6b57" stroke="#f8f9f6" stroke-width="4"/>
<circle cx="52" cy="92" r="15" fill="#2e6b57" stroke="#f8f9f6" stroke-width="4"/>
<rect x="85" y="79" width="22" height="22" rx="6" fill="#b4322a" stroke="#f8f9f6" stroke-width="4"/>
</svg>`;
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 128, height: 128 } });
await p.setContent(`<body style="margin:0;background:transparent">${svg}</body>`);
await p.screenshot({ path: new URL('../ext/icon.png', import.meta.url).pathname.slice(1), omitBackground: true });
await b.close();
