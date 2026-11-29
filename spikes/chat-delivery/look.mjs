// Opens the spike web sandbox with its launch token and prints the visible text and a screenshot path. Usage: node look.mjs OUT.png
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire('/Users/dipeshbhattarai/.npm/_npx/e41f203b7505f1fb/node_modules/');
const { chromium } = require('playwright');
const logs = execFileSync('docker', ['logs', 'spk-web'], { encoding: 'utf8', env: { ...process.env, DOCKER_CONTEXT: 'lima-dsh-linux' }, stdio: ['ignore', 'pipe', 'pipe'] });
const token = /token=([A-Za-z0-9_-]+)/.exec(logs)[1];
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1300, height: 800 } });
await p.goto(`http://localhost:3080/?token=${token}`);
await p.waitForTimeout(Number(process.env.WAIT ?? 6000));
console.log((await p.innerText('body')).slice(0, 1500));
await p.screenshot({ path: process.argv[2] ?? 'look.png' });
await b.close();
