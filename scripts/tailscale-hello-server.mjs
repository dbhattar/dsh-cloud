// The smallest web app that can be published with Tailscale (scripts/tailscale-hello.sh): fixed text, one health path, nothing else.
// Listens on 127.0.0.1 only, so the only way in from another machine is the Tailscale proxy. Never echoes anything from a request and
// logs only the method, path and status. PORT (default 8088) sets the port.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const HEALTH_BODY = 'tailscale-hello ok\n';

export function createHelloServer({ runId = randomBytes(4).toString('hex'), startedAt = new Date().toISOString(), log = () => {} } = {}) {
  return createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    let status = 200;
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') { status = 405; body = 'method not allowed\n'; }
    else if (path === '/healthz') body = HEALTH_BODY;
    else if (path === '/') body = `tailscale test ok\nrun id: ${runId}\nstarted: ${startedAt}\n`;
    else { status = 404; body = 'not found\n'; }
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(status === 405 ? { allow: 'GET, HEAD' } : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
    log(`${req.method} ${path} ${status}`);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 8088);
  const server = createHelloServer({ log: (line) => console.log(`${new Date().toISOString()} ${line}`) });
  server.on('error', (e) => { console.error(`tailscale-hello: cannot listen on 127.0.0.1:${port}: ${e.code ?? e.message}`); process.exit(1); });
  server.listen(port, '127.0.0.1', () => console.log(`tailscale-hello listening on 127.0.0.1:${port}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
}
