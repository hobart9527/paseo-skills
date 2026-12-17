// Shared deterministic command runner for worker-check, merge-task, tier2-verify, and acceptance-run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runGit } from './git.mjs';
import { realOrResolved, isTestPath, FIXTURE_DIR, isEphemeralScratch, filterDirtyPorcelain, EXEMPT, walkFiles } from './paths.mjs';
import { readJsonObject, normalizeRelPath } from './hook-core.mjs';
import { missingDependency, dependencyMessage } from './toolchain.mjs';
import { verifyLegs } from './tasks.mjs';
import { proveVerifyCommand } from './verify-policy.mjs';
import { loadHarnessConfig, matchHarnessDomains } from './harness-config.mjs';

const VAL_TOK = `(?:"[^"]+"|'[^']+'|\\S+)`;
const CWD_OPT_RE = new RegExp(`(?:^|\\s)(?:--prefix|-C|--dir|--cwd)(?:=${VAL_TOK}|\\s+${VAL_TOK})(?=\\s|$)`, 'g');
const NAMESPACED_TEST_LEG = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:npm|pnpm|yarn|bun)\s+(?:--\S+(?:=\S+)?\s+)*(?:run(?:-script)?\s+)?(?:--\S+(?:=\S+)?\s+)*[A-Za-z0-9._-]+:test(?=\s|$)/i;
const NARROW_TEST_FILTER = /(?:^|\s)(?:-t|-g|-k|--grep|--test-name-pattern|--testNamePattern)(?:=|\s|$)|(?:^|\s)--\s+(?!-)\S/i;
const RUN_ALL_LEG = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:bash|sh)\s+)?(?:\.\/)?(?:[\w.-]+\/)*run-all\.sh(?:\s|$)/i;
const RUNNABLE_TEST_FILE_RE = /\.(?:test|spec|e2e)\.(?:[cm]?[jt]sx?)$|(?:^|\/)test_[^/]*\.py$|(?:^|\/)[^/]+_test\.py$|(?:^|\/)[^/]+_test\.go$/i;
const FAILURE_DIGEST_RE = /(?:✖|✗|\bFAIL(?:ED)?\b|AssertionError|TypeError|ReferenceError|SyntaxError|\bError:|error TS\d+|---\s*FAIL:|Traceback|panic:)/i;
const SKIP_TEST_WALK_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', 'fixtures']);

export function isBroadVerifyLeg(leg) {
  if (!leg) return false;
  if (leg.paths.some((p) => /[*?[\]{}]/.test(p)) && !NARROW_TEST_FILTER.test(leg.command)) return true;
  if (leg.broad) return !NARROW_TEST_FILTER.test(leg.command);
  if (RUN_ALL_LEG.test(leg.command)) return leg.command.replace(RUN_ALL_LEG, '').trim().length === 0;
  if (leg.paths.length > 0 || NARROW_TEST_FILTER.test(leg.command)) return false;
  const stripped = leg.command.replace(CWD_OPT_RE, ' ').trim();
  if (!NAMESPACED_TEST_LEG.test(stripped)) return false;
  const tail = stripped.replace(NAMESPACED_TEST_LEG, '').trim();
  return !tail || tail.split(/\s+/).every((tok) => tok.startsWith('-'));
}

export const isBroadVerifyCommand = (command) => verifyLegs(command).some(isBroadVerifyLeg);

export function worktreeFingerprint(cwd, { ephemeralPaths = [] } = {}) {
  const res = runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']);
  if (res.status !== 0) return null;
  if (!Array.isArray(ephemeralPaths) || !ephemeralPaths.length) return res.stdout;
  return filterDirtyPorcelain(res.stdout, { ephemeralPaths }).dirtyText;
}

