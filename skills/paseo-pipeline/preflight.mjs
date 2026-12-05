#!/usr/bin/env node
// Contract-phase read-only capability probe: manifests, lockfiles, configs, test paths.
import fs from 'node:fs';
import path from 'node:path';
import { dependencyHint } from './lib/toolchain.mjs';
import { walkFiles } from './lib/paths.mjs';

const args = process.argv.slice(2);
const json = args.includes('--json');
const strict = args.includes('--strict');
const repo = path.resolve(args.find((a) => !a.startsWith('--')) || '.');
if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
  console.error('Usage: preflight.mjs <repo> [--json] [--strict]');
  process.exit(2);
}

const MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'go.mod', 'Cargo.toml'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', 'env', 'dist', 'build', 'coverage', '.next', '.nuxt', '.cache', 'target', 'vendor', '__pycache__', '.tox', '.mypy_cache']);
const UI_DEPS = ['react', 'react-dom', 'vue', 'svelte', 'solid-js', 'preact', '@angular/core', 'lit', 'next', 'nuxt'];
const DOM_DEPS = ['jsdom', 'happy-dom', '@testing-library/react', '@testing-library/dom', '@testing-library/vue', '@vue/test-utils'];
const DOM_CONFIG = /(?:environment|testEnvironment)\s*[:=]\s*['"](jsdom|happy-dom)['"]/i;
const TEST_FILES = { '*.test.*': /\.(?:test|spec)\.(?:mjs|cjs|js|jsx|ts|tsx)$/, 'test_*.py': /^test_.*\.py$/, '*_test.py': /.*_test\.py$/, '*_test.go': /.*_test\.go$/ };
const LOCKFILES = { node: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'], python: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'poetry.lock', 'uv.lock'], go: ['go.sum', 'go.mod'], cargo: ['Cargo.lock', 'Cargo.toml'] };

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const exists = (...p) => fs.existsSync(path.join(...p));
const hasAny = (dir, files) => files.some((f) => exists(dir, f));
const depSet = (pkg) => ({ ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}), ...(pkg?.peerDependencies || {}), ...(pkg?.optionalDependencies || {}) });
const scanTree = (dir, stopAtNodePackages = false) => walkFiles(dir, {
  skipDirs: SKIP_DIRS, skipSymlinks: true, maxDepth: 5,
  stopIf: stopAtNodePackages ? (entries) => entries.some((e) => e.isFile() && e.name === 'package.json') : null,
});

function packageDirs() {
  const found = new Set([repo]);
  const visit = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (depth > 0 && entries.some((e) => e.isFile() && MANIFESTS.includes(e.name))) found.add(dir);
    for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink() && !SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name), depth + 1);
  };
  visit(repo, 0);
  return [...found].sort((a, b) => (a === repo ? -1 : b === repo ? 1 : a.localeCompare(b)));
}

function testConventions(dir) {
  const patterns = new Set();
  for (const relFile of scanTree(dir)) {
    const base = path.posix.basename(relFile);
    for (const [label, re] of Object.entries(TEST_FILES)) if (re.test(base)) patterns.add(label);
  }
  for (const d of ['test', 'tests', '__tests__', 'e2e', 'fixtures', 'testdata']) if (exists(dir, d)) patterns.add(`${d}/`);
  return [...patterns].sort();
}

function domEnvironment(dir, pkg) {
  const deps = depSet(pkg);
  const evidence = DOM_DEPS.filter((n) => Object.hasOwn(deps, n));
  if (pkg?.jest?.testEnvironment && /^(jsdom|happy-dom)$/i.test(pkg.jest.testEnvironment)) evidence.push(`jest.testEnvironment=${pkg.jest.testEnvironment}`);
  for (const cfg of ['vitest.config', 'vite.config', 'jest.config'].flatMap((b) => [`${b}.js`, `${b}.mjs`, `${b}.ts`])) {
    const file = path.join(dir, cfg);
    try { if (fs.existsSync(file) && DOM_CONFIG.test(fs.readFileSync(file, 'utf8'))) evidence.push(`${cfg}: DOM environment`); } catch {}
  }
  return { present: evidence.length > 0, evidence };
}

function packageManager(root) {
  if (exists(root, 'pnpm-lock.yaml')) return 'pnpm add -D';
  if (exists(root, 'yarn.lock')) return 'yarn add -D';
  if (exists(root, 'bun.lockb') || exists(root, 'bun.lock')) return 'bun add -d';
  return 'npm install -D';
}

