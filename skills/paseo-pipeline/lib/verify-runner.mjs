// Shared deterministic command runner for worker-check, merge-task, tier2-verify, and acceptance-run.
// Runs under `set -o pipefail`, checks worktree cleanliness before/after, and detects missing dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runGit } from './git.mjs';
import { realOrResolved, isTestPath, FIXTURE_DIR, isEphemeralScratch, EXEMPT } from './paths.mjs';
import { missingDependency, dependencyMessage } from './toolchain.mjs';
import { verifyLegs } from './tasks.mjs';
import { proveVerifyCommand } from './verify-policy.mjs';
import { loadHarnessConfig, matchHarnessDomains } from './harness-config.mjs';

const VAL_TOK = `(?:"[^"]+"|'[^']+'|\\S+)`;
const CWD_OPT_RE = new RegExp(`(?:^|\\s)(?:--prefix|-C|--dir|--cwd)(?:=${VAL_TOK}|\\s+${VAL_TOK})(?=\\s|$)`, 'g');
const NAMESPACED_TEST_LEG = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:npm|pnpm|yarn|bun)\s+(?:--\S+(?:=\S+)?\s+)*(?:run(?:-script)?\s+)?(?:--\S+(?:=\S+)?\s+)*[A-Za-z0-9._-]+:test(?=\s|$)/i;
const NARROW_TEST_FILTER = /(?:^|\s)(?:-t|-g|-k|--grep|--test-name-pattern|--testNamePattern)(?:=|\s|$)|(?:^|\s)--\s+(?!-)\S/i;
const RUN_ALL_LEG = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:bash|sh)\s+)?(?:\.\/)?(?:[\w.-]+\/)*run-all\.sh(?:\s|$)/i;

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

export function isBroadVerifyCommand(command) {
  return verifyLegs(command).some(isBroadVerifyLeg);
}

export function worktreeFingerprint(cwd) {
  const res = runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']);
  if (res.status !== 0) return null;
  return res.stdout;
}

export function runShell(command, { cwd = process.cwd(), timeout = 120_000, capture = true, streamToStdout = false, maxBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    if (process.env.NODE_TEST_CONTEXT && !childEnv.PIPELINE_TELEMETRY_FILE && !childEnv.PIPELINE_TELEMETRY) {
      childEnv.PIPELINE_TELEMETRY = 'off';
    }
    const child = spawn('/bin/bash', ['-c', `set -o pipefail; ${command}`], {
      cwd,
      env: childEnv,
      detached: true,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let overflow = false;
    let error = null;

    const killTree = (sig = 'SIGKILL') => {
      try { process.kill(-child.pid, sig); } catch {
        try { child.kill(sig); } catch {}
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 2000).unref();
    }, timeout);

    if (capture) {
      const append = (which, chunk) => {
        if (streamToStdout && Buffer.byteLength(stdout) + Buffer.byteLength(stderr) <= maxBytes) {
          process.stdout.write(chunk);
        }
        if (which === 'stdout') stdout += chunk;
        else stderr += chunk;
        if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxBytes) {
          overflow = true;
          killTree('SIGKILL');
        }
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => append('stdout', chunk));
      child.stderr.on('data', (chunk) => append('stderr', chunk));
    }

    child.on('error', (err) => { error = err.message; });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      const output = `${stdout}${stderr}`;
      const missing = status !== 0 ? missingDependency(output, cwd) : null;
      resolve({
        status,
        signal,
        timedOut,
        overflow,
        error,
        stdout: stdout.slice(0, maxBytes),
        stderr: stderr.slice(0, maxBytes),
        output,
        missingDependency: missing,
        missingMessage: missing ? dependencyMessage(missing, cwd) : null,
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
    const vjSummary = raw.match(/Tests:\s*(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+skipped,\s*)?(\d+)\s+passed,\s*(\d+)\s+total/i)
      || raw.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(?:(\d+)\s+skipped\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/i);
    if (vjSummary) {
      framework = 'vitest/jest';
      failed = Number(vjSummary[1] ?? 0);
      skipped = Number(vjSummary[2] ?? 0);
      passed = Number(vjSummary[3] ?? 0);
      total = Number(vjSummary[4] ?? (passed + failed + skipped));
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
      if (!seen.has(key)) {
        seen.add(key);
        scenHits.push({ scen: sc[1], testName });
      }
    }
  }
  return { framework, total, passed, failed, skipped, todo, empty: total === 0, scenHits };
}

const FAILURE_DIGEST_RE = /(?:✖|✗|\bFAIL(?:ED)?\b|AssertionError|TypeError|ReferenceError|SyntaxError|\bError:|error TS\d+|---\s*FAIL:|Traceback|panic:)/i;

function truncateUtf8Line(line, budgetBytes) {
  if (budgetBytes <= 0) return '';
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= budgetBytes) return line;
  const suffix = budgetBytes > 12 ? '...' : '';
  const cut = Math.max(1, budgetBytes - Buffer.byteLength(suffix, 'utf8'));
  return `${buf.subarray(0, cut).toString('utf8').replace(/\uFFFD+$/, '')}${suffix}`;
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
    const sepBytes = kept.length ? 1 : 0;
    const cost = Buffer.byteLength(cleaned, 'utf8') + sepBytes;
    if (kept.length >= maxLines) return false;
    if (usedBytes + cost > maxBytes) {
      const rem = maxBytes - usedBytes - sepBytes;
      if (rem > 0 && (kept.length === 0 || rem >= 64)) {
        const clipped = truncateUtf8Line(cleaned, rem);
        if (clipped && !seen.has(clipped)) {
          seen.add(clipped);
          kept.push(clipped);
          usedBytes += Buffer.byteLength(clipped, 'utf8') + sepBytes;
        }
      }
      return false;
    }
    seen.add(cleaned);
    kept.push(cleaned);
    usedBytes += cost;
    return true;
  };

  for (let i = 0; i < lines.length; i += 1) {
    if (!FAILURE_DIGEST_RE.test(lines[i])) continue;
    if (!tryPush(lines[i])) break;
    const next = lines[i + 1];
    if (typeof next === 'string' && next.trim() && !/^\s*(?:✔|✓|PASS\b|---\s*PASS:)/.test(next) && !FAILURE_DIGEST_RE.test(next)) {
      if (!tryPush(next)) break;
    }
  }

  if (!kept.length) {
    for (const tailLine of lines.filter((l) => l.trim()).slice(-5)) {
      if (!tryPush(tailLine)) break;
    }
  }
  return kept.join('\n');
}

