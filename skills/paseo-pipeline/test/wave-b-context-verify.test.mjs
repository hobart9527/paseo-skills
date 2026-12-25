// Regression suite for PostToolUse compaction + layered incremental verify.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compactText, compactToolResponse } from '../hooks/tool-output-hook.mjs';
import { extractFailureDigest, discoverIncrementalVerifyCommands, runShell, runVerifyCommand, DEFAULT_MAX_RSS_MB, DEFAULT_RSS_POLL_MS } from '../lib/verify-runner.mjs';
import {
  walkRepoFiles, extractImportTargets, summarizeScopeSymbols, extractScopeReadDependencies, summarizeImportedSignatures,
} from '../lib/code-context.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(HERE, '..');
const OUTPUT_HOOK = path.join(PIPELINE_DIR, 'hooks', 'tool-output-hook.mjs');
const TIER2_VERIFY = path.join(PIPELINE_DIR, 'tier2-verify.mjs');

function sh(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function initRepo(t, files = {}) {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-waveb-')));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  const repo = path.join(baseTmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return { baseTmp, repo, env };
}

function runNode(script, args, cwd, env = {}) {
  const res = spawnSync('node', [script, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', out: `${res.stdout || ''}${res.stderr || ''}` };
}

test('1. tool-output-hook: pass-through <=8KB, opt-out, malformed JSON fail-open, and spill pruning', (t) => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveb-spill-'));
  t.after(() => fs.rmSync(spillDir, { recursive: true, force: true }));
  const small = spawnSync('node', [OUTPUT_HOOK], { input: JSON.stringify({ tool_name: 'Bash', tool_response: { stdout: 'hello', stderr: '' } }), encoding: 'utf8', env: { ...process.env, PIPELINE_TOOL_OUT_DIR: spillDir } });
  assert.equal(small.status, 0);
  assert.equal(small.stdout.trim(), '');

  const stalePath = path.join(spillDir, 'stale.log');
  fs.writeFileSync(stalePath, 'old');
  const oldTime = new Date(Date.now() - 48 * 3600_000);
  fs.utimesSync(stalePath, oldTime, oldTime);

  const big = Array.from({ length: 300 }, (_, i) => `✔ check #${i} ok ok ok ok ok ok`).join('\n') + '\n✖ FAIL boom\n';
  const res = spawnSync('node', [OUTPUT_HOOK], { input: JSON.stringify({ tool_name: 'Bash', tool_response: { stdout: big, stderr: '' } }), encoding: 'utf8', env: { ...process.env, PIPELINE_TOOL_OUT_DIR: spillDir } });
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout).hookSpecificOutput;
  assert.match(parsed.updatedToolOutput.stdout, /FAIL boom/);
  assert.equal(fs.existsSync(stalePath), false);

  const off = spawnSync('node', [OUTPUT_HOOK], { input: JSON.stringify({ tool_name: 'Bash', tool_response: { stdout: big } }), encoding: 'utf8', env: { ...process.env, PIPELINE_TOOL_OUT_COMPACT: 'off' } });
  assert.equal(off.stdout.trim(), '');

  const bad = spawnSync('node', [OUTPUT_HOOK], { input: '{not-json', encoding: 'utf8' });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout.trim(), '');
});

test('2. tool-output-hook: Read passes <=48KB through and compacts >48KB with valid UTF-8', (t) => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveb-read-'));
  t.after(() => fs.rmSync(spillDir, { recursive: true, force: true }));
  assert.equal(compactToolResponse('Read', { file: { content: 'a\n'.repeat(1000) } }, { spillDir }).changed, false);
  const huge = '中'.repeat(25000);
  const out = compactText(huge, { toolName: 'Read', maxBytes: 4096, spillDir });
  assert.ok(out && Buffer.byteLength(out, 'utf8') <= 4096);
  assert.equal(out.includes('�'), false);
});

