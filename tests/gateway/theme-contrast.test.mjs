// The Framewrite palette (gateway/web/src/styles/framewrite.css) is claimed to pass WCAG AA. This reads the sheet and checks the pairs
// that appear on screen, so a changed colour that breaks contrast fails here instead of in a user's eyes. No browser, no build needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('../../gateway/web/src/styles/framewrite.css', import.meta.url)), 'utf8');
const block = (selector) => {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} block`);
  const body = css.slice(start, css.indexOf('\n}', start));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2]]));
};
const light = block('body');
const dark = block('body[data-ds-dark-theme]');

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const PAIRS = [
  // [foreground token, background token, minimum]
  ['dsw-alias-label-primary', 'dsw-alias-bg-base', 7],
  ['dsw-alias-label-secondary', 'dsw-alias-bg-base', 4.5],
  ['dsw-alias-label-tertiary', 'dsw-alias-bg-base', 4.5],
  ['dsw-alias-label-tertiary', 'dsw-alias-bg-layer-2', 4.5],
  ['dsw-alias-state-business-primary', 'dsw-alias-bg-base', 4.5], // links
  ['dsw-alias-state-business-primary', 'dsw-alias-state-business-tertiary', 4.5], // chips and the selected row
  ['dsw-alias-label-primary-foreground', 'dsw-alias-button-primary-fill', 4.5], // button text
  ['dsw-alias-label-primary-foreground', 'dsw-alias-button-primary-hover', 4.5],
  ['dsw-alias-state-error-primary', 'dsw-alias-bg-base', 4.5],
  ['dsw-alias-state-success-primary', 'dsw-alias-bg-base', 4.5],
  ['dsw-alias-state-warn-primary', 'dsw-alias-bg-base', 4.5],
];

for (const [name, theme] of [['light', light], ['dark', dark]]) {
  test(`the ${name} palette keeps the text and status pairs at WCAG AA`, () => {
    for (const [fg, bg, min] of PAIRS) {
      assert.ok(theme[fg] && theme[bg], `${fg} and ${bg} are defined for ${name}`);
      const r = ratio(theme[fg], theme[bg]);
      assert.ok(r >= min, `${name}: ${fg} ${theme[fg]} on ${bg} ${theme[bg]} is ${r.toFixed(2)}:1, wanted ${min}:1`);
    }
  });
}

test('the accent is the one the marketing site and the app use', () => {
  assert.equal(light['dsw-alias-brand-primary'], '#5b4fe9');
  assert.equal(dark['dsw-alias-brand-primary'], '#9c90ff');
});
