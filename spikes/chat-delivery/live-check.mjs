// Opens the browser's session in a tab, then sends a prompt from mux-client.mjs, and checks that the open tab shows it without a reload.
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
const require = createRequire((process.env.PLAYWRIGHT_MODULES ?? '/Users/dipeshbhattarai/.npm/_npx/e41f203b7505f1fb/node_modules') + '/');
const { chromium } = require('playwright');
const sid = process.argv[2]; const probe = `live-probe-${Date.now() % 100000}`;
const logs = execFileSync('docker', ['logs', 'spk-web'], { encoding: 'utf8', env: { ...process.env, DOCKER_CONTEXT: 'lima-dsh-linux' }, stdio: ['ignore', 'pipe', 'pipe'] });
const token = /token=([A-Za-z0-9_-]+)/.exec(logs)[1];
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1300, height: 800 } });
await p.goto(`http://localhost:3080/?token=${token}`); await p.waitForTimeout(5000);
await p.getByText('FAKE-REPLY: Generate the session title').first().click(); await p.waitForTimeout(3000);
console.log('tab shows probe before:', (await p.innerText('body')).includes(probe));
const r = spawnSync('node', ['mux-client.mjs', '--session', sid, probe], { encoding: 'utf8' });
console.log('client:', /done: turn ended/.test(r.stdout) ? 'turn ended' : r.stdout.slice(-200));
await p.waitForTimeout(3000);
console.log('tab shows probe after, no reload:', (await p.innerText('body')).includes(probe));
await b.close();