test('3. verify-runner: extractFailureDigest and discoverIncrementalVerifyCommands', (t) => {
  const noisy = ['✔ test 1 ok', '✖ broken invariant', '  AssertionError [ERR_ASSERTION]: 1 !== 2', '✔ test 3 ok'].join('\n');
  const digest = extractFailureDigest(noisy);
  assert.match(digest, /✖ broken invariant/);
  assert.match(digest, /AssertionError/);
  assert.doesNotMatch(digest, /test 1 ok/);

  const hugeErrDigest = extractFailureDigest(`Error: ${'x'.repeat(3000)}`);
  assert.ok(hugeErrDigest.startsWith('Error: '));
  assert.ok(Buffer.byteLength(hugeErrDigest, 'utf8') <= 2048);
  assert.ok(hugeErrDigest.endsWith('...'));

  const { repo } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'wb-app', scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' }, devDependencies: { vitest: '^2.0.0' } }),
    'src/widget.ts': 'export const w = 1;\n',
    'src/unmapped.mjs': 'export const u = 1;\n',
    'test/widget.test.ts': 'test("w", () => {});\n',
    'test/direct-js.test.js': 'test("dj", () => {});\n',
  });
  fs.writeFileSync(path.join(repo, 'src/widget.ts'), 'export const w = 2;\n');
  fs.writeFileSync(path.join(repo, 'handoff-progress.md'), 'ignore me\n');
  const wtInc = discoverIncrementalVerifyCommands(repo, 'main', { workingTree: true });
  assert.equal(wtInc.fallbackToFull, false);
  assert.deepEqual(wtInc.matchedTests, ['test/widget.test.ts']);
  assert.deepEqual(wtInc.commands, ['npm run typecheck', 'npx vitest run test/widget.test.ts']);

  const directJsInc = discoverIncrementalVerifyCommands(repo, 'main', { files: ['test/direct-js.test.js'] });
  assert.equal(directJsInc.fallbackToFull, false);
  assert.deepEqual(directJsInc.commands, ['npx vitest run test/direct-js.test.js']);

  const fullFallback = discoverIncrementalVerifyCommands(repo, 'main', { files: ['src/unmapped.mjs'] });
  assert.equal(fullFallback.fallbackToFull, true);
  assert.deepEqual(fullFallback.commands, ['npm test']);
});

test('4. tier2-verify: incremental working-tree & --fast skip receipt, while full closing writes receipt + failureSummary', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'wb-tv', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/foo.mjs': 'export const foo = () => 1;\n',
    'src/bar.mjs': 'export const bar = () => 2;\n',
    'test/foo.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { foo } from "../src/foo.mjs"; test("foo", () => assert.equal(foo(), 1));\n',
    'test/bar.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { bar } from "../src/bar.mjs"; test("bar", () => assert.equal(bar(), 2));\n',
  });
  const wt = path.join(baseTmp, 'wt-tv');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/wb-tv', wt, 'HEAD');

  fs.writeFileSync(path.join(wt, 'src/foo.mjs'), 'export const foo = () => 10;\n');
  fs.writeFileSync(path.join(wt, 'test/foo.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { foo } from "../src/foo.mjs"; test("foo", () => assert.equal(foo(), 10));\n');
  const wtRes = runNode(TIER2_VERIFY, ['main', '--working-tree', '--auto-verify', '--json'], wt, env);
  assert.equal(wtRes.status, 0, wtRes.out);
  const wtJson = JSON.parse(wtRes.stdout);
  assert.equal(wtJson.verifyLayer, 'incremental');
  assert.deepEqual(wtJson.verifyResults.map((r) => r.command), ['node --test test/foo.test.mjs']);

  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-qm', 'update foo');
  const stateFile = path.join(sh(wt, 'rev-parse', '--git-dir'), 'paseo-change-state.json');
  const absState = path.isAbsolute(stateFile) ? stateFile : path.join(wt, stateFile);
  const hasKey = (k) => { try { return Boolean(JSON.parse(fs.readFileSync(absState, 'utf8'))[k]); } catch { return false; } };

  const fastRes = runNode(TIER2_VERIFY, ['main', '--fast', '--auto-verify', '--json'], wt, env);
  assert.equal(fastRes.status, 0, fastRes.out);
  assert.equal(JSON.parse(fastRes.stdout).verifyLayer, 'incremental');
  assert.equal(hasKey('verify'), false);

  const fullRes = runNode(TIER2_VERIFY, ['main', '--auto-verify', '--json'], wt, env);
  assert.equal(fullRes.status, 0, fullRes.out);
  assert.equal(JSON.parse(fullRes.stdout).verifyLayer, 'full');
  assert.equal(hasKey('verify'), true);

  fs.writeFileSync(path.join(wt, 'src/foo.mjs'), 'export const foo = () => { throw new Error("OVERSIZED_" + "x".repeat(3000)); };\n');
  sh(wt, 'add', 'src/foo.mjs');
  sh(wt, 'commit', '-qm', 'break foo oversized');
  const failRes = runNode(TIER2_VERIFY, ['main', '--auto-verify', '--json'], wt, env);
  assert.equal(failRes.status, 1);
  const failSum = JSON.parse(failRes.stdout).verifyResults[0]?.failureSummary || '';
  assert.ok(failSum.length > 0 && Buffer.byteLength(failSum, 'utf8') <= 2048);
  assert.match(failSum, /OVERSIZED_|Error:/);
});

