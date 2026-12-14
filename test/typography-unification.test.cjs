'use strict';

// Typography unification guardrails (P0 + P1 + P2).
// Enforces CJK/Latin visual harmony, >=10px CJK floor, zero half-pixel font
// sizes, and convergence onto the 6-step semantic scale (--cth-text-*).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function walkRenderer(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkRenderer(full, out);
    else if (/\.(tsx|ts|css|html)$/.test(ent.name)) out.push(full);
  }
  return out;
}

test('fonts.css restricts Press Start 2P to Latin unicode-range', () => {
  const css = read('src/renderer/src/design/fonts.css');
  const ps2pBlock = css.slice(css.indexOf("font-family: 'Press Start 2P'"), css.indexOf('}'));
  assert.match(ps2pBlock, /unicode-range:\s*U\+0000-00FF/i, 'Press Start 2P must declare Latin unicode-range');
});

test('tokens.css defines converged 6-step scale, label token, and CJK locale remap', () => {
  const css = read('src/renderer/src/design/tokens.css');
  const expected = [
    ['--cth-text-xs', '10px'],
    ['--cth-text-sm', '11px'],
    ['--cth-text-base', '12px'],
    ['--cth-text-md', '13px'],
    ['--cth-text-lg', '15px'],
    ['--cth-text-title', '20px']
  ];
  for (const [token, px] of expected) {
    assert.match(css, new RegExp(`${token}:\\s*${px};`), `Missing or changed token ${token}: ${px}`);
  }
  assert.match(css, /--cth-font-label:/);
  assert.match(css, /--cth-font-label-cjk:/);
  assert.match(css, /:root:lang\(zh\)/);
});

test('global.css exposes semantic typography utility classes', () => {
  const css = read('src/renderer/src/design/global.css');
  for (const cls of ['.cth-label', '.cth-meta', '.cth-body', '.cth-heading', '.cth-panel-title', '.cth-mono-data']) {
    assert.ok(css.includes(cls), `global.css missing utility class ${cls}`);
  }
});

test('index.html splash screen includes CJK fallback faces', () => {
  const html = read('src/renderer/index.html');
  assert.match(html, /#cth-splash \.title[\s\S]*PingFang SC|Microsoft YaHei/);
});

test('classicLabel, AgentCard and FullscreenTerminal use --cth-font-label >= 10px', () => {
  const bits = read('src/renderer/src/components/settings/classicBits.tsx');
  assert.match(bits, /classicLabel[\s\S]*var\(--cth-font-label\)[\s\S]*var\(--cth-text-xs\)/);
  const card = read('src/renderer/src/components/AgentCard.tsx');
  assert.doesNotMatch(card, /\bfontSize:\s*(?:7|8|8\.5|9)\b/);
  const fsTerm = read('src/renderer/src/components/FullscreenTerminal.tsx');
  assert.doesNotMatch(fsTerm, /\bfontSize:\s*(?:7|8|8\.5|9)\b/);
});

test('renderer has zero half-pixel font sizes and zero sub-10px font sizes', () => {
  const files = walkRenderer(path.join(root, 'src', 'renderer'));
  const halfHits = [];
  const sub10Hits = [];

  for (const file of files) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const re = /(?:fontSize:\s*(['"]?)(\d+(?:\.\d+)?)(?:px)?\1|font-size:\s*(\d+(?:\.\d+)?)px|font:\s*(?:\d+\s+)?(\d+(?:\.\d+)?)px)/g;
      let m;
      while ((m = re.exec(line)) !== null) {
        const val = parseFloat(m[2] ?? m[3] ?? m[4]);
        if (Number.isNaN(val)) continue;
        if (!Number.isInteger(val)) halfHits.push(`${rel}:${idx + 1} (${val})`);
        if (val < 10) sub10Hits.push(`${rel}:${idx + 1} (${val})`);
      }
    });
  }

  assert.deepEqual(halfHits, [], `Half-pixel font sizes found:\n${halfHits.join('\n')}`);
  assert.deepEqual(sub10Hits, [], `Sub-10px font sizes found:\n${sub10Hits.join('\n')}`);
});