export async function runVerifyCommand(command, { cwd = process.cwd(), timeout = 120_000, streamToStdout = false, checkDirty = true } = {}) {
  const before = checkDirty ? worktreeFingerprint(cwd) : null;
  const startedAt = Date.now();
  const res = await runShell(command, { cwd, timeout, capture: true, streamToStdout });
  const durationMs = Date.now() - startedAt;
  const after = checkDirty ? worktreeFingerprint(cwd) : null;
  const dirtyChanged = checkDirty && before !== null && after !== null && after !== before;
  const testSummary = parseTestOutput(res.output);
  const ok = !res.error && res.status === 0 && !res.signal && !res.timedOut && !res.overflow && !dirtyChanged;
  return {
    ...res,
    durationMs,
    dirtyChanged,
    testSummary,
    ok,
  };
}

function walkAncestors(startDir, rootDir, visit) {
  let dir = startDir;
  while (dir === rootDir || dir.startsWith(`${rootDir}${path.sep}`)) {
    if (visit(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function shellArg(p) {
  return /^[A-Za-z0-9._/-]+$/.test(p) ? p : JSON.stringify(p);
}

function readPkgJson(pkgDir) {
  try { return JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')); } catch { return null; }
}

function detectJsRunner(pkg) {
  const script = String(pkg?.scripts?.test || '');
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  if ('vitest' in deps || /\bvitest\b/i.test(script)) return 'vitest';
  if ('jest' in deps || /\bjest\b/i.test(script)) return 'jest';
  return 'node';
}

/**
 * Extract leading env vars (e.g. `MOCK_MODE=true NODE_ENV=test`) and node --test runner flags
 * (e.g. `--import tsx`) from package.json `scripts.test` so narrow node:test runs match repo runtime.
 */
export function extractNodeTestPrefix(pkg) {
  const script = String(pkg?.scripts?.test || '');
  const segs = script.split(/\s*(?:&&|;)\s*/);
  const testSeg = segs.find((s) => /\bnode\b[^\n]*--test\b/.test(s));
  if (!testSeg) return 'node --test';
  const m = testSeg.trim().match(/^((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)*)node\s+((?:(?!--test\b)[^\s]+\s+)*)--test((?:\s+(?:--(?:import|loader|require|experimental-[a-z-]+|test-reporter)(?:=\S+|\s+\S+)|-[rC]\s+\S+))*)/);
  if (!m) return 'node --test';
  const envPrefix = (m[1] || '').trim();
  const preFlags = (m[2] || '').replace(/\s+/g, ' ').trim();
  const postFlags = (m[3] || '').replace(/\s+/g, ' ').trim();
  const flags = [preFlags, postFlags].filter(Boolean).join(' ');
  const candidate = [envPrefix, 'node --test', flags].filter(Boolean).join(' ');
  if (proveVerifyCommand(`${candidate} test/probe.test.mjs`).ok) return candidate;
  return envPrefix ? `${envPrefix} node --test` : 'node --test';
}

export function buildNarrowTestCommandsForFiles(rootDir, testFiles) {
  const realRoot = realOrResolved(rootDir);
  const pkgCache = new Map();
  const getPkg = (dir) => {
    if (!pkgCache.has(dir)) pkgCache.set(dir, readPkgJson(dir));
    return pkgCache.get(dir);
  };
  const nearestPkgDirFor = (rel) => walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (dir) => fs.existsSync(path.join(dir, 'package.json'))) || realRoot;

  const jsByPkg = new Map();
  const pyTests = new Set();
  const goPkgs = new Set();
  for (const raw of testFiles || []) {
    const rel = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || !RUNNABLE_TEST_FILE_RE.test(rel)) continue;
    if (!fs.existsSync(path.resolve(realRoot, rel))) continue;
    if (rel.endsWith('.py')) pyTests.add(rel);
    else if (rel.endsWith('_test.go')) {
      const d = path.posix.dirname(rel);
      goPkgs.add(d === '.' ? '.' : `./${d}`);
    } else {
      const pkgDir = nearestPkgDirFor(rel);
      if (!jsByPkg.has(pkgDir)) jsByPkg.set(pkgDir, new Set());
      jsByPkg.get(pkgDir).add(rel);
    }
  }
  const commands = [];
  for (const pkgDir of [...jsByPkg.keys()].sort()) {
    const pkg = getPkg(pkgDir);
    const runner = detectJsRunner(pkg);
    const relPkg = path.relative(realRoot, pkgDir).split(path.sep).join('/') || '.';
    const filesForPkg = [...jsByPkg.get(pkgDir)].sort();
    const relFiles = filesForPkg.map((f) => (relPkg === '.' ? f : path.posix.relative(relPkg, f)));
    const fileArgs = relFiles.map(shellArg).join(' ');
    if (runner === 'vitest') {
      commands.push(relPkg === '.' ? `npx vitest run ${fileArgs}` : `npx --prefix ${JSON.stringify(relPkg)} vitest run ${fileArgs}`);
    } else if (runner === 'jest') {
      commands.push(relPkg === '.' ? `npx jest ${fileArgs}` : `npx --prefix ${JSON.stringify(relPkg)} jest ${fileArgs}`);
    } else {
      const nodePrefix = extractNodeTestPrefix(pkg);
      commands.push(`${nodePrefix} ${filesForPkg.map(shellArg).join(' ')}`);
    }
  }
  if (pyTests.size) commands.push(`pytest -q ${[...pyTests].sort().map(shellArg).join(' ')}`);
  if (goPkgs.size) commands.push(`go test ${[...goPkgs].sort().map(shellArg).join(' ')}`);
  return commands;
}

function listPackageTestFiles(pkgDir, realRoot) {
  const found = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', 'fixtures']);
  const roots = ['test', 'tests', '__tests__', 'src'].map((d) => path.join(pkgDir, d)).filter((d) => fs.existsSync(d));
  const walk = (dir, depth = 0) => {
    if (depth > 5 || found.length >= 250) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile()) {
        const rel = path.relative(realRoot, full).split(path.sep).join('/');
        if (RUNNABLE_TEST_FILE_RE.test(rel) && !FIXTURE_DIR.test(rel)) found.push({ rel, full });
      }
    }
  };
  for (const r of roots) walk(r);
  return found;
}

function findReverseImportTests(relSource, pkgDir, realRoot, testIndexCache) {
  if (!testIndexCache.has(pkgDir)) {
    const entries = listPackageTestFiles(pkgDir, realRoot).map(({ rel, full }) => {
      let head = '';
      try {
        const fd = fs.openSync(full, 'r');
        const buf = Buffer.alloc(6144);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        head = buf.subarray(0, n).toString('utf8');
      } catch {}
      return { rel, head };
    });
    testIndexCache.set(pkgDir, entries);
  }
  const baseName = path.posix.basename(relSource);
  const ext = path.posix.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);
  if (!stem || stem === 'index' || stem.length < 3) return [];
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const importRe = new RegExp(`(?:from|import|require)\\s*\\(?\\s*['"][^'"]*(?:^|/)${escaped}(?:\\.[a-z]+)?['"]`, 'm');
  const hits = [];
  for (const entry of testIndexCache.get(pkgDir)) {
    if (importRe.test(entry.head)) hits.push(entry.rel);
    if (hits.length >= 8) break;
  }
  return hits;
}

