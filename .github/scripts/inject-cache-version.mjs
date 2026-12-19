import fs from 'node:fs';

const shortSha = process.argv[2];
if (!shortSha) {
  throw new Error('Missing short SHA argument');
}

const p = '_site/sw.js';
const content = fs.readFileSync(p, 'utf8');
const updated = content.replace(
  /const CACHE_NAME = [`'"][^`'"]+[`'"];/,
  `const CACHE_NAME = 'odine-shell-${shortSha}';`
);
if (!updated.includes(`odine-shell-${shortSha}`)) {
  throw new Error('CACHE_NAME version injection failed in _site/sw.js');
}
fs.writeFileSync(p, updated, 'utf8');
console.log(`Injected cache version: odine-shell-${shortSha}`);
