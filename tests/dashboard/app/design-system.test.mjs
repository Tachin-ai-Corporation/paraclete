// tests/dashboard/app/design-system.test.mjs: guard against font-loading regressions (like a cyclic
// --font-sans: var(--font-sans) redeclaration that drops Geist / Geist Mono back to browser defaults)
// and keep core design tokens aligned with the Paraclete design system.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const layoutSource = readFileSync(join(ROOT, 'dashboard', 'app', 'layout.jsx'), 'utf8');
const globalsCss = readFileSync(join(ROOT, 'dashboard', 'app', 'globals.css'), 'utf8');

test('layout loads Geist and Geist_Mono onto <html> with --font-sans and --font-mono', () => {
  assert.match(layoutSource, /import\s*\{\s*Geist,\s*Geist_Mono\s*\}\s*from\s*'next\/font\/google'/);
  assert.match(layoutSource, /Geist\([^)]*variable:\s*'--font-sans'/);
  assert.match(layoutSource, /Geist_Mono\([^)]*variable:\s*'--font-mono'/);
  assert.match(layoutSource, /<html\s+lang="en"\s+className=\{`\$\{sans\.variable\}\s+\$\{mono\.variable\}`\}>/);
});

test('globals.css never redeclares --font-sans or --font-mono (prevents cyclic CSS custom property bug)', () => {
  assert.doesNotMatch(globalsCss, /--font-sans\s*:/, 'globals.css must not redefine --font-sans on :root or any selector');
  assert.doesNotMatch(globalsCss, /--font-mono\s*:/, 'globals.css must not redefine --font-mono on :root or any selector');
  assert.match(globalsCss, /html\s*\{[^}]*font-family:\s*var\(--font-sans\),/s);
  assert.match(globalsCss, /code,\s*\npre,\s*\nkbd\s*\{[^}]*font-family:\s*var\(--font-mono\),/s);
});

test('globals.css includes canonical Paraclete surface, accent, and code-block tokens', () => {
  for (const token of [
    '--bg-app: #fafafb',
    '--bg-tint: #f4f2fb',
    '--accent: #6d3fe0',
    '--code-bg: #15141b',
    '--code-fg: #e9e7f2',
    '--shadow-lg: 0 24px 60px -24px rgba(76, 35, 176, 0.28)',
  ]) {
    assert.ok(globalsCss.includes(token), `expected globals.css to include ${token}`);
  }
});
