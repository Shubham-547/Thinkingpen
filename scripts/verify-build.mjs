import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve(process.cwd(), 'dist');
const indexPath = path.join(distDir, 'index.html');
const manifestPath = path.join(distDir, '.vite', 'manifest.json');
const buildMetaPath = path.join(distDir, 'build-meta.json');

const REQUIRED_LAZY_MODULES = [
  'src/js/pages-public.js',
  'src/js/pages-reader.js',
  'src/js/pages-auth-user.js',
  'src/js/page-login.js',
  'src/js/pages-creator.js',
  'src/js/pages-creator-upload.js',
  'src/js/pages-creator-published.js',
  'src/js/pages-creator-drafts.js',
  'src/js/pages-creator-pending.js',
  'src/js/pages-creator-history.js',
  'src/js/pages-creator-analytics.js',
  'src/js/pages-admin.js',
];

function fail(message) {
  console.error(`[verify-build] FAIL: ${message}`);
  process.exit(1);
}

function assertFileExistsNonEmpty(filePath, label) {
  if (!fs.existsSync(filePath)) {
    fail(`${label} is missing: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size <= 0) {
    fail(`${label} is empty or not a regular file: ${filePath}`);
  }
}

assertFileExistsNonEmpty(indexPath, 'dist/index.html');
assertFileExistsNonEmpty(manifestPath, 'dist/.vite/manifest.json');
assertFileExistsNonEmpty(buildMetaPath, 'dist/build-meta.json');

const html = fs.readFileSync(indexPath, 'utf8');
let manifest;
let buildMeta;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  fail(`Invalid JSON in dist/.vite/manifest.json: ${err.message}`);
}
try {
  buildMeta = JSON.parse(fs.readFileSync(buildMetaPath, 'utf8'));
} catch (err) {
  fail(`Invalid JSON in dist/build-meta.json: ${err.message}`);
}

const metaMatch = html.match(/<meta\s+name="sp-build-id"\s+content="([^"]+)"\s*\/?>/i);
if (!metaMatch) {
  fail('dist/index.html is missing <meta name="sp-build-id" content="...">.');
}
if (metaMatch[1] !== buildMeta.buildId) {
  fail(`Build ID mismatch: index.html=${metaMatch[1]} vs build-meta.json=${buildMeta.buildId}`);
}

// 1. Validate every local /assets/*.js and /assets/*.css referenced by dist/index.html
const htmlAssetRefs = new Set();
for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"?#]+\.(?:js|mjs|css))"/gi)) {
  htmlAssetRefs.add(match[1]);
}
if (htmlAssetRefs.size === 0) {
  fail('dist/index.html references no /assets/*.js or /assets/*.css files.');
}
for (const relUrl of htmlAssetRefs) {
  const fullPath = path.join(distDir, relUrl.replace(/^\/+/, ''));
  assertFileExistsNonEmpty(fullPath, `HTML asset ${relUrl}`);
}

// 2. Validate manifest entries, static imports, dynamic imports, and CSS outputs
const manifestKeys = Object.keys(manifest);
if (manifestKeys.length === 0) {
  fail('dist/.vite/manifest.json has no entries.');
}

const checkedFiles = new Set();
for (const key of manifestKeys) {
  const entry = manifest[key];
  if (!entry || typeof entry !== 'object') {
    fail(`Invalid manifest entry for "${key}"`);
  }
  if (!entry.file) {
    fail(`Manifest entry "${key}" is missing "file".`);
  }
  const filePath = path.join(distDir, entry.file);
  assertFileExistsNonEmpty(filePath, `Manifest chunk ${entry.file}`);
  checkedFiles.add(entry.file);

  if (/\.(?:js|mjs)$/i.test(entry.file)) {
    const head = fs.readFileSync(filePath, 'utf8').slice(0, 128).trimStart().toLowerCase();
    if (head.startsWith('<!doctype') || head.startsWith('<html')) {
      fail(`JavaScript chunk ${entry.file} unexpectedly contains HTML content.`);
    }
  }

  for (const cssFile of entry.css || []) {
    const cssPath = path.join(distDir, cssFile);
    assertFileExistsNonEmpty(cssPath, `Manifest CSS ${cssFile}`);
    checkedFiles.add(cssFile);
  }
  for (const impKey of entry.imports || []) {
    if (!manifest[impKey]) {
      fail(`Manifest entry "${key}" references missing static import "${impKey}".`);
    }
  }
  for (const dynKey of entry.dynamicImports || []) {
    if (!manifest[dynKey]) {
      fail(`Manifest entry "${key}" references missing dynamic import "${dynKey}".`);
    }
  }
}

// 3. Ensure critical lazy-loaded routes exist in the manifest and built dist/assets/
for (const reqMod of REQUIRED_LAZY_MODULES) {
  if (!manifest[reqMod]) {
    fail(`Critical lazy-loaded module missing from manifest: ${reqMod}`);
  }
}

console.log(
  `[verify-build] OK: buildId=${buildMeta.buildId}, htmlAssets=${htmlAssetRefs.size}, manifestEntries=${manifestKeys.length}, verifiedFiles=${checkedFiles.size}`
);
