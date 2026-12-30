// Deterministic command runner & incremental test discovery for Tier 2 micro-slices.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { runGit } from './git.mjs';
import { realOrResolved, isTestPath, FIXTURE_DIR, isEphemeralScratch, filterDirtyPorcelain, EXEMPT } from './paths.mjs';
import { readJsonObject, normalizeRelPath } from './hook-core.mjs';
import { missingDependency, dependencyMessage } from './toolchain.mjs';
import { loadHarnessConfig, matchHarnessDomains } from './harness-config.mjs';

const RUNNABLE_TEST_RE = /\.(?:test|spec|e2e)\.(?:[cm]?[jt]sx?)$|(?:^|\/)test_[^/]*\.py$|(?:^|\/)[^/]+_test\.py$|(?:^|\/)[^/]+_test\.go$/i;
const FAILURE_DIGEST_RE = /(?:✖|✗|\bFAIL(?:ED)?\b|AssertionError|TypeError|ReferenceError|SyntaxError|\bError:|error TS\d+|---\s*FAIL:|Traceback|panic:)/i;
const FLAG_VAL = '(?:"[^"]*"|\'[^\']*\'|[^\\s;&|]+)';
const CLI_FLAG = `(?:(?:--(?:prefix|filter|cwd|workspace)|-C)(?:=${FLAG_VAL}|\\s+${FLAG_VAL})|--\\S+(?:=\\S+)?)\\s+`;
const VERIFY_ENTRY_RE = new RegExp(`^(?:(?:[A-Za-z_]\\w*=(?:"[^"]*"|'[^']*'|[^\\s;&|]+)\\s+)*)(?:(?:npx|pnpx|bunx)\\s+(?:${CLI_FLAG})*)?(?:(?:npm|pnpm|yarn|bun)\\s+(?:${CLI_FLAG})*(?:test|run(?:-script)?\\s+\\S*(?:test|check|verify|lint|typecheck|build|spec|e2e)\\S*|exec\\s+\\S*(?:vitest|jest|mocha|tsc|eslint|playwright|cypress)\\S*)|node\\s+(?:[^\\n;&|]*?(?:--test\\b|--check\\b)|[^\\n;&|]*?(?:test|spec|check|verify|audit|lint|pipeline-run|tier2-verify)\\S*\\.m?js\\b)|(?:vitest|jest|mocha|ava|tap|uvu|playwright|cypress|tsc|eslint|biome|oxlint|ruff|mypy|flake8|pytest|unittest|go\\s+(?:test|vet|build)|cargo\\s+(?:test|check|clippy)|make\\s+(?:test|check|verify|lint)|python3?\\s+-m\\s+(?:pytest|unittest|mypy|ruff|py_compile)|(?:bash|sh)\\s+\\S*(?:run-all|test|verify|check|install)\\S*\\.sh|(?:\\.\\/|\\S+\\/)\\S*(?:test|spec|verify|check)\\S*))\\b`, 'i');
const UNSAFE_CHAIN_RE = /[\r\n;]|\|\||(?<![&>])&(?![&>])/;
const BROAD_VERIFY_RE = /^(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)|(?:bash|sh)\s+\S*run-all\.sh(?:\s|$)|pytest(?:\s+-q)?$|go\s+test\s+\.\/\.\.\.$|cargo\s+test$|make\s+test$)/i;
const STATIC_VERIFY_RE = /(?:^|\s)(?:npm|pnpm|yarn|bun)\s+(?:--prefix\s+\S+\s+)?(?:run\s+)?(?:typecheck|lint|check)\b|(?:^|\s)(?:tsc\s+--noEmit|eslint|biome|oxlint|ruff\s+check|mypy|flake8|node\s+--check|go\s+vet)\b/i;

export function proveVerifyCommand(raw) {
  const command = String(raw || '').replace(/^`(.+)`$/, '$1').trim();
  if (!command) return { ok: false, command, reason: 'empty Verify command' };
  if (UNSAFE_CHAIN_RE.test(command)) return { ok: false, command, reason: 'Verify must not use newlines, `;`, `||`, or background `&` that can mask failure status' };
  const segs = command.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
  if (!segs.length || !segs.some((s) => VERIFY_ENTRY_RE.test(s))) {
    return { ok: false, command, reason: 'no recognized test/lint/typecheck/build verification entry point' };
  }
  return { ok: true, command };
}