const findings = [];
const packages = [];
for (const dir of packageDirs()) {
  const pkg = exists(dir, 'package.json') ? readJson(path.join(dir, 'package.json')) : null;
  const hasGo = exists(dir, 'go.mod');
  const hasPython = hasAny(dir, ['pyproject.toml', 'requirements.txt', 'setup.py']);
  const hasCargo = exists(dir, 'Cargo.toml');
  if (!pkg && !hasGo && !hasPython && !hasCargo) continue;

  const kind = pkg ? 'node' : hasGo ? 'go' : hasPython ? 'python' : 'cargo';
  const name = pkg?.name || path.basename(dir);
  const conventions = testConventions(dir);
  const deps = depSet(pkg);
  let runners;
  if (kind === 'node') {
    const r = new Set();
    const ts = String(pkg?.scripts?.test || '');
    if (/node\s+--test/.test(ts) || conventions.includes('*.test.*')) r.add('node --test');
    if (deps.vitest || /\bvitest\b/.test(ts) || ['vitest.config.js', 'vitest.config.mjs', 'vitest.config.ts'].some((f) => exists(dir, f))) r.add('vitest');
    if (deps.jest || /\bjest\b/.test(ts) || ['jest.config.js', 'jest.config.mjs', 'jest.config.ts'].some((f) => exists(dir, f))) r.add('jest');
    for (const k of ['mocha', 'ava']) if (deps[k] || new RegExp(`\\b${k}\\b`).test(ts)) r.add(k);
    runners = [...r].sort();
  } else if (kind === 'python') {
    const declaresPytest = ['pytest.ini', 'tox.ini', 'setup.cfg', 'pyproject.toml'].some((f) => {
      try { return exists(dir, f) && /pytest|\btest\b/i.test(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return false; }
    });
    runners = declaresPytest || conventions.includes('test_*.py') || conventions.includes('*_test.py') ? ['pytest'] : [];
  } else {
    runners = [`${kind} test`];
  }

  const dom = kind === 'node' ? domEnvironment(dir, pkg) : { present: false, evidence: [] };
  const ui = kind === 'node' && (UI_DEPS.some((n) => Object.hasOwn(deps, n)) || scanTree(dir, true).some((f) => /\.(?:jsx|tsx|vue|svelte)$/i.test(f)));
  const depsInstalled = kind === 'node' ? (exists(dir, 'node_modules') || exists(repo, 'node_modules'))
    : kind === 'python' ? (exists(dir, '.venv') || exists(dir, 'venv') || exists(repo, '.venv')) : true;
  const bootstrap = hasAny(dir, LOCKFILES[kind]) ? dependencyHint(dir) : (dir !== repo && hasAny(repo, LOCKFILES[kind]) ? dependencyHint(repo) : null);

  const entry = {
    name, path: path.relative(repo, dir) || '.', kind, testRunners: runners, testConventions: conventions,
    domEnvironment: dom.present, domEvidence: dom.evidence, ui, dependenciesInstalled: depsInstalled, lockfileImpliesBootstrap: bootstrap,
  };
  packages.push(entry);

  if (ui && !dom.present) {
    const extras = ['jsdom', ...(Object.hasOwn(deps, 'react') || Object.hasOwn(deps, 'react-dom') ? ['@testing-library/react'] : []), ...(Object.hasOwn(deps, 'vue') ? ['@vue/test-utils'] : [])];
    const addCmd = `${packageManager(repo)} ${extras.join(' ')}`;
    findings.push({
      code: 'WAVE0_BASELINE', package: entry.path,
      detail: `UI package "${name}" has no DOM test environment (no jsdom, happy-dom or @testing-library in its dependencies)`,
      fix: entry.path === '.' ? addCmd : `cd ${entry.path} && ${addCmd}`,
    });
  }
  if (!runners.length && (conventions.length || String(pkg?.scripts?.test || '').trim())) {
    findings.push({
      code: 'MISSING_TEST_RUNNER', package: entry.path, detail: `no test runner detected for "${name}"`,
      fix: kind === 'node' ? 'declare vitest/jest in devDependencies or add a "test" script (node --test)' : 'add a pytest/go/cargo test entry point and a narrow test path',
    });
  }
  if (!depsInstalled && Object.keys(deps).length > 0) {
    findings.push({
      code: 'MISSING_DEPENDENCIES', package: entry.path, detail: `"${name}" has no installed dependency tree in this checkout`,
      fix: bootstrap ? `install once in this worktree: ${bootstrap}` : `install the workspace dependencies (${dependencyHint(dir)}) before any Verify runs`,
    });
  }
}

const report = { ok: findings.length === 0, packages, findings };
if (json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`[preflight] ${repo}`);
  for (const p of packages) {
    console.log(`PACKAGE ${p.path} (${p.kind})${p.name ? ` name=${p.name}` : ''}`);
    console.log(`  runners=${p.testRunners.join(',') || 'none'} tests=${p.testConventions.join(',') || 'none'}`);
    console.log(`  ui=${p.ui ? 'yes' : 'no'} dom=${p.domEnvironment ? 'yes' : 'no'} deps=${p.dependenciesInstalled ? 'installed' : 'missing'}${p.lockfileImpliesBootstrap ? ` bootstrap=${p.lockfileImpliesBootstrap}` : ''}`);
  }
  for (const f of findings) console.log(`FINDING ${f.code} ${f.package}: ${f.detail}\n  fix: ${f.fix}`);
  console.log(report.ok ? 'RESULT preflight ok' : `RESULT ${findings.length} finding(s)${strict ? '; strict mode fails' : ''}`);
}
process.exit(strict && findings.length ? 1 : 0);
