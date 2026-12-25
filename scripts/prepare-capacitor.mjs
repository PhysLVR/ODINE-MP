import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const outDir = path.join(rootDir, 'www');

const copyFiles = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
];

const copyDirs = [
  'assets',
  'styles',
  'src',
];

function copyFiltered(srcPath, destPath) {
  const stat = fs.statSync(srcPath);
  if (stat.isDirectory()) {
    fs.mkdirSync(destPath, { recursive: true });
    for (const entry of fs.readdirSync(srcPath)) {
      copyFiltered(path.join(srcPath, entry), path.join(destPath, entry));
    }
    return;
  }

  // Skip source maps in bundled web assets
  if (srcPath.endsWith('.map')) return;

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

for (const file of copyFiles) {
  const src = path.join(rootDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outDir, file));
  }
}

for (const dir of copyDirs) {
  const src = path.join(rootDir, dir);
  if (fs.existsSync(src)) {
    copyFiltered(src, path.join(outDir, dir));
  }
}

console.log('Prepared Capacitor web directory at ./www');