const RUNNABLE_TEST_FILE_RE = /\.(?:test|spec|e2e)\.(?:[cm]?[jt]sx?)$|(?:^|\/)test_[^/]*\.py$|(?:^|\/)[^/]+_test\.py$|(?:^|\/)[^/]+_test\.go$/i;

export function discoverIncrementalVerifyCommands(rootDir, baseRef, { files = null, workingTree = false } = {}) {
  const realRoot = realOrResolved(rootDir);
  const changedSet = new Set();
  const addLines = (stdout) => {
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const clean = line.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (clean && !isEphemeralScratch(clean)) changedSet.add(clean);
    }
  };
  if (Array.isArray(files) && files.length > 0) {
    for (const f of files) {
      const clean = String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (clean && !isEphemeralScratch(clean)) changedSet.add(clean);
    }
  } else {
    const baseDiff = runGit(realRoot, ['diff', '--name-only', `${baseRef}...HEAD`]);
    if (baseDiff.status === 0) addLines(baseDiff.stdout);
    if (workingTree) {
      for (const gitArgs of [['diff', '--name-only'], ['diff', '--cached', '--name-only'], ['ls-files', '--others', '--exclude-standard']]) {
        const res = runGit(realRoot, gitArgs);
        if (res.status === 0) addLines(res.stdout);
      }
    }
  }
  const changed = [...changedSet];
  if (!changed.length) return { commands: [], matchedTests: [], fallbackToFull: false };

  const harnessCfg = loadHarnessConfig(realRoot);
  const harnessDomainHit = harnessCfg ? matchHarnessDomains(harnessCfg, changed.filter((f) => !EXEMPT(f))) : null;
  if (harnessDomainHit && harnessDomainHit.commands.length > 0 && harnessDomainHit.unmatchedFiles.length === 0) {
    const cmds = [
      ...(harnessCfg.verify.fast || []),
      ...harnessDomainHit.commands,
      ...(harnessCfg.verify.invariants || []),
    ];
    return {
      commands: [...new Set(cmds)],
      matchedTests: harnessDomainHit.matchedFiles,
      unmappedSources: [],
      fallbackToFull: false,
      harnessDomainMatched: true,
    };
  }

  const pkgCache = new Map();
  const testIndexCache = new Map();
  const getPkg = (dir) => {
    if (!pkgCache.has(dir)) pkgCache.set(dir, readPkgJson(dir));
    return pkgCache.get(dir);
  };
  const nearestPkgDirFor = (rel) => walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (dir) => fs.existsSync(path.join(dir, 'package.json'))) || realRoot;

  const jsByPkg = new Map();
  const pyTests = new Set();
  const goPkgs = new Set();
  const tsTypecheckPkgs = new Set();
  const matchedSet = new Set();
  const unmappedSources = [];

  const addJsMatch = (pkgDir, relTest) => {
    matchedSet.add(relTest);
    if (!jsByPkg.has(pkgDir)) jsByPkg.set(pkgDir, new Set());
    jsByPkg.get(pkgDir).add(relTest);
  };
  const existsRel = (relPath) => {
    const norm = relPath.replace(/^\/+/, '');
    return norm && fs.existsSync(path.resolve(realRoot, norm));
  };

  for (const rel of changed) {
    const pkgDir = nearestPkgDirFor(rel);
    if (/\.[cm]?tsx?$/.test(rel)) {
      const pkg = getPkg(pkgDir);
      if (typeof pkg?.scripts?.typecheck === 'string' && pkg.scripts.typecheck.trim()) tsTypecheckPkgs.add(pkgDir);
    }
    if (isTestPath(rel) && !FIXTURE_DIR.test(rel) && RUNNABLE_TEST_FILE_RE.test(rel) && existsRel(rel)) {
      matchedSet.add(rel);
      if (rel.endsWith('.py')) pyTests.add(rel);
      else if (rel.endsWith('_test.go')) {
        const d = path.posix.dirname(rel);
        goPkgs.add(d === '.' ? '.' : `./${d}`);
      } else {
        addJsMatch(pkgDir, rel);
      }
      continue;
    }

    const dirRel = path.posix.dirname(rel);
    const dirPrefix = dirRel === '.' ? '' : `${dirRel}/`;
    const baseName = path.posix.basename(rel);
    const ext = path.posix.extname(baseName);
    const stem = baseName.slice(0, baseName.length - ext.length);
    let mappedForFile = 0;

    if (stem && ext === '.py') {
      const cands = [`${dirPrefix}test_${stem}.py`, `${dirPrefix}${stem}_test.py`];
      walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (anc) => {
        const ancRel = path.relative(realRoot, anc).split(path.sep).join('/');
        const pfx = ancRel ? `${ancRel}/` : '';
        cands.push(`${pfx}tests/test_${stem}.py`, `${pfx}test/test_${stem}.py`);
        return false;
      });
      for (const c of cands) {
        if (existsRel(c)) { matchedSet.add(c); pyTests.add(c); mappedForFile += 1; }
      }
    } else if (stem && ext === '.go') {
      const absDir = path.dirname(path.resolve(realRoot, rel));
      try {
        if (fs.readdirSync(absDir).some((n) => n.endsWith('_test.go'))) {
          const pkgSpec = dirRel === '.' ? '.' : `./${dirRel}`;
          matchedSet.add(pkgSpec);
          goPkgs.add(pkgSpec);
          mappedForFile += 1;
        }
      } catch {}
    } else if (stem && /^\.[cm]?[jt]sx?$/.test(ext)) {
      const testExts = [...new Set([ext, '.mjs', '.js', '.ts', '.tsx', '.jsx'])];
      const candidates = [];
      for (const te of testExts) {
        candidates.push(`${dirPrefix}${stem}.test${te}`, `${dirPrefix}${stem}.spec${te}`);
        candidates.push(`${dirPrefix}__tests__/${stem}.test${te}`, `${dirPrefix}__tests__/${stem}.spec${te}`);
      }
      walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (anc) => {
        const ancRel = path.relative(realRoot, anc).split(path.sep).join('/');
        const pfx = ancRel ? `${ancRel}/` : '';
        const relInAnc = ancRel ? (rel.startsWith(`${ancRel}/`) ? rel.slice(ancRel.length + 1) : '') : rel;
        const stripped = relInAnc.replace(/^(?:src|lib|hooks|app)\//, '').replace(/\.[^.]+$/, '');
        for (const te of testExts) {
          candidates.push(`${pfx}test/${stem}.test${te}`, `${pfx}tests/${stem}.test${te}`);
          candidates.push(`${pfx}test/${stem}.spec${te}`, `${pfx}tests/${stem}.spec${te}`);
          if (stripped && stripped !== stem) {
            candidates.push(`${pfx}test/${stripped}.test${te}`, `${pfx}tests/${stripped}.test${te}`);
          }
        }
        return false;
      });
      for (const c of new Set(candidates)) {
        if (existsRel(c)) { addJsMatch(pkgDir, c); mappedForFile += 1; }
      }
      if (mappedForFile === 0 && !EXEMPT(rel)) {
        for (const revTest of findReverseImportTests(rel, pkgDir, realRoot, testIndexCache)) {
          addJsMatch(pkgDir, revTest);
          mappedForFile += 1;
        }
      }
    }

    if (mappedForFile === 0 && !EXEMPT(rel)) {
      unmappedSources.push(rel);
    }
  }

  const typecheckCommands = [];
  for (const pkgDir of [...tsTypecheckPkgs].sort()) {
    const relPkg = path.relative(realRoot, pkgDir).split(path.sep).join('/') || '.';
    typecheckCommands.push(relPkg === '.' ? 'npm run typecheck' : `npm --prefix ${JSON.stringify(relPkg)} run typecheck`);
  }

  const matchedTests = [...matchedSet].sort();
  const harnessMatchedSet = new Set(harnessDomainHit?.matchedFiles || []);
  const uncoveredSources = unmappedSources.filter((f) => !harnessMatchedSet.has(f));
  const domainFallbackCmds = harnessDomainHit?.commands || [];
  if ((!matchedTests.length && !domainFallbackCmds.length) || uncoveredSources.length > 0) {
    const fullCmds = discoverPackageVerifyCommands(realRoot, baseRef, { files: changed });
    return {
      commands: [...new Set([...typecheckCommands, ...fullCmds])],
      matchedTests,
      unmappedSources: uncoveredSources,
      fallbackToFull: true,
    };
  }

  const commands = [...typecheckCommands, ...domainFallbackCmds, ...buildNarrowTestCommandsForFiles(realRoot, matchedTests)];
  if (goPkgs.size) commands.push(`go test ${[...goPkgs].sort().map(shellArg).join(' ')}`);
  if (harnessCfg?.verify?.invariants?.length) commands.push(...harnessCfg.verify.invariants);
  return { commands: [...new Set(commands)], matchedTests, unmappedSources: [], fallbackToFull: false };
}

