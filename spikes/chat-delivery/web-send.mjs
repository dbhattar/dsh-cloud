// Spike helper: drives the spike web UI like a user. node web-send.mjs send "text" shot.png | node web-send.mjs view shot.png
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire((process.env.PLAYWRIGHT_MODULES ?? '/Users/dipeshbhattarai/.npm/_npx/e41f203b7505f1fb/node_modules') + '/');
const { chromium } = require('playwright');
const [mode, a, b2] = process.argv.slice(2);
const logs = execFileSync('docker', ['logs', 'spk-web'], { encoding: 'utf8', env: { ...process.env, DOCKER_CONTEXT: 'lima-dsh-linux' }, stdio: ['ignore', 'pipe', 'pipe'] });
const token = /token=([A-Za-z0-9_-]+)/.exec(logs)[1];
const br = await chromium.launch();
const p = await br.newPage({ viewport: { width: 1300, height: 800 } });
await p.goto(`http://localhost:3080/?token=${token}`);
await p.waitForTimeout(5000);
if (mode === 'send') {
  if (await p.getByText('Choose workspace').count()) {
  await p.getByText('Choose workspace').first().click();
  await p.waitForTimeout(1000);
  await p.locator('svg').filter({}).nth(0); // placeholder
  // the pencil icon at the right of the breadcrumb lets you type a path
  await p.mouse.click(959, 214);
  await p.waitForTimeout(500);
  await p.keyboard.press('ControlOrMeta+A');
  await p.keyboard.type('/workspace');
  await p.keyboard.press('Enter');
  await p.waitForTimeout(1500);
  await p.screenshot({ path: b2.replace('.png', '-picker.png') });
  await p.getByRole('button', { name: 'Open' }).click();
  await p.waitForTimeout(1500);
  }
  await p.locator('[data-composer-input="true"]').first().click();
  await p.keyboard.type(a);
  await p.keyboard.press('Enter');
  await p.waitForTimeout(8000);
}
if (mode === 'open') {
  await p.getByText('FAKE-REPLY: Generate the session title').first().click();
  await p.waitForTimeout(3000);
}
console.log((await p.innerText('body')).slice(0, Number(process.env.WIDE ?? 1500)));
await p.screenshot({ path: mode === 'send' ? b2 : a });
await br.close();