/** O(K) streaming shell execution (integer byte counter replaces O(K^2) Buffer.byteLength). */
export function runShell(command, { cwd = process.cwd(), timeout = 120_000, capture = true, streamToStdout = false, maxBytes = 1024 * 1024, extraEnv = null } = {}) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) };
    delete childEnv.NODE_TEST_CONTEXT;
    if (process.env.NODE_TEST_CONTEXT && !childEnv.PIPELINE_TELEMETRY_FILE && !childEnv.PIPELINE_TELEMETRY) childEnv.PIPELINE_TELEMETRY = 'off';
    const child = spawn('/bin/bash', ['-c', `set -o pipefail; ${command}`], {
      cwd, env: childEnv, detached: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    const outChunks = [];
    const errChunks = [];
    let totalBytes = 0;
    let [timedOut, overflow, error] = [false, false, null];

    const killTree = (sig = 'SIGKILL') => {
      try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
    };
    const timer = setTimeout(() => { timedOut = true; killTree('SIGTERM'); setTimeout(() => killTree('SIGKILL'), 2000).unref(); }, timeout);

    if (capture) {
      const append = (chunks, buf) => {
        const len = buf.length;
        if (streamToStdout && totalBytes <= maxBytes) process.stdout.write(buf);
        chunks.push(buf);
        totalBytes += len;
        if (totalBytes > maxBytes) { overflow = true; killTree('SIGKILL'); }
      };
      child.stdout.on('data', (chunk) => append(outChunks, chunk));
      child.stderr.on('data', (chunk) => append(errChunks, chunk));
    }

    child.on('error', (err) => { error = err.message; });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const output = `${stdout}${stderr}`;
      const missing = status !== 0 ? missingDependency(output, cwd) : null;
      resolve({
        status, signal, timedOut, overflow, error,
        stdout: stdout.slice(0, maxBytes), stderr: stderr.slice(0, maxBytes), output,
        missingDependency: missing, missingMessage: missing ? dependencyMessage(missing, cwd) : null,
      });
    });
  });
}

