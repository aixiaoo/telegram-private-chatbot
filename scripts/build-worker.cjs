#!/usr/bin/env node
/**
 * Build a deployable Worker from source and inject the package version.
 *
 * package.json is the single source of truth for the application version.
 * The generated Worker lives under .wrangler/ and is intentionally ignored by Git.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_WORKER = path.join(ROOT, 'worker.js');
const PACKAGE_JSON = path.join(ROOT, 'package.json');
const BUILD_DIR = path.join(ROOT, '.wrangler', 'build');
const BUILD_WORKER = path.join(BUILD_DIR, 'worker.js');
const VERSION_PLACEHOLDER = '__APP_VERSION__';

function main() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  if (!pkg.version) {
    throw new Error('[build-worker] package.json version is missing');
  }

  const source = fs.readFileSync(SOURCE_WORKER, 'utf8');
  if (!source.includes(VERSION_PLACEHOLDER)) {
    throw new Error(`[build-worker] worker.js must contain ${VERSION_PLACEHOLDER}`);
  }

  const built = source.replaceAll(VERSION_PLACEHOLDER, pkg.version);
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.writeFileSync(BUILD_WORKER, built);
  fs.copyFileSync(path.join(ROOT, 'db.js'), path.join(BUILD_DIR, 'db.js'));

  console.log(`[build-worker] wrote ${path.relative(ROOT, BUILD_WORKER)} (${pkg.version})`);
}

main();