export const isBroadVerifyCommand = (command) => BROAD_VERIFY_RE.test(String(command || '').trim());
export const isStaticVerifyCommand = (command) => STATIC_VERIFY_RE.test(String(command || '').trim());

export function worktreeFingerprint(cwd, { ephemeralPaths = [] } = {}) {
  const res = runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']);
  if (res.status !== 0) return null;
  return Array.isArray(ephemeralPaths) && ephemeralPaths.length ? filterDirtyPorcelain(res.stdout, { ephemeralPaths }).dirtyText : res.stdout;
}

export const DEFAULT_MAX_RSS_MB = 4096;
export const DEFAULT_RSS_POLL_MS = 1000;

export function sampleProcessGroupRssMB(pgid) {
  return new Promise((resolve) => {
    if (!pgid || process.platform === 'win32') return resolve(0);
    execFile('ps', ['-axo', 'pgid=,rss='], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(0);
      let totalKB = 0;
      const target = Number(pgid);
      for (const line of String(stdout).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 2 && Number(parts[0]) === target) {
          const kb = Number(parts[1]);
          if (Number.isFinite(kb) && kb > 0) totalKB += kb;
        }
      }
      resolve(totalKB / 1024);
    });
  });
}

export function runShell(command, { cwd = process.cwd(), timeout = 120_000, capture = true, streamToStdout = false, maxBytes = 1024 * 1024, extraEnv = null, maxRssMB = DEFAULT_MAX_RSS_MB, rssPollMs = DEFAULT_RSS_POLL_MS } = {}) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) };
    if (childEnv.NODE_TEST_CONTEXT) {
      // Force telemetry off whenever NODE_TEST_CONTEXT is present without an explicit PIPELINE_TELEMETRY_FILE,
      // even if PIPELINE_TELEMETRY=1 was passed; strip NODE_TEST_CONTEXT so nested node --test exit codes remain accurate.
      if (!String(childEnv.PIPELINE_TELEMETRY_FILE || '').trim()) childEnv.PIPELINE_TELEMETRY = '0';
      delete childEnv.NODE_TEST_CONTEXT;
    }
    const child = spawn('/bin/bash', ['-c', `set -o pipefail; ${command}`], { cwd, env: childEnv, detached: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    const [outChunks, errChunks] = [[], []];
    let [totalBytes, timedOut, overflow, memoryExceeded, maxRssSeenMB, error] = [0, false, false, false, 0, null];
    let [closed, pollingRss, terminatedBySignal] = [false, false, null];
    const killTree = (sig = 'SIGKILL') => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} } };
    const forwardSignals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    const onParentSignal = (sig) => {
      if (closed || terminatedBySignal) return;
      terminatedBySignal = sig;
      killTree('SIGKILL');
      try { process.kill(process.pid, sig); } catch {}
    };
    const signalHandlers = forwardSignals.map((sig) => {
      const handler = () => onParentSignal(sig);
      process.once(sig, handler);
      return [sig, handler];
    });
    const cleanupSignals = () => {
      for (const [sig, handler] of signalHandlers) process.removeListener(sig, handler);
    };
    const timer = setTimeout(() => { timedOut = true; killTree('SIGTERM'); setTimeout(() => killTree('SIGKILL'), 2000).unref(); }, timeout);
    const rssLimit = Number(maxRssMB);
    const pollInterval = Number(rssPollMs);
    const rssTimer = (Number.isFinite(rssLimit) && rssLimit > 0 && Number.isFinite(pollInterval) && pollInterval > 0 && process.platform !== 'win32' && child.pid)
      ? setInterval(async () => {
        if (closed || pollingRss || memoryExceeded) return;
        pollingRss = true;
        try {
          const rssMB = await sampleProcessGroupRssMB(child.pid);
          if (closed) return;
          if (rssMB > maxRssSeenMB) maxRssSeenMB = rssMB;
          if (rssMB > rssLimit) {
            memoryExceeded = true;
            clearInterval(rssTimer);
            killTree('SIGKILL');
          }
        } finally {
          pollingRss = false;
        }
      }, pollInterval)
      : null;
    if (rssTimer) rssTimer.unref();

    if (capture) {
      const append = (chunks, buf) => {
        if (streamToStdout && totalBytes <= maxBytes) process.stdout.write(buf);
        chunks.push(buf); totalBytes += buf.length;
        if (totalBytes > maxBytes) { overflow = true; killTree('SIGKILL'); }
      };
      child.stdout.on('data', (c) => append(outChunks, c));
      child.stderr.on('data', (c) => append(errChunks, c));
    }
    child.on('error', (err) => { error = err.message; });
    child.on('close', (status, signal) => {
      closed = true;
      cleanupSignals();
      clearTimeout(timer);
      if (rssTimer) clearInterval(rssTimer);
      const roundedRssMB = Math.round(maxRssSeenMB);
      const rssNote = memoryExceeded ? `\n[verify-runner] FAILED(RESOURCE_LIMIT): process group RSS ${roundedRssMB} MB exceeded limit ${rssLimit} MB; sent SIGKILL\n` : '';
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = `${Buffer.concat(errChunks).toString('utf8')}${rssNote}`;
      const output = `${stdout}${stderr}`;
      const missing = status !== 0 ? missingDependency(output, cwd) : null;
      resolve({ status, signal, timedOut, overflow, memoryExceeded, maxRssMB: roundedRssMB, error, stdout: stdout.slice(0, maxBytes), stderr: stderr.slice(0, maxBytes), output, missingDependency: missing, missingMessage: missing ? dependencyMessage(missing, cwd) : null });
    });
  });
}