export function parseTestOutput(output) {
  const raw = String(output || '');
  if (!raw.trim()) return null;
  let framework = null;
  let [total, passed, failed, skipped, todo] = [0, 0, 0, 0, 0];

  const ntTests = raw.match(/^(?:ℹ\s*|#\s+)tests\s+(\d+)\s*$/m);
  if (ntTests) {
    framework = 'node:test';
    const num = (re) => Number(raw.match(re)?.[1] ?? 0);
    total = Number(ntTests[1]);
    passed = num(/^(?:ℹ\s*|#\s+)pass\s+(\d+)\s*$/m);
    failed = num(/^(?:ℹ\s*|#\s+)fail\s+(\d+)\s*$/m);
    skipped = num(/^(?:ℹ\s*|#\s+)skipped\s+(\d+)\s*$/m);
    todo = num(/^(?:ℹ\s*|#\s+)todo\s+(\d+)\s*$/m);
  } else {
    const vj = raw.match(/Tests:\s*(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+skipped,\s*)?(\d+)\s+passed,\s*(\d+)\s+total/i)
      || raw.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(?:(\d+)\s+skipped\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/i);
    if (vj) {
      framework = 'vitest/jest';
      failed = Number(vj[1] ?? 0); skipped = Number(vj[2] ?? 0); passed = Number(vj[3] ?? 0); total = Number(vj[4] ?? (passed + failed + skipped));
    } else if (/^collected\s+(\d+)\s+items?/m.test(raw) || /==+\s*\d+\s+(?:passed|failed|skipped|no tests ran)\b/m.test(raw)) {
      framework = 'pytest';
      passed = Number(raw.match(/\b(\d+)\s+passed\b/i)?.[1] ?? 0);
      failed = Number(raw.match(/\b(\d+)\s+failed\b/i)?.[1] ?? 0);
      skipped = Number(raw.match(/\b(\d+)\s+skipped\b/i)?.[1] ?? 0);
      total = Number(raw.match(/^collected\s+(\d+)\s+items?/m)?.[1] ?? (passed + failed + skipped));
    } else if (/---\s+(?:PASS|FAIL|SKIP):\s+\S+/m.test(raw) || /\[no test files\]/m.test(raw)) {
      framework = 'go test';
      passed = (raw.match(/^---\s+PASS:/gm) || []).length;
      failed = (raw.match(/^---\s+FAIL:/gm) || []).length;
      skipped = (raw.match(/^---\s+SKIP:/gm) || []).length;
      total = passed + failed + skipped;
    }
  }
  if (!framework) return null;

  const scenHits = [];
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^(?:\s*(?:✔|✓|ok\s+\d+\s+-|---\s+PASS:|PASSED)\s+)(.+)$/);
    if (!m) continue;
    const testName = m[1].replace(/\s+\(\d+(?:\.\d+)?m?s\)\s*$/, '').trim();
    for (const sc of testName.matchAll(/\b(SCEN-[A-Z0-9-]+)\b/g)) {
      const key = `${sc[1]}::${testName}`;
      if (!seen.has(key)) { seen.add(key); scenHits.push({ scen: sc[1], testName }); }
    }
  }
  return { framework, total, passed, failed, skipped, todo, empty: total === 0, scenHits };
}

function truncateUtf8Line(line, budgetBytes) {
  if (budgetBytes <= 0) return '';
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= budgetBytes) return line;
  const suffix = budgetBytes > 12 ? '...' : '';
  return `${buf.subarray(0, Math.max(1, budgetBytes - Buffer.byteLength(suffix, 'utf8'))).toString('utf8').replace(/\uFFFD+$/, '')}${suffix}`;
}

export function extractFailureDigest(output, { maxLines = 15, maxBytes = 2048 } = {}) {
  const raw = String(output || '');
  if (!raw.trim()) return '';
  const lines = raw.split(/\r?\n/);
  const kept = [];
  const seen = new Set();
  let usedBytes = 0;

  const tryPush = (line) => {
    const cleaned = line.trimEnd();
    if (!cleaned.trim()) return false;
    if (seen.has(cleaned)) return true;
    if (kept.length >= maxLines) return false;
    const sep = kept.length ? 1 : 0;
    const cost = Buffer.byteLength(cleaned, 'utf8') + sep;
    if (usedBytes + cost > maxBytes) {
      const rem = maxBytes - usedBytes - sep;
      if (rem > 0 && (kept.length === 0 || rem >= 64)) {
        const clipped = truncateUtf8Line(cleaned, rem);
        if (clipped && !seen.has(clipped)) { seen.add(clipped); kept.push(clipped); usedBytes += Buffer.byteLength(clipped, 'utf8') + sep; }
      }
      return false;
    }
    seen.add(cleaned); kept.push(cleaned); usedBytes += cost;
    return true;
  };

  for (let i = 0; i < lines.length; i += 1) {
    if (!FAILURE_DIGEST_RE.test(lines[i])) continue;
    if (!tryPush(lines[i])) break;
    const next = lines[i + 1];
    if (typeof next === 'string' && next.trim() && !/^\s*(?:✔|✓|PASS\b|---\s*PASS:)/.test(next) && !FAILURE_DIGEST_RE.test(next) && !tryPush(next)) break;
  }
  if (!kept.length) for (const t of lines.filter((l) => l.trim()).slice(-5)) if (!tryPush(t)) break;
  return kept.join('\n');
}

export async function runVerifyCommand(command, { cwd = process.cwd(), timeout = 120_000, streamToStdout = false, checkDirty = true } = {}) {
  const harnessCfg = loadHarnessConfig(cwd);
  const ephemeralPaths = harnessCfg?.verify?.ephemeralPaths || [];
  let tmpVerifyDir = null;
  const extraEnv = {};
  try {
    tmpVerifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-verify-'));
    extraEnv.PASEO_TEST_TMPDIR = tmpVerifyDir;
    for (const [k, v] of Object.entries(harnessCfg?.verify?.env || {})) {
      extraEnv[k] = String(v).replace(/\$\{PASEO_TEST_TMPDIR\}/g, tmpVerifyDir);
    }
  } catch {}
  try {
    const before = checkDirty ? worktreeFingerprint(cwd, { ephemeralPaths }) : null;
    const startedAt = Date.now();
    const res = await runShell(command, { cwd, timeout, capture: true, streamToStdout, extraEnv });
    const durationMs = Date.now() - startedAt;
    const after = checkDirty ? worktreeFingerprint(cwd, { ephemeralPaths }) : null;
    const dirtyChanged = checkDirty && before !== null && after !== null && after !== before;
    const testSummary = parseTestOutput(res.output);
    return { ...res, durationMs, dirtyChanged, testSummary, ok: !res.error && res.status === 0 && !res.signal && !res.timedOut && !res.overflow && !dirtyChanged };
  } finally {
    if (tmpVerifyDir) { try { fs.rmSync(tmpVerifyDir, { recursive: true, force: true }); } catch {} }
  }
}

function walkAncestors(startDir, rootDir, visit) {
  for (let dir = startDir; dir === rootDir || dir.startsWith(`${rootDir}${path.sep}`);) {
    if (visit(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const shellArg = (p) => (/^[A-Za-z0-9._/-]+$/.test(p) ? p : JSON.stringify(p));
const readPkgJson = (pkgDir) => readJsonObject(path.join(pkgDir, 'package.json'));
const detectJsRunner = (pkg) => {
  const script = String(pkg?.scripts?.test || '');
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  return ('vitest' in deps || /\bvitest\b/i.test(script)) ? 'vitest' : (('jest' in deps || /\bjest\b/i.test(script)) ? 'jest' : 'node');
};

export function extractNodeTestPrefix(pkg) {
  const testSeg = String(pkg?.scripts?.test || '').split(/\s*(?:&&|;)\s*/).find((s) => /\bnode\b[^\n]*--test\b/.test(s));
  if (!testSeg) return 'node --test';
  const m = testSeg.trim().match(/^((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)*)node\s+((?:(?!--test\b)[^\s]+\s+)*)--test((?:\s+(?:--(?:import|loader|require|experimental-[a-z-]+|test-reporter)(?:=\S+|\s+\S+)|-[rC]\s+\S+))*)/);
  if (!m) return 'node --test';
  const envPrefix = (m[1] || '').trim();
  const flags = [(m[2] || '').replace(/\s+/g, ' ').trim(), (m[3] || '').replace(/\s+/g, ' ').trim()].filter(Boolean).join(' ');
  const candidate = [envPrefix, 'node --test', flags].filter(Boolean).join(' ');
  return proveVerifyCommand(`${candidate} test/probe.test.mjs`).ok ? candidate : (envPrefix ? `${envPrefix} node --test` : 'node --test');
}

function formatNarrowCommands(realRoot, { jsByPkg, pyTests, goPkgs, getPkg }) {
  const commands = [];
  for (const pkgDir of [...jsByPkg.keys()].sort()) {
    const pkg = getPkg(pkgDir);
    const runner = detectJsRunner(pkg);
    const relPkg = path.relative(realRoot, pkgDir).split(path.sep).join('/') || '.';
    const filesForPkg = [...jsByPkg.get(pkgDir)].sort();
    const relFiles = filesForPkg.map((f) => (relPkg === '.' ? f : path.posix.relative(relPkg, f)));
    const fileArgs = relFiles.map(shellArg).join(' ');
    if (runner === 'vitest') commands.push(relPkg === '.' ? `npx vitest run ${fileArgs}` : `npx --prefix ${JSON.stringify(relPkg)} vitest run ${fileArgs}`);
    else if (runner === 'jest') commands.push(relPkg === '.' ? `npx jest ${fileArgs}` : `npx --prefix ${JSON.stringify(relPkg)} jest ${fileArgs}`);
    else commands.push(`${extractNodeTestPrefix(pkg)} ${filesForPkg.map(shellArg).join(' ')}`);
  }
  if (pyTests.size) commands.push(`pytest -q ${[...pyTests].sort().map(shellArg).join(' ')}`);
  if (goPkgs.size) commands.push(`go test ${[...goPkgs].sort().map(shellArg).join(' ')}`);
  return commands;
}

export function buildNarrowTestCommandsForFiles(rootDir, testFiles) {
  const realRoot = realOrResolved(rootDir);
  const pkgCache = new Map();
  const getPkg = (d) => (pkgCache.has(d) ? pkgCache.get(d) : pkgCache.set(d, readPkgJson(d)).get(d));
  const [jsByPkg, pyTests, goPkgs] = [new Map(), new Set(), new Set()];
  for (const raw of testFiles || []) {
    const rel = normalizeRelPath(raw);
    if (!rel || !RUNNABLE_TEST_FILE_RE.test(rel) || !fs.existsSync(path.resolve(realRoot, rel))) continue;
    if (rel.endsWith('.py')) pyTests.add(rel);
    else if (rel.endsWith('_test.go')) { const d = path.posix.dirname(rel); goPkgs.add(d === '.' ? '.' : `./${d}`); }
    else {
      const pkgDir = walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (d) => fs.existsSync(path.join(d, 'package.json'))) || realRoot;
      (jsByPkg.get(pkgDir) ?? jsByPkg.set(pkgDir, new Set()).get(pkgDir)).add(rel);
    }
  }
  return formatNarrowCommands(realRoot, { jsByPkg, pyTests, goPkgs, getPkg });
}

function findReverseImportTests(relSource, pkgDir, realRoot, testIndexCache) {
  if (!testIndexCache.has(pkgDir)) {
    const entries = [];
    for (const sub of ['test', 'tests', '__tests__', 'src']) {
      const subDir = path.join(pkgDir, sub);
      for (const relInSub of walkFiles(subDir, { skipDirs: SKIP_TEST_WALK_DIRS, maxDepth: 5, maxFiles: 250 - entries.length })) {
        const full = path.join(subDir, relInSub);
        const rel = path.relative(realRoot, full).split(path.sep).join('/');
        if (!RUNNABLE_TEST_FILE_RE.test(rel) || FIXTURE_DIR.test(rel)) continue;
        let head = '';
        try {
          const fd = fs.openSync(full, 'r');
          const buf = Buffer.alloc(6144);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          fs.closeSync(fd);
          head = buf.subarray(0, n).toString('utf8');
        } catch {}
        entries.push({ rel, head });
      }
    }
    testIndexCache.set(pkgDir, entries);
  }
  const baseName = path.posix.basename(relSource);
  const stem = baseName.slice(0, baseName.length - path.posix.extname(baseName).length);
  if (!stem || stem === 'index' || stem.length < 3) return [];
  const importRe = new RegExp(`(?:from|import|require)\\s*\\(?\\s*['"][^'"]*(?:^|/)${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.[a-z]+)?['"]`, 'm');
  const hits = [];
  for (const entry of testIndexCache.get(pkgDir)) {
    if (importRe.test(entry.head)) hits.push(entry.rel);
    if (hits.length >= 8) break;
  }
  return hits;
}

export function discoverIncrementalVerifyCommands(rootDir, baseRef, { files = null, workingTree = false } = {}) {
  const realRoot = realOrResolved(rootDir);
  const changedSet = new Set();
  const addLines = (list) => { for (const f of list) { const c = normalizeRelPath(f); if (c && !isEphemeralScratch(c)) changedSet.add(c); } };
  if (Array.isArray(files) && files.length > 0) addLines(files);
  else {
    const baseDiff = runGit(realRoot, ['diff', '--name-only', `${baseRef}...HEAD`]);
    if (baseDiff.status === 0) addLines(baseDiff.stdout.split(/\r?\n/));
    if (workingTree) {
      for (const args of [['diff', '--name-only'], ['diff', '--cached', '--name-only'], ['ls-files', '--others', '--exclude-standard']]) {
        const r = runGit(realRoot, args);
        if (r.status === 0) addLines(r.stdout.split(/\r?\n/));
      }
    }
  }
  const changed = [...changedSet];
  if (!changed.length) return { commands: [], matchedTests: [], fallbackToFull: false };

  const harnessCfg = loadHarnessConfig(realRoot);
  const harnessHit = harnessCfg ? matchHarnessDomains(harnessCfg, changed.filter((f) => !EXEMPT(f))) : null;
  if (harnessHit?.commands.length && !harnessHit.unmatchedFiles.length) {
    return {
      commands: [...new Set([...(harnessCfg.verify.fast || []), ...harnessHit.commands, ...(harnessCfg.verify.invariants || [])])],
      matchedTests: harnessHit.matchedFiles, unmappedSources: [], fallbackToFull: false, harnessDomainMatched: true,
    };
  }

  const [pkgCache, testIndexCache, jsByPkg, pyTests, goPkgs, tsTypecheckPkgs, matchedSet] = [new Map(), new Map(), new Map(), new Set(), new Set(), new Set(), new Set()];
  const unmappedSources = [];
  const getPkg = (d) => (pkgCache.has(d) ? pkgCache.get(d) : pkgCache.set(d, readPkgJson(d)).get(d));
  const nearestPkg = (rel) => walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (d) => fs.existsSync(path.join(d, 'package.json'))) || realRoot;
  const addJs = (pkgDir, relTest) => { matchedSet.add(relTest); (jsByPkg.get(pkgDir) ?? jsByPkg.set(pkgDir, new Set()).get(pkgDir)).add(relTest); };
  const existsRel = (p) => Boolean(p.replace(/^\/+/, '')) && fs.existsSync(path.resolve(realRoot, p.replace(/^\/+/, '')));

  for (const rel of changed) {
    const pkgDir = nearestPkg(rel);
    if (/\.[cm]?tsx?$/.test(rel) && typeof getPkg(pkgDir)?.scripts?.typecheck === 'string' && getPkg(pkgDir).scripts.typecheck.trim()) tsTypecheckPkgs.add(pkgDir);
    if (isTestPath(rel) && !FIXTURE_DIR.test(rel) && RUNNABLE_TEST_FILE_RE.test(rel) && existsRel(rel)) {
      matchedSet.add(rel);
      if (rel.endsWith('.py')) pyTests.add(rel);
      else if (rel.endsWith('_test.go')) { const d = path.posix.dirname(rel); goPkgs.add(d === '.' ? '.' : `./${d}`); }
      else addJs(pkgDir, rel);
      continue;
    }

    const dirRel = path.posix.dirname(rel);
    const dirPrefix = dirRel === '.' ? '' : `${dirRel}/`;
    const baseName = path.posix.basename(rel);
    const ext = path.posix.extname(baseName);
    const stem = baseName.slice(0, baseName.length - ext.length);
    let mapped = 0;

    if (stem && ext === '.py') {
      const cands = [`${dirPrefix}test_${stem}.py`, `${dirPrefix}${stem}_test.py`];
      walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (anc) => {
        const pfx = path.relative(realRoot, anc).split(path.sep).join('/');
        cands.push(`${pfx ? `${pfx}/` : ''}tests/test_${stem}.py`, `${pfx ? `${pfx}/` : ''}test/test_${stem}.py`);
        return false;
      });
      for (const c of cands) if (existsRel(c)) { matchedSet.add(c); pyTests.add(c); mapped += 1; }
    } else if (stem && ext === '.go') {
      try {
        if (fs.readdirSync(path.dirname(path.resolve(realRoot, rel))).some((n) => n.endsWith('_test.go'))) {
          const pkgSpec = dirRel === '.' ? '.' : `./${dirRel}`;
          matchedSet.add(pkgSpec); goPkgs.add(pkgSpec); mapped += 1;
        }
      } catch {}
    } else if (stem && /^\.[cm]?[jt]sx?$/.test(ext)) {
      const testExts = [...new Set([ext, '.mjs', '.js', '.ts', '.tsx', '.jsx'])];
      const candidates = new Set();
      for (const te of testExts) {
        candidates.add(`${dirPrefix}${stem}.test${te}`); candidates.add(`${dirPrefix}${stem}.spec${te}`);
        candidates.add(`${dirPrefix}__tests__/${stem}.test${te}`); candidates.add(`${dirPrefix}__tests__/${stem}.spec${te}`);
      }
      walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (anc) => {
        const ancRel = path.relative(realRoot, anc).split(path.sep).join('/');
        const pfx = ancRel ? `${ancRel}/` : '';
        const relInAnc = ancRel ? (rel.startsWith(`${ancRel}/`) ? rel.slice(ancRel.length + 1) : '') : rel;
        const stripped = relInAnc.replace(/^(?:src|lib|hooks|app)\//, '').replace(/\.[^.]+$/, '');
        for (const te of testExts) {
          candidates.add(`${pfx}test/${stem}.test${te}`); candidates.add(`${pfx}tests/${stem}.test${te}`);
          candidates.add(`${pfx}test/${stem}.spec${te}`); candidates.add(`${pfx}tests/${stem}.spec${te}`);
          if (stripped && stripped !== stem) { candidates.add(`${pfx}test/${stripped}.test${te}`); candidates.add(`${pfx}tests/${stripped}.test${te}`); }
        }
        return false;
      });
      for (const c of candidates) if (existsRel(c)) { addJs(pkgDir, c); mapped += 1; }
      if (mapped === 0 && !EXEMPT(rel)) {
        for (const rev of findReverseImportTests(rel, pkgDir, realRoot, testIndexCache)) { addJs(pkgDir, rev); mapped += 1; }
      }
    }
    if (mapped === 0 && !EXEMPT(rel)) unmappedSources.push(rel);
  }

  const typecheckCommands = [...tsTypecheckPkgs].sort().map((d) => {
    const r = path.relative(realRoot, d).split(path.sep).join('/') || '.';
    return r === '.' ? 'npm run typecheck' : `npm --prefix ${JSON.stringify(r)} run typecheck`;
  });
  const matchedTests = [...matchedSet].sort();
  const harnessMatched = new Set(harnessHit?.matchedFiles || []);
  const uncovered = unmappedSources.filter((f) => !harnessMatched.has(f));
  const domainFallback = harnessHit?.commands || [];
  if ((!matchedTests.length && !domainFallback.length) || uncovered.length > 0) {
    return {
      commands: [...new Set([...typecheckCommands, ...discoverPackageVerifyCommands(realRoot, baseRef, { files: changed })])],
      matchedTests, unmappedSources: uncovered, fallbackToFull: true,
    };
  }
  const commands = [
    ...typecheckCommands,
    ...domainFallback,
    ...formatNarrowCommands(realRoot, { jsByPkg, pyTests, goPkgs, getPkg }),
    ...(harnessCfg?.verify?.invariants || []),
  ];
  return { commands: [...new Set(commands)], matchedTests, unmappedSources: [], fallbackToFull: false };
}

export function discoverPackageVerifyCommands(rootDir, baseRef, { files = null } = {}) {
  const changed = Array.isArray(files) && files.length > 0
    ? files
    : ((runGit(rootDir, ['diff', '--name-only', `${baseRef}...HEAD`]).stdout || '').split(/\r?\n/).filter(Boolean));
  if (!changed.length) return [];
  const realRoot = realOrResolved(rootDir);
  const harnessCfg = loadHarnessConfig(realRoot);
  if (harnessCfg?.verify?.full?.length) return [...new Set(harnessCfg.verify.full)];

  const pkgDirs = new Set();
  const nearestPkgDir = new Map();
  for (const rel of changed) {
    nearestPkgDir.set(rel, walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (d) => {
      if (!fs.existsSync(path.join(d, 'package.json'))) return false;
      pkgDirs.add(d);
      return true;
    }));
  }
  const cmds = [];
  const usable = new Set();
  for (const dir of [...pkgDirs].sort()) {
    const testScript = readPkgJson(dir)?.scripts?.test;
    if (typeof testScript === 'string' && testScript.trim() && !/no test specified/i.test(testScript)) {
      const relDir = path.relative(realRoot, dir) || '.';
      cmds.push(relDir === '.' ? 'npm test' : `npm --prefix ${JSON.stringify(relDir)} test`);
      usable.add(dir);
    }
  }
  const runAllScripts = new Set();
  for (const rel of changed.filter((f) => !nearestPkgDir.get(f) || !usable.has(nearestPkgDir.get(f)))) {
    walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (dir) => {
      let hit = false;
      for (const td of ['test', 'tests']) {
        const cand = path.join(dir, td, 'run-all.sh');
        if (fs.existsSync(cand)) { runAllScripts.add(path.relative(realRoot, cand).split(path.sep).join('/')); hit = true; }
      }
      return hit;
    });
  }
  for (const relScript of [...runAllScripts].sort()) cmds.push(`bash ${shellArg(relScript)}`);

  if (!cmds.length) {
    const readIf = (rel) => { try { return fs.readFileSync(path.join(realRoot, rel), 'utf8'); } catch { return null; } };
    const makefile = readIf('Makefile');
    if (makefile && /^test\s*:/m.test(makefile)) cmds.push('make test');
    else if (fs.existsSync(path.join(realRoot, 'Cargo.toml'))) cmds.push('cargo test');
    else if (fs.existsSync(path.join(realRoot, 'go.mod'))) cmds.push('go test ./...');
    else if (fs.existsSync(path.join(realRoot, 'pytest.ini')) || /\[tool\.pytest|pytest/i.test(readIf('pyproject.toml') || '')) cmds.push('pytest -q');
  }
  return cmds;
}