test('5. SCEN-HH-02: explicit file/dir scopes bypass 250-file walkRepoFiles cap and resolve imports', (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scen-hh-02-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const write = (rel, content) => {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  for (let i = 0; i < 260; i += 1) {
    write(`src/aaa/pad-${String(i).padStart(3, '0')}.mjs`, `export const pad${i} = ${i};\n`);
  }
  const helperSrc = 'export function lateHelper(v) { return v; }\n';
  const entrySrc = 'import { lateHelper } from "../shared/helper.mjs";\nexport function lateEntry() { return lateHelper(1); }\n';
  const barrelUseSrc = 'import { barrelOk } from "../barrel";\nexport function useBarrel() { return barrelOk; }\n';
  write('src/zzz/shared/helper.mjs', helperSrc);
  write('src/zzz/barrel/index.mjs', 'export const barrelOk = true;\n');
  write('src/zzz/feature/entry.mjs', entrySrc);
  write('src/zzz/feature/extra.mjs', 'export const lateExtra = 2;\n');
  write('src/zzz/feature/use-barrel.mjs', barrelUseSrc);
  write('src/zzz/feature/entry.test.mjs', 'export function shouldIgnoreTest() {}\n');

  const preWalked = walkRepoFiles(repo, 250);
  assert.equal(preWalked.length, 250);
  assert.equal(preWalked.includes('src/zzz/feature/entry.mjs'), false);
  assert.equal(preWalked.includes('src/zzz/shared/helper.mjs'), false);

  const knownSet = new Set(preWalked);
  assert.deepEqual(extractImportTargets(entrySrc, 'src/zzz/feature/entry.mjs', repo, knownSet), ['src/zzz/shared/helper.mjs']);
  assert.deepEqual(extractImportTargets(barrelUseSrc, 'src/zzz/feature/use-barrel.mjs', repo, knownSet), ['src/zzz/barrel/index.mjs']);

  assert.deepEqual(extractScopeReadDependencies(repo, ['src/zzz/feature/entry.mjs'], preWalked), ['src/zzz/shared/helper.mjs']);
  assert.deepEqual(extractScopeReadDependencies(repo, ['src/zzz/feature'], preWalked), ['src/zzz/barrel/index.mjs', 'src/zzz/shared/helper.mjs']);

  const fileSyms = summarizeScopeSymbols(repo, ['src/zzz/feature/entry.mjs'], 1800, preWalked);
  assert.match(fileSyms, /export function lateEntry/);

  const dirSyms = summarizeScopeSymbols(repo, ['src/zzz/feature'], 1800, preWalked);
  assert.match(dirSyms, /export function lateEntry/);
  assert.match(dirSyms, /export const lateExtra/);
  assert.doesNotMatch(dirSyms, /shouldIgnoreTest/);

  const impSyms = summarizeImportedSignatures(repo, ['src/zzz/feature/entry.mjs'], 1400, preWalked);
  assert.match(impSyms, /export function lateHelper/);

  const globSyms = summarizeScopeSymbols(repo, ['src/zzz/feature/ext*.mjs'], 1800, preWalked);
  assert.match(globSyms, /export const lateExtra/);
  assert.doesNotMatch(globSyms, /lateEntry/);
});

test('6. R1 Blocker 4: extractScopeReadDependencies scans all files beyond 12 in explicit directory and file-list scopes', (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r1-blocker4-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const write = (rel, content) => {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  write('src/ext/late-dep.mjs', 'export const lateDep = 42;\n');
  const fileList = [];
  for (let i = 0; i < 15; i += 1) {
    const rel = `src/mod/f-${String(i).padStart(2, '0')}.mjs`;
    fileList.push(rel);
    if (i === 13) {
      write(rel, 'import { lateDep } from "../ext/late-dep.mjs";\nexport const val = lateDep;\n');
    } else {
      write(rel, `export const f${i} = ${i};\n`);
    }
  }

  assert.deepEqual(extractScopeReadDependencies(repo, ['src/mod']), ['src/ext/late-dep.mjs']);
  assert.deepEqual(extractScopeReadDependencies(repo, fileList), ['src/ext/late-dep.mjs']);
});

test('7. verify-runner PGID RSS watchdog kills runaway process groups and marks FAILED(RESOURCE_LIMIT)', async () => {
  assert.equal(DEFAULT_MAX_RSS_MB, 4096);
  assert.equal(DEFAULT_RSS_POLL_MS, 1000);

  const okRes = await runShell('echo healthy', { maxRssMB: 4096, rssPollMs: 1000 });
  assert.equal(okRes.status, 0);
  assert.equal(okRes.memoryExceeded, false);

  const res = await runVerifyCommand(
    `node -e "const bufs = []; setInterval(() => bufs.push(Buffer.alloc(32 * 1024 * 1024, 1)), 50);"`,
    { timeout: 10_000, checkDirty: false, maxRssMB: 120, rssPollMs: 150 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.memoryExceeded, true);
  assert.ok(res.maxRssMB > 120, `expected maxRssMB > 120, got ${res.maxRssMB}`);
  assert.match(res.output, /FAILED\(RESOURCE_LIMIT\)/);
  assert.equal(res.timedOut, false);
});

test('8. verify-runner kills detached child process group when parent receives SIGTERM', async () => {
  const pidFile = path.join(os.tmpdir(), `paseo-orphan-probe-${process.pid}-${Date.now()}.pid`);
  const runnerScript = `
    import { runShell } from ${JSON.stringify(path.join(PIPELINE_DIR, 'lib', 'verify-runner.mjs'))};
    runShell(\`echo $$ > ${pidFile}; sleep 60\`, { timeout: 30000, maxRssMB: 4096 });
  `;
  const { spawn } = await import('node:child_process');
  const parent = spawn(process.execPath, ['--input-type=module', '-e', runnerScript], { stdio: 'ignore' });
  let childPid = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (fs.existsSync(pidFile)) {
      const n = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (n > 0) { childPid = n; break; }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    assert.ok(childPid, 'expected detached child pid file');
    parent.kill('SIGTERM');
    await new Promise((r) => parent.once('close', r));
    await new Promise((r) => setTimeout(r, 150));
    let alive = false;
    try { process.kill(childPid, 0); alive = true; } catch {}
    assert.equal(alive, false, `expected child pid ${childPid} to be killed with parent`);
  } finally {
    try { if (childPid) process.kill(childPid, 'SIGKILL'); } catch {}
    try { fs.rmSync(pidFile, { force: true }); } catch {}
  }
});

test('SCEN-ISGP-06: tier2-verify --incremental caches receipt by treeSha without writing outer-gate receipt', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inc-cache-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const g = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' } }).trim();
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'src/a.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "./a.mjs"; test("a", () => assert.ok(a >= 1));\n');
  g('init', '-b', 'main'); g('add', '.'); g('commit', '-m', 'init');
  const wt = path.join(root, '.wt-inc');
  g('worktree', 'add', '-b', 'feat/inc-cache', wt, 'main');
  t.after(() => { try { g('worktree', 'remove', '--force', wt); } catch {} });
  fs.writeFileSync(path.join(wt, 'src/a.mjs'), 'export const a = 2;\n');
  execFileSync('git', ['add', '.'], { cwd: wt });
  execFileSync('git', ['commit', '-m', 'bump a'], { cwd: wt, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' } });

  const cli = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
  const r1 = JSON.parse(execFileSync(process.execPath, [cli, 'tier2-verify', 'main', '--incremental', '--verify', 'node --test src/a.test.mjs', '--cwd', wt, '--json'], { encoding: 'utf8' }));
  assert.equal(r1.verdict, 'PASS');
  assert.equal(r1.verifyCached, false);
  const r2 = JSON.parse(execFileSync(process.execPath, [cli, 'tier2-verify', 'main', '--incremental', '--verify', 'node --test src/a.test.mjs', '--cwd', wt, '--json'], { encoding: 'utf8' }));
  assert.equal(r2.verdict, 'PASS');
  assert.equal(r2.verifyCached, true);
  const gDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: wt, encoding: 'utf8' }).trim();
  const absGDir = path.resolve(wt, gDir);
  const stateJson = JSON.parse(fs.readFileSync(path.join(absGDir, 'paseo-change-state.json'), 'utf8'));
  assert.equal(Boolean(stateJson.verifyIncremental), true);
  assert.equal(Boolean(stateJson.verify), false);
});