export function parseTestOutput(output) {
  const raw = String(output || '');
  if (!raw.trim()) return null;
  const num = (re) => Number(raw.match(re)?.[1] ?? 0);
  const nt = raw.match(/^(?:ℹ\s*|#\s+)tests\s+(\d+)\s*$/m);
  if (nt) {
    const total = Number(nt[1]);
    return { framework: 'node:test', total, passed: num(/^(?:ℹ\s*|#\s+)pass\s+(\d+)\s*$/m), failed: num(/^(?:ℹ\s*|#\s+)fail\s+(\d+)\s*$/m), skipped: num(/^(?:ℹ\s*|#\s+)skipped\s+(\d+)\s*$/m), todo: num(/^(?:ℹ\s*|#\s+)todo\s+(\d+)\s*$/m), empty: total === 0 };
  }
  const vj = raw.match(/Tests:\s*(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+skipped,\s*)?(\d+)\s+passed,\s*(\d+)\s+total/i) || raw.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(?:(\d+)\s+skipped\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/i);
  if (vj) {
    const [failed, skipped, passed] = [Number(vj[1] ?? 0), Number(vj[2] ?? 0), Number(vj[3] ?? 0)];
    const total = Number(vj[4] ?? (passed + failed + skipped));
    return { framework: 'vitest/jest', total, passed, failed, skipped, todo: 0, empty: total === 0 };
  }
  if (/^collected\s+(\d+)\s+items?/m.test(raw) || /==+\s*\d+\s+(?:passed|failed|skipped|no tests ran)\b/m.test(raw)) {
    const [passed, failed, skipped] = [num(/\b(\d+)\s+passed\b/i), num(/\b(\d+)\s+failed\b/i), num(/\b(\d+)\s+skipped\b/i)];
    const total = Number(raw.match(/^collected\s+(\d+)\s+items?/m)?.[1] ?? (passed + failed + skipped));
    return { framework: 'pytest', total, passed, failed, skipped, todo: 0, empty: total === 0 };
  }
  if (/---\s+(?:PASS|FAIL|SKIP):\s+\S+/m.test(raw) || /\[no test files\]/m.test(raw)) {
    const [passed, failed, skipped] = [(raw.match(/^---\s+PASS:/gm) || []).length, (raw.match(/^---\s+FAIL:/gm) || []).length, (raw.match(/^---\s+SKIP:/gm) || []).length];
    return { framework: 'go test', total: passed + failed + skipped, passed, failed, skipped, todo: 0, empty: passed + failed + skipped === 0 };
  }
  return null;
}

export function extractFailingTestNames(output) {
  const raw = String(output || '').replace(/\x1b\[[0-9;]*m/g, '');
  if (!raw.trim()) return [];
  const names = new Set();
  const cleanName = (s) => String(s || '')
    .replace(/\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\)\s*$/i, '')
    .replace(/\s+#.*$/, '')
    .trim();
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let m = t.match(/^[✖✗]\s+(.+)$/);
    if (m) {
      const name = cleanName(m[1]);
      if (name && !/^failing tests:?$/i.test(name) && !/^subtests?$/i.test(name)) names.add(name);
      continue;
    }
    m = t.match(/^not ok\s+\d+\s*(?:-\s*)?(.+)$/i);
    if (m) {
      const name = cleanName(m[1]);
      if (name) names.add(name);
      continue;
    }
    m = t.match(/^---\s+FAIL:\s+(.+)$/);
    if (m) {
      const name = cleanName(m[1]);
      if (name) names.add(name);
      continue;
    }
    m = t.match(/^FAILED\s+(\S+)(?:\s+-.*)?$/);
    if (m) {
      names.add(m[1].trim());
      continue;
    }
    m = t.match(/^FAIL\s+(\S+\.(?:test|spec|e2e)\.\S+)\s*$/);
    if (m) {
      names.add(m[1].trim());
      continue;
    }
    m = t.match(/^●\s+(.+)$/);
    if (m) {
      const name = cleanName(m[1]);
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

export function extractFailureDigest(output, { maxLines = 15, maxBytes = 2048 } = {}) {
  const raw = String(output || '');
  if (!raw.trim()) return '';
  const [lines, kept, seen] = [raw.split(/\r?\n/), [], new Set()];
  let usedBytes = 0;
  const tryPush = (line) => {
    const cleaned = line.trimEnd();
    if (!cleaned.trim() || seen.has(cleaned) || kept.length >= maxLines) return !cleaned.trim() || seen.has(cleaned);
    const sep = kept.length ? 1 : 0;
    const cost = Buffer.byteLength(cleaned, 'utf8') + sep;
    if (usedBytes + cost > maxBytes) {
      const rem = maxBytes - usedBytes - sep;
      if (rem > 0 && (kept.length === 0 || rem >= 64)) {
        const suffix = rem > 12 ? '...' : '';
        const clipped = `${Buffer.from(cleaned, 'utf8').subarray(0, Math.max(1, rem - suffix.length)).toString('utf8').replace(/�+$/, '')}${suffix}`;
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

function symlinkMatchingWorkspaceNodeModules(sourceRoot, targetRoot) {
  const linkIfMatching = (relPkgDir) => {
    const [srcPkg, dstPkg] = [path.join(sourceRoot, relPkgDir), path.join(targetRoot, relPkgDir)];
    const [srcNm, dstNm] = [path.join(srcPkg, 'node_modules'), path.join(dstPkg, 'node_modules')];
    if (fs.existsSync(dstNm)) return;
    try {
      if (!fs.statSync(srcNm).isDirectory()) return;
      if (fs.readFileSync(path.join(srcPkg, 'package.json'), 'utf8') !== fs.readFileSync(path.join(dstPkg, 'package.json'), 'utf8')) return;
      fs.symlinkSync(srcNm, dstNm, 'dir');
    } catch {}
  };
  for (const wsRoot of ['packages', 'apps', 'services']) {
    const abs = path.join(targetRoot, wsRoot);
    if (!fs.existsSync(abs)) continue;
    let ents = [];
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) if (ent.isDirectory()) linkIfMatching(path.join(wsRoot, ent.name));
  }
}

export async function verifyFailuresMatchBase({ root, baseSha, command, timeout, currentFailing, hydrate = null }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-baseline-'));
  const add = runGit(root, ['worktree', 'add', '--quiet', '--detach', tmpDir, baseSha]);
  if (add.status !== 0) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    return { matched: false, reason: `baseline-worktree-failed: ${(add.stderr || '').trim().slice(0, 120)}`, baseFailing: [], newFailures: currentFailing };
  }
  try {
    if (typeof hydrate === 'function') hydrate(tmpDir);
    symlinkMatchingWorkspaceNodeModules(root, tmpDir);
    const baseRes = await runVerifyCommand(command, { cwd: tmpDir, timeout, streamToStdout: false, checkDirty: false });
    if (baseRes.timedOut || baseRes.memoryExceeded || baseRes.overflow || baseRes.missingDependency) {
      return { matched: false, reason: baseRes.missingDependency ? 'baseline-missing-dependency' : 'baseline-run-aborted', baseFailing: [], newFailures: currentFailing };
    }
    const baseFailing = extractFailingTestNames(baseRes.output);
    if (!baseFailing.length) {
      return { matched: false, reason: baseRes.ok ? 'baseline-passed' : 'baseline-unparseable-failures', baseFailing: [], newFailures: currentFailing };
    }
    const baseSet = new Set(baseFailing);
    const newFailures = currentFailing.filter((n) => !baseSet.has(n));
    return { matched: newFailures.length === 0, reason: newFailures.length === 0 ? 'all-matched' : 'new-failures', baseFailing, newFailures };
  } finally {
    runGit(root, ['worktree', 'remove', '--force', tmpDir]);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function runVerifyCommand(command, { cwd = process.cwd(), timeout = 120_000, streamToStdout = false, checkDirty = true, maxRssMB = DEFAULT_MAX_RSS_MB, rssPollMs = DEFAULT_RSS_POLL_MS } = {}) {
  const harnessCfg = loadHarnessConfig(cwd);
  const ephemeralPaths = harnessCfg?.verify?.ephemeralPaths || [];
  let tmpVerifyDir = null;
  const extraEnv = {};
  try {
    tmpVerifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-verify-'));
    extraEnv.PASEO_TEST_TMPDIR = tmpVerifyDir;
    for (const [k, v] of Object.entries(harnessCfg?.verify?.env || {})) extraEnv[k] = String(v).replace(/\$\{PASEO_TEST_TMPDIR\}/g, tmpVerifyDir);
  } catch {}
  try {
    const before = checkDirty ? worktreeFingerprint(cwd, { ephemeralPaths }) : null;
    const startedAt = Date.now();
    const res = await runShell(command, { cwd, timeout, capture: true, streamToStdout, extraEnv, maxRssMB, rssPollMs });
    const durationMs = Date.now() - startedAt;
    const after = checkDirty ? worktreeFingerprint(cwd, { ephemeralPaths }) : null;
    const dirtyChanged = checkDirty && before !== null && after !== null && after !== before;
    const testSummary = parseTestOutput(res.output);
    return { ...res, durationMs, dirtyChanged, testSummary, ok: !res.error && res.status === 0 && !res.signal && !res.timedOut && !res.overflow && !res.memoryExceeded && !dirtyChanged };
  } finally {
    if (tmpVerifyDir) try { fs.rmSync(tmpVerifyDir, { recursive: true, force: true }); } catch {}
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
  const seg = String(pkg?.scripts?.test || '').split(/\s*(?:&&|;)\s*/).find((s) => /\bnode\b[^\n]*--test\b/.test(s));
  const m = seg?.trim().match(/^((?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)*)node\s+((?:(?!--test\b)[^\s]+\s+)*)--test((?:\s+(?:--(?:import|loader|require|experimental-[a-z-]+|test-reporter)(?:=\S+|\s+\S+)|-[rC]\s+\S+))*)/);
  return m ? [(m[1] || '').trim(), 'node --test', (m[2] || '').replace(/\s+/g, ' ').trim(), (m[3] || '').replace(/\s+/g, ' ').trim()].filter(Boolean).join(' ') : 'node --test';
}

function formatNarrowCommands(realRoot, { jsByPkg, pyTests, goPkgs, getPkg }) {
  const commands = [];
  for (const pkgDir of [...jsByPkg.keys()].sort()) {
    const [pkg, filesForPkg] = [getPkg(pkgDir), [...jsByPkg.get(pkgDir)].sort()];
    const [runner, relPkg] = [detectJsRunner(pkg), path.relative(realRoot, pkgDir).split(path.sep).join('/') || '.'];
    const relArgs = filesForPkg.map((f) => (relPkg === '.' ? f : path.posix.relative(relPkg, f))).map(shellArg).join(' ');
    if (runner === 'vitest') commands.push(relPkg === '.' ? `npx vitest run ${relArgs}` : `cd ${shellArg(relPkg)} && npx vitest run ${relArgs}`);
    else if (runner === 'jest') commands.push(relPkg === '.' ? `npx jest ${relArgs}` : `cd ${shellArg(relPkg)} && npx jest ${relArgs}`);
    else commands.push(`${extractNodeTestPrefix(pkg)} ${filesForPkg.map(shellArg).join(' ')}`);
  }
  if (pyTests.size) commands.push(`pytest -q ${[...pyTests].sort().map(shellArg).join(' ')}`);
  if (goPkgs.size) commands.push(`go test ${[...goPkgs].sort().map(shellArg).join(' ')}`);
  return commands;
}

export function buildNarrowTestCommandsForFiles(rootDir, testFiles) {
  const realRoot = realOrResolved(rootDir);
  const [pkgCache, jsByPkg, pyTests, goPkgs] = [new Map(), new Map(), new Set(), new Set()];
  const getPkg = (d) => (pkgCache.has(d) ? pkgCache.get(d) : pkgCache.set(d, readPkgJson(d)).get(d));
  for (const raw of testFiles || []) {
    const rel = normalizeRelPath(raw);
    if (!rel || !RUNNABLE_TEST_RE.test(rel) || !fs.existsSync(path.resolve(realRoot, rel))) continue;
    if (rel.endsWith('.py')) pyTests.add(rel);
    else if (rel.endsWith('_test.go')) { const d = path.posix.dirname(rel); goPkgs.add(d === '.' ? '.' : `./${d}`); }
    else {
      const pkgDir = walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (d) => fs.existsSync(path.join(d, 'package.json'))) || realRoot;
      (jsByPkg.get(pkgDir) ?? jsByPkg.set(pkgDir, new Set()).get(pkgDir)).add(rel);
    }
  }
  return formatNarrowCommands(realRoot, { jsByPkg, pyTests, goPkgs, getPkg });
}

export function discoverIncrementalVerifyCommands(rootDir, baseRef, { files = null, workingTree = false } = {}) {
  const [realRoot, changedSet] = [realOrResolved(rootDir), new Set()];
  const addLines = (list) => { for (const f of list) { const c = normalizeRelPath(f); if (c && !isEphemeralScratch(c)) changedSet.add(c); } };
  if (Array.isArray(files) && files.length > 0) addLines(files);
  else {
    const baseDiff = runGit(realRoot, ['diff', '--name-only', `${baseRef}...HEAD`]);
    if (baseDiff.status === 0) addLines(baseDiff.stdout.split(/\r?\n/));
    if (workingTree) for (const args of [['diff', '--name-only'], ['diff', '--cached', '--name-only'], ['ls-files', '--others', '--exclude-standard']]) { const r = runGit(realRoot, args); if (r.status === 0) addLines(r.stdout.split(/\r?\n/)); }
  }
  const changed = [...changedSet];
  if (!changed.length) return { commands: [], matchedTests: [], fallbackToFull: false };

  const harnessCfg = loadHarnessConfig(realRoot);
  const harnessHit = harnessCfg ? matchHarnessDomains(harnessCfg, changed.filter((f) => !EXEMPT(f))) : null;
  if (harnessHit?.commands.length && !harnessHit.unmatchedFiles.length) {
    if (harnessCfg.verify.full?.length > 0 && harnessHit.commands.length >= Math.max(3, harnessCfg.verify.full.length + 1)) {
      return { commands: [...new Set([...(harnessCfg.verify.fast || []), ...harnessCfg.verify.full, ...(harnessCfg.verify.fullIncludesInvariants ? [] : (harnessCfg.verify.invariants || []))])], matchedTests: harnessHit.matchedFiles, unmappedSources: [], fallbackToFull: true, harnessDomainMatched: true };
    }
    return { commands: [...new Set([...(harnessCfg.verify.fast || []), ...harnessHit.commands, ...(harnessCfg.verify.invariants || [])])], matchedTests: harnessHit.matchedFiles, unmappedSources: [], fallbackToFull: false, harnessDomainMatched: true };
  }

  const [pkgCache, jsByPkg, pyTests, goPkgs, tsTypecheckPkgs, matchedSet, unmappedSources] = [new Map(), new Map(), new Set(), new Set(), new Set(), new Set(), []];
  const getPkg = (d) => (pkgCache.has(d) ? pkgCache.get(d) : pkgCache.set(d, readPkgJson(d)).get(d));
  const nearestPkg = (rel) => walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (d) => fs.existsSync(path.join(d, 'package.json'))) || realRoot;
  const addJs = (pkgDir, relTest) => { matchedSet.add(relTest); (jsByPkg.get(pkgDir) ?? jsByPkg.set(pkgDir, new Set()).get(pkgDir)).add(relTest); };
  const existsRel = (p) => Boolean(p.replace(/^\/+/, '')) && fs.existsSync(path.resolve(realRoot, p.replace(/^\/+/, '')));

  for (const rel of changed) {
    const pkgDir = nearestPkg(rel);
    if (/\.[cm]?tsx?$/.test(rel) && getPkg(pkgDir)?.scripts?.typecheck?.trim()) tsTypecheckPkgs.add(pkgDir);
    if (isTestPath(rel) && !FIXTURE_DIR.test(rel) && RUNNABLE_TEST_RE.test(rel) && existsRel(rel)) {
      matchedSet.add(rel);
      if (rel.endsWith('.py')) pyTests.add(rel);
      else if (rel.endsWith('_test.go')) goPkgs.add(path.posix.dirname(rel) === '.' ? '.' : `./${path.posix.dirname(rel)}`);
      else addJs(pkgDir, rel);
      continue;
    }
    const [dirRel, baseName] = [path.posix.dirname(rel), path.posix.basename(rel)];
    const [dirPrefix, ext] = [dirRel === '.' ? '' : `${dirRel}/`, path.posix.extname(baseName)];
    const stem = baseName.slice(0, baseName.length - ext.length);
    let mapped = 0;

    if (stem && ext === '.py') {
      const cands = [`${dirPrefix}test_${stem}.py`, `${dirPrefix}${stem}_test.py`, `tests/test_${stem}.py`, `test/test_${stem}.py`];
      for (const c of cands) if (existsRel(c)) { matchedSet.add(c); pyTests.add(c); mapped += 1; }
    } else if (stem && ext === '.go') {
      try { if (fs.readdirSync(path.dirname(path.resolve(realRoot, rel))).some((n) => n.endsWith('_test.go'))) { const s = dirRel === '.' ? '.' : `./${dirRel}`; matchedSet.add(s); goPkgs.add(s); mapped += 1; } } catch {}
    } else if (stem && /^\.[cm]?[jt]sx?$/.test(ext)) {
      const testExts = [...new Set([ext, '.mjs', '.js', '.ts', '.tsx', '.jsx'])];
      const cands = new Set();
      for (const te of testExts) {
        cands.add(`${dirPrefix}${stem}.test${te}`); cands.add(`${dirPrefix}${stem}.spec${te}`);
        cands.add(`${dirPrefix}__tests__/${stem}.test${te}`);
      }
      walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (anc) => {
        const ancRel = path.relative(realRoot, anc).split(path.sep).join('/');
        const pfx = ancRel ? `${ancRel}/` : '';
        for (const te of testExts) { cands.add(`${pfx}test/${stem}.test${te}`); cands.add(`${pfx}tests/${stem}.test${te}`); cands.add(`${pfx}test/${stem}.spec${te}`); }
        return false;
      });
      for (const c of cands) if (existsRel(c)) { addJs(pkgDir, c); mapped += 1; }
    }
    if (mapped === 0 && !EXEMPT(rel)) unmappedSources.push(rel);
  }

  const typecheckCommands = [...tsTypecheckPkgs].sort().map((d) => { const r = path.relative(realRoot, d).split(path.sep).join('/') || '.'; return r === '.' ? 'npm run typecheck' : `npm --prefix ${JSON.stringify(r)} run typecheck`; });
  const matchedTests = [...matchedSet].sort();
  const uncovered = unmappedSources.filter((f) => !(harnessHit?.matchedFiles || []).includes(f));
  const domainFallback = harnessHit?.commands || [];
  if ((!matchedTests.length && !domainFallback.length) || uncovered.length > 0) {
    return { commands: [...new Set([...typecheckCommands, ...discoverPackageVerifyCommands(realRoot, baseRef, { files: changed })])], matchedTests, unmappedSources: uncovered, fallbackToFull: true };
  }
  return { commands: [...new Set([...typecheckCommands, ...domainFallback, ...formatNarrowCommands(realRoot, { jsByPkg, pyTests, goPkgs, getPkg }), ...(harnessCfg?.verify?.invariants || [])])], matchedTests, unmappedSources: [], fallbackToFull: false };
}

export function discoverPackageVerifyCommands(rootDir, baseRef, { files = null } = {}) {
  const changed = Array.isArray(files) && files.length > 0 ? files : ((runGit(rootDir, ['diff', '--name-only', `${baseRef}...HEAD`]).stdout || '').split(/\r?\n/).filter(Boolean));
  if (!changed.length) return [];
  const realRoot = realOrResolved(rootDir);
  const harnessCfg = loadHarnessConfig(realRoot);
  if (harnessCfg?.verify?.full?.length) return [...new Set(harnessCfg.verify.full)];

  const [pkgDirs, nearestPkgDir, cmds, usable, runAllScripts] = [new Set(), new Map(), [], new Set(), new Set()];
  for (const rel of changed) nearestPkgDir.set(rel, walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (d) => (fs.existsSync(path.join(d, 'package.json')) ? (pkgDirs.add(d), true) : false)));
  for (const dir of [...pkgDirs].sort()) {
    const testScript = readPkgJson(dir)?.scripts?.test;
    if (typeof testScript === 'string' && testScript.trim() && !/no test specified/i.test(testScript)) {
      const relDir = path.relative(realRoot, dir) || '.';
      cmds.push(relDir === '.' ? 'npm test' : `npm --prefix ${JSON.stringify(relDir)} test`);
      usable.add(dir);
    }
  }
  for (const rel of changed.filter((f) => !nearestPkgDir.get(f) || !usable.has(nearestPkgDir.get(f)))) {
    walkAncestors(path.dirname(path.resolve(realRoot, rel)), realRoot, (dir) => {
      let hit = false;
      for (const td of ['test', 'tests']) { const c = path.join(dir, td, 'run-all.sh'); if (fs.existsSync(c)) { runAllScripts.add(path.relative(realRoot, c).split(path.sep).join('/')); hit = true; } }
      return hit;
    });
  }
  for (const relScript of [...runAllScripts].sort()) cmds.push(`bash ${shellArg(relScript)}`);
  if (!cmds.length) {
    const readIf = (rel) => { try { return fs.readFileSync(path.join(realRoot, rel), 'utf8'); } catch { return null; } };
    if (/^test\s*:/m.test(readIf('Makefile') || '')) cmds.push('make test');
    else if (fs.existsSync(path.join(realRoot, 'Cargo.toml'))) cmds.push('cargo test');
    else if (fs.existsSync(path.join(realRoot, 'go.mod'))) cmds.push('go test ./...');
    else if (fs.existsSync(path.join(realRoot, 'pytest.ini')) || /\[tool\.pytest|pytest/i.test(readIf('pyproject.toml') || '')) cmds.push('pytest -q');
  }
  return cmds;
}
