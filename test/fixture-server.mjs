// A tiny shop with a login, used to check that Endpoint Atlas labels each endpoint correctly.
// Test-only credentials (not real): asha / atlas-test-pass
import http from 'node:http';
import crypto from 'node:crypto';

export const USER = { name: 'asha', pass: 'atlas-test-pass' };
const sessions = new Map(); // sid -> user
const tokens = new Map();   // bearer -> user

// What each endpoint SHOULD be labelled. The e2e test compares against this.
// Mock decisions API: the extension POSTs the response and gets a yes/no back.
export const DECISIONS = { key: 'decide-test-key', calls: 0, badAuth: 0 };

// Which unprotected endpoints SHOULD be marked as returning valuable data.
export const EXPECTED_VALUABLE = { 'GET /api/orders/:id': true, 'GET /api/products': false, 'GET /api/products/:id': false, 'GET /api/greeting': false };

export const EXPECTED = {
  'GET /': 'open',
  'GET /products': 'open',
  'GET /products/:id': 'open',
  'GET /api/products': 'open',
  'GET /api/products/:id': 'open',
  'GET /api/me': 'enforced',
  'GET /api/orders': 'enforced',
  'GET /api/orders/:id': 'open',      // planted bug: order details leak without a session
  'GET /api/token': 'enforced',
  'GET /api/v2/wallet': 'enforced',   // bearer token only, no cookie check
  'GET /account': 'enforced',         // redirects to /login
  'GET /api/greeting': 'varies',      // answers everyone, personalised when logged in
};

const page = (title, body, script = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<link rel="stylesheet" href="/static/site.css"></head><body><nav><a href="/">Home</a> <a href="/products">Products</a> <a href="/account">Account</a> <a href="/login">Login</a></nav>
<h1>${title}</h1>${body}<script src="/static/app.js"></script><script>${script}</script></body></html>`;

function userOf(req) {
  const sid = /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  return sessions.get(sid);
}
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const html = (res, s) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(s); };
const redirect = (res, to, extra = {}) => { res.writeHead(302, { location: to, ...extra }); res.end(); };

const PRODUCTS = { 101: 'Brass lamp', 202: 'Linen shirt' };
// Test card number (Stripe's public test PAN) and a fake email: what a real leak would look like.
export const LEAKED_CARD = '4242424242424242';
const ORDERS = { 7001: { id: 7001, user: 'asha', item: 'Brass lamp', card_number: LEAKED_CARD, email: 'asha@example.com', address: '12 Lake Road' } };

export function start(port = 5177) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname, user = userOf(req);
    let m;
    if (p === '/decide' && req.method === 'POST') {
      let body = ''; req.on('data', (c) => (body += c));
      return req.on('end', () => {
        if (req.headers['x-decisions-key'] !== DECISIONS.key) { DECISIONS.badAuth++; return json(res, 401, { error: 'bad key' }); }
        DECISIONS.calls++;
        const r = JSON.parse(body);
        const card = /\b\d{16}\b/.test(r.body);
        json(res, 200, card ? { valuable: true, reason: 'Contains a full card number and the customer email.', categories: ['card number', 'email address'] }
                              : { valuable: false, reason: 'Public catalogue or greeting text.', categories: [] });
      });
    }
    if (p === '/static/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('window.app=1'); }
    if (p === '/static/site.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end('body{font-family:sans-serif}'); }
    if (p === '/') return html(res, page('Home', '<p id="g"></p><a href="/products">Browse products</a>', "fetch('/api/products');fetch('/api/greeting').then(r=>r.json()).then(j=>g.textContent=j.text)"));
    if (p === '/products') return html(res, page('Products', Object.entries(PRODUCTS).map(([id, n]) => `<a href="/products/${id}">${n}</a>`).join(' '), "fetch('/api/products')"));
    if ((m = /^\/products\/(\d+)$/.exec(p))) return html(res, page(PRODUCTS[m[1]] || 'Missing', '<a href="/products">Back</a>', `fetch('/api/products/${m[1]}');fetch('/api/reviews?product=${m[1]}&page=1')`));
    if (p === '/login' && req.method === 'GET') return html(res, page('Login', '<form method="post" action="/login"><input name="user" id="user"><input name="pass" id="pass" type="password"><button id="go">Log in</button></form>'));
    if (p === '/login' && req.method === 'POST') {
      let body = ''; req.on('data', (c) => (body += c));
      return req.on('end', () => {
        const f = new URLSearchParams(body);
        if (f.get('user') !== USER.name || f.get('pass') !== USER.pass) return redirect(res, '/login?error=1');
        const sid = crypto.randomBytes(16).toString('hex');
        sessions.set(sid, USER.name);
        redirect(res, '/account', { 'set-cookie': `sid=${sid}; HttpOnly; SameSite=Lax; Path=/` });
      });
    }
    if (p === '/logout') return redirect(res, '/', { 'set-cookie': 'sid=; Max-Age=0; Path=/' });
    if (p === '/account') {
      if (!user) return redirect(res, '/login?next=/account');
      return html(res, page('Account', '<button id="settings">Settings</button> <a id="order" href="/orders/7001">Order 7001</a> <a id="logout" href="/logout">Log out</a><p id="w"></p>',
        `fetch('/api/me');fetch('/api/orders');
         fetch('/api/token').then(r=>r.json()).then(t=>fetch('/api/v2/wallet',{headers:{Authorization:'Bearer '+t.token}})).then(r=>r.json()).then(j=>w.textContent=j.balance);
         settings.onclick=()=>{history.pushState({},'','/account/settings');document.querySelector('h1').textContent='Settings'};`));
    }
    if ((m = /^\/orders\/(\d+)$/.exec(p))) {
      if (!user) return redirect(res, '/login');
      return html(res, page('Order ' + m[1], '<a href="/account">Back to account</a>', `fetch('/api/orders/${m[1]}')`));
    }
    if (p === '/api/products') return json(res, 200, PRODUCTS);
    if ((m = /^\/api\/products\/(\d+)$/.exec(p))) return json(res, 200, { id: m[1], name: PRODUCTS[m[1]] });
    if (p === '/api/reviews') return json(res, 200, []);
    if (p === '/api/greeting') return json(res, 200, { text: user ? `Welcome back, ${user}` : 'Hello, guest' });
    if (p === '/api/me') return user ? json(res, 200, { user }) : json(res, 401, { error: 'login required' });
    if (p === '/api/orders') return user ? json(res, 200, Object.values(ORDERS).filter((o) => o.user === user)) : json(res, 401, { error: 'login required' });
    if ((m = /^\/api\/orders\/(\d+)$/.exec(p))) return json(res, 200, ORDERS[m[1]] || {}); // the planted bug: no session check
    if (p === '/api/token') {
      if (!user) return json(res, 401, { error: 'login required' });
      const t = crypto.randomBytes(12).toString('hex'); tokens.set(t, user); return json(res, 200, { token: t });
    }
    if (p === '/api/v2/wallet') {
      const t = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      return tokens.has(t) ? json(res, 200, { balance: 'Rs 1,240' }) : json(res, 401, { error: 'token required' });
    }
    res.writeHead(404); res.end('not found');
  });
  return new Promise((r) => server.listen(port, () => r(server)));
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('fixture-server.mjs')) {
  start().then(() => console.log('fixture on http://localhost:5177'));
}
