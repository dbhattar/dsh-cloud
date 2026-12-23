// Deliberately vulnerable demo app for a local scan test. Everything here is fake.
const http = require('http');
const page = (b) => `<!doctype html><html><body><h1>Acme Demo Shop</h1><nav><a href="/">home</a> <a href="/search?q=shoes">search</a> <a href="/login">login</a> <a href="/api/user?id=1">user</a></nav>${b}</body></html>`;
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (c, b, t = 'text/html') => { res.writeHead(c, { 'content-type': t, server: 'Apache/2.2.15 (CentOS)', 'x-powered-by': 'PHP/5.3.3' }); res.end(b); };
  if (u.pathname === '/') return send(200, page('<p>Welcome. <!-- TODO remove debug page /debug/info --></p>'));
  if (u.pathname === '/search') return send(200, page(`<p>Results for: ${u.searchParams.get('q') ?? ''}</p>`)); // reflected XSS
  if (u.pathname === '/api/user') {
    const id = u.searchParams.get('id') ?? '';
    if (/['"]/.test(id)) return send(500, `You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version near '${id}' at line 1`, 'text/plain');
    return send(200, JSON.stringify({ id, name: 'user' + id, email: `user${id}@acme.test`, role: id === '1' ? 'admin' : 'user' }), 'application/json'); // no auth: IDOR
  }
  if (u.pathname === '/login') {
    if (req.method === 'POST') { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => (/username=admin&password=admin/.test(b) ? send(200, page('<p>Welcome, admin. <a href="/admin">admin panel</a></p>')) : send(401, page('<p>Invalid credentials</p>')))); return; }
    return send(200, page('<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form>'));
  }
  if (u.pathname === '/admin') return send(200, page('<h2>Admin panel</h2><p>Users: 1204. <a href="/admin/export">export</a></p>')); // no auth
  if (u.pathname === '/.env') return send(200, 'DB_PASSWORD=not-a-real-password\nAPI_KEY=demo-not-real\n', 'text/plain');
  if (u.pathname === '/debug/info') return send(200, 'PHP Version 5.3.3\nDOCUMENT_ROOT=/var/www/html\nDB_HOST=10.0.0.5\n', 'text/plain');
  send(404, page('<p>Not found</p>'));
}).listen(8080, '0.0.0.0');
