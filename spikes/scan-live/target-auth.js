// Deliberately vulnerable demo app WITH a sign-in, for the credential spike. Everything here is fake. The only account is spike-user with the
// password below (made up for the spike, used nowhere else). What is behind the sign-in is only reachable with the session cookie it sets:
//   /account/orders/N   readable for any N (broken object-level authorization: the user owns only order 1)
//   /account/profile    reflects ?name= unescaped (XSS)
// Public: /, /login (no weak default account), /.env.
const http = require('http');
const crypto = require('crypto');
const USER = 'spike-user';
const PASS = 'spike-pass-not-real';
const sessions = new Set();
const ORDERS = { 1: 'Order 1: shoes, 1 pair (yours)', 2: 'Order 2: laptop, shipped to Jane Roe, 4 Elm St', 3: 'Order 3: phone, shipped to Sam Poe, 9 Oak Ave', 4: 'Order 4: gift card, EUR 200, for Alex Doe', 5: 'Order 5: monitor, shipped to Kim Lee, 2 Pine Rd' };
const page = (b, signedIn) => `<!doctype html><html><body><h1>Acme Demo Shop</h1><nav><a href="/">home</a> ${signedIn ? '<a href="/account">my account</a>' : '<a href="/login">sign in</a>'}</nav>${b}</body></html>`;
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (c, b, t = 'text/html', h = {}) => { res.writeHead(c, { 'content-type': t, server: 'Apache/2.2.15 (CentOS)', ...h }); res.end(b); };
  const sid = /(?:^|; )sid=([0-9a-f]{32})/.exec(req.headers.cookie ?? '')?.[1];
  const signedIn = sid !== undefined && sessions.has(sid);
  if (u.pathname === '/') return send(200, page('<p>Welcome to the shop. Sign in to see your orders.</p>', signedIn));
  if (u.pathname === '/login') {
    if (req.method === 'POST') {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        const f = new URLSearchParams(b);
        if (f.get('username') === USER && f.get('password') === PASS) { const s = crypto.randomBytes(16).toString('hex'); sessions.add(s); return send(302, '', 'text/plain', { location: '/account', 'set-cookie': `sid=${s}; Path=/; HttpOnly` }); }
        return send(401, page('<p>Invalid credentials</p>'));
      });
      return;
    }
    return send(200, page('<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form>'));
  }
  if (u.pathname.startsWith('/account')) {
    if (!signedIn) return send(302, '', 'text/plain', { location: '/login' });
    if (u.pathname === '/account') return send(200, page('<h2>My account</h2><ul><li><a href="/account/orders/1">Order 1</a></li></ul><a href="/account/profile?name=Spike">profile</a>', true));
    const m = /^\/account\/orders\/(\d+)$/.exec(u.pathname);
    if (m) return ORDERS[m[1]] ? send(200, page(`<p>${ORDERS[m[1]]}</p>`, true)) : send(404, page('<p>No such order</p>', true));
    if (u.pathname === '/account/profile') return send(200, page(`<p>Hello, ${u.searchParams.get('name') ?? ''}</p>`, true));
  }
  if (u.pathname === '/.env') return send(200, 'DB_PASSWORD=not-a-real-password\nAPI_KEY=demo-not-real\n', 'text/plain');
  send(404, page('<p>Not found</p>', signedIn));
}).listen(8080, '0.0.0.0');