export function discoverPackageVerifyCommands(rootDir, baseRef, { files = null } = {}) {
  let changed = [];
  if (Array.isArray(files) && files.length > 0) {
    changed = files;
  } else {
    const diffRes = runGit(rootDir, ['diff', '--name-only', `${baseRef}...HEAD`]);
    changed = diffRes.status === 0 ? diffRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  }
  if (!changed.length) return [];
  const realRoot = realOrResolved(rootDir);
  const harnessCfg = loadHarnessConfig(realRoot);
  if (harnessCfg?.verify?.full?.length) {
    return [...new Set(harnessCfg.verify.full)];
  }
  const pkgDirs = new Set();
  const nearestPkgDir = new Map();
  for (const rel of changed) {
    const matchedPkgDir = walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (dir) => {
      if (!fs.existsSync(path.join(dir, 'package.json'))) return false;
      pkgDirs.add(dir);
      return true;
    });
    nearestPkgDir.set(rel, matchedPkgDir);
  }
  const cmds = [];
  const usablePkgDirs = new Set();
  for (const dir of [...pkgDirs].sort()) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const testScript = pkg?.scripts?.test;
      if (typeof testScript === 'string' && testScript.trim() && !/no test specified/i.test(testScript)) {
        const relDir = path.relative(realRoot, dir) || '.';
        cmds.push(relDir === '.' ? 'npm test' : `npm --prefix ${JSON.stringify(relDir)} test`);
        usablePkgDirs.add(dir);
      }
    } catch {}
  }

  // Layer A fallback: discover ancestor test/run-all.sh or tests/run-all.sh for files without a usable package.json test script.
  const filesNeedingFallback = changed.filter((rel) => {
    const pkgDir = nearestPkgDir.get(rel);
    return !pkgDir || !usablePkgDirs.has(pkgDir);
  });
  const runAllScripts = new Set();
  for (const rel of filesNeedingFallback) {
    walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (dir) => {
      let matched = false;
      for (const testDir of ['test', 'tests']) {
        const candidate = path.join(dir, testDir, 'run-all.sh');
        if (fs.existsSync(candidate)) {
          runAllScripts.add(path.relative(realRoot, candidate).split(path.sep).join('/'));
          matched = true;
        }
      }
      return matched;
    });
  }
  for (const relScript of [...runAllScripts].sort()) {
    const arg = /^[A-Za-z0-9._/-]+$/.test(relScript) ? relScript : JSON.stringify(relScript);
    cmds.push(`bash ${arg}`);
  }

  // Layer B fallback: non-JS root test runners only when neither package.json nor run-all.sh yielded any command.
  if (cmds.length === 0) {
    const readIf = (rel) => { try { return fs.readFileSync(path.join(realRoot, rel), 'utf8'); } catch { return null; } };
    const makefile = readIf('Makefile');
    if (makefile && /^test\s*:/m.test(makefile)) cmds.push('make test');
    else if (fs.existsSync(path.join(realRoot, 'Cargo.toml'))) cmds.push('cargo test');
    else if (fs.existsSync(path.join(realRoot, 'go.mod'))) cmds.push('go test ./...');
    else {
      const pyproject = readIf('pyproject.toml');
      if (fs.existsSync(path.join(realRoot, 'pytest.ini')) || (pyproject && /\[tool\.pytest|pytest/i.test(pyproject))) {
        cmds.push('pytest -q');
      }
    }
  }

  return cmds;
}
