// Regression suite for Wave B (B1 Context Engineering PostToolUse compaction + B2 Layered Incremental Verify).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { compactText, compactToolResponse } from '../hooks/tool-output-hook.mjs';
import { extractFailureDigest, discoverIncrementalVerifyCommands } from '../lib/verify-runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(HERE, '..');
const OUTPUT_HOOK = path.join(PIPELINE_DIR, 'hooks', 'tool-output-hook.mjs');
const TIER2_VERIFY = path.join(PIPELINE_DIR, 'tier2-verify.mjs');
const MERGE_TASK = path.join(PIPELINE_DIR, 'merge-task.mjs');
const ACCEPTANCE = path.join(PIPELINE_DIR, 'acceptance-run.mjs');

const WORKER_UUID = 'cccccccc-3333-4333-8333-333333333333';

function sh(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'wave-b-test',
      GIT_AUTHOR_EMAIL: 'waveb@test.local',
      GIT_COMMITTER_NAME: 'wave-b-test',
      GIT_COMMITTER_EMAIL: 'waveb@test.local',
    },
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
  sh(repo, 'config', 'user.email', 'waveb@test.local');
  sh(repo, 'config', 'user.name', 'wave-b-test');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (!files['README.md']) fs.writeFileSync(path.join(repo, 'README.md'), '# wave b\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'seed');
  return { baseTmp, repo, env: { ...process.env, PIPELINE_TELEMETRY: 'off' } };
}

function runNode(scriptPath, args, cwd, env = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  return { ...res, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}

function invokeOutputHook(rawInput, env = {}) {
  const input = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  const res = spawnSync(process.execPath, [OUTPUT_HOOK], {
    input,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

test('1. B1 tool-output-hook: pass-through <=8KB, opt-out, malformed JSON fail-open, and spill pruning', (t) => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveb-spill-'));
  t.after(() => fs.rmSync(spillDir, { recursive: true, force: true }));

  // Pass-through under threshold
  assert.equal(invokeOutputHook({ tool_name: 'Bash', tool_response: { stdout: 'small output\n', stderr: '' } }, { PIPELINE_TOOL_OUT_DIR: spillDir }), null);
  assert.equal(fs.readdirSync(spillDir).length, 0);

  // Unsupported tool pass-through even when oversized
  assert.equal(invokeOutputHook({ tool_name: 'Edit', tool_response: { content: 'x'.repeat(20_000) } }, { PIPELINE_TOOL_OUT_DIR: spillDir }), null);

  // Explicit opt-out
  assert.equal(invokeOutputHook({ tool_name: 'Bash', tool_response: 'y'.repeat(20_000) }, { PIPELINE_TOOL_OUT_DIR: spillDir, PIPELINE_TOOL_OUT_COMPACT: 'off' }), null);

  // Malformed stdin fails open
  assert.equal(invokeOutputHook('{not valid json', { PIPELINE_TOOL_OUT_DIR: spillDir }), null);

  // Stale spill file (>25h old) gets pruned during spill
  const stalePath = path.join(spillDir, 'stale-old.log');
  fs.writeFileSync(stalePath, 'old');
  const oldSec = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(stalePath, oldSec, oldSec);
  const compacted = compactText('line\n'.repeat(3000), { spillDir, toolName: 'Bash' });
  assert.ok(compacted && Buffer.byteLength(compacted, 'utf8') <= 8192);
  assert.equal(fs.existsSync(stalePath), false, 'stale .log older than 24h must be pruned');
  assert.equal(fs.readdirSync(spillDir).length, 1);

  // PIPELINE_TOOL_OUT_MAX_BYTES override is respected in both directions (2048 compacts 4KB; 65536 passes 20KB)
  const fourKb = Array.from({ length: 80 }, (_, i) => `err line ${i} detail text 1234567890`).join('\n');
  assert.ok(Buffer.byteLength(fourKb, 'utf8') > 2048 && Buffer.byteLength(fourKb, 'utf8') < 4500);
  const lowOut = invokeOutputHook({ tool_name: 'Bash', tool_response: { stdout: fourKb, stderr: '' } }, {
    PIPELINE_TOOL_OUT_DIR: spillDir, PIPELINE_TOOL_OUT_MAX_BYTES: '2048',
  });
  assert.ok(lowOut?.hookSpecificOutput?.updatedToolOutput?.stdout, '2048 threshold must compact 4KB output');
  assert.ok(Buffer.byteLength(lowOut.hookSpecificOutput.updatedToolOutput.stdout, 'utf8') <= 2048);

  const highPass = invokeOutputHook({ tool_name: 'Bash', tool_response: 'z'.repeat(20_000) }, {
    PIPELINE_TOOL_OUT_DIR: spillDir, PIPELINE_TOOL_OUT_MAX_BYTES: '65536',
  });
  assert.equal(highPass, null, '65536 threshold must pass through 20KB output unchanged');
});

test('2. B1 tool-output-hook: Bash object compaction keeps failure diagnostics, strips passing noise, and spills 0o600 log', (t) => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveb-bash-'));
  t.after(() => fs.rmSync(spillDir, { recursive: true, force: true }));

  const lines = [];
  for (let i = 0; i < 240; i += 1) lines.push(`✔ passing test case #${i} with extra padding text to cross threshold`);
  lines.splice(110, 0, '✖ FAIL critical widget invariant', '  AssertionError: expected 42 to equal 7');
  lines.push('ℹ tests 241', 'ℹ pass 240', 'ℹ fail 1');
  const rawStdout = lines.join('\n');
  assert.ok(Buffer.byteLength(rawStdout, 'utf8') > 12_000);

  const out = invokeOutputHook({
    tool_name: 'Bash',
    tool_response: { stdout: rawStdout, stderr: 'minor warning', interrupted: false },
  }, { PIPELINE_TOOL_OUT_DIR: spillDir });

  assert.equal(out?.hookSpecificOutput?.hookEventName, 'PostToolUse');
  const updated = out.hookSpecificOutput.updatedToolOutput;
  assert.equal(updated.interrupted, false);
  assert.equal(updated.stderr, 'minor warning');
  assert.ok(Buffer.byteLength(updated.stdout, 'utf8') <= 8192, `got ${Buffer.byteLength(updated.stdout, 'utf8')}B`);
  assert.match(updated.stdout, /✖ FAIL critical widget invariant/);
  assert.match(updated.stdout, /AssertionError: expected 42 to equal 7/);
  assert.match(updated.stdout, /ℹ fail 1/);
  assert.doesNotMatch(updated.stdout, /passing test case/);

  const match = updated.stdout.match(/full output: ([^\]]+)/);
  assert.ok(match, 'compacted output must reference spill file path');
  const spillFile = match[1].trim();
  assert.equal(fs.readFileSync(spillFile, 'utf8'), rawStdout);
  assert.equal(fs.statSync(spillFile).mode & 0o777, 0o600);
});

test('3. B1 tool-output-hook: Read passes normal <=48KB files through and compacts catastrophic >48KB or explicit maxBytes with valid UTF-8', (t) => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveb-read-'));
  t.after(() => fs.rmSync(spillDir, { recursive: true, force: true }));

  const normalFile = Array.from({ length: 400 }, (_, i) => `export const row${i} = "中文测试_${'x'.repeat(30)}_${i}";`).join('\n');
  const passRes = compactToolResponse('Read', {
    type: 'text',
    file: { filePath: '/repo/src/normal.ts', numLines: 400, startLine: 1, content: normalFile },
  }, { spillDir });
  assert.equal(passRes.changed, false, 'normal ~25KB Read must pass through untouched (ADR-0013)');

  const res = compactToolResponse('Read', {
    type: 'text',
    file: { filePath: '/repo/src/huge.ts', numLines: 400, startLine: 1, content: normalFile },
  }, { spillDir, maxBytes: 8192 });

  assert.equal(res.changed, true);
  assert.equal(res.output.type, 'text');
  assert.equal(res.output.file.filePath, '/repo/src/huge.ts');
  assert.equal(res.output.file.numLines, 400);
  assert.ok(Buffer.byteLength(res.output.file.content, 'utf8') <= 8192);
  assert.match(res.output.file.content, /export const row0/);
  assert.match(res.output.file.content, /export const row399/);
  assert.match(res.output.file.content, /use Read with offset\/limit/);
});

test('4. B2 verify-runner: extractFailureDigest and discoverIncrementalVerifyCommands', (t) => {
  const noisy = [
    '✔ test 1 ok',
    '✔ test 2 ok',
    '✖ broken invariant',
    '  AssertionError [ERR_ASSERTION]: 1 !== 2',
    '✔ test 3 ok',
  ].join('\n');
  const digest = extractFailureDigest(noisy);
  assert.match(digest, /✖ broken invariant/);
  assert.match(digest, /AssertionError/);
  assert.doesNotMatch(digest, /test 1 ok/);

  const hugeErrDigest = extractFailureDigest(`Error: ${'x'.repeat(3000)}`);
  assert.ok(hugeErrDigest.startsWith('Error: '), 'oversized single error line must truncate, not drop');
  assert.ok(Buffer.byteLength(hugeErrDigest, 'utf8') <= 2048);
  assert.ok(hugeErrDigest.endsWith('...'));

  // Maps source file -> narrow test + typecheck (vitest TS repo), ignores scratch, falls back when unmapped
  const { repo } = initRepo(t, {
    'package.json': JSON.stringify({
      name: 'wb-app',
      scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
      devDependencies: { vitest: '^2.0.0' },
    }),
    'src/widget.ts': 'export const w = 1;\n',
    'src/unmapped.mjs': 'export const u = 1;\n',
    'test/widget.test.ts': 'test("w", () => {});\n',
    'test/direct.test.ts': 'test("d", () => {});\n',
    'test/direct-js.test.js': 'test("dj", () => {});\n',
  });

  // Uncommitted working-tree change on src/widget.ts + untracked scratch -> narrow vitest + typecheck
  fs.writeFileSync(path.join(repo, 'src/widget.ts'), 'export const w = 2;\n');
  fs.writeFileSync(path.join(repo, 'handoff-progress.md'), 'ignore me\n');
  const wtInc = discoverIncrementalVerifyCommands(repo, 'main', { workingTree: true });
  assert.equal(wtInc.fallbackToFull, false);
  assert.deepEqual(wtInc.matchedTests, ['test/widget.test.ts']);
  assert.deepEqual(wtInc.commands, ['npm run typecheck', 'npx vitest run test/widget.test.ts']);

  // Direct TS test file edit triggers typecheck + narrow test; direct JS test skips typecheck
  const directTsInc = discoverIncrementalVerifyCommands(repo, 'main', { files: ['test/direct.test.ts'] });
  assert.equal(directTsInc.fallbackToFull, false);
  assert.deepEqual(directTsInc.commands, ['npm run typecheck', 'npx vitest run test/direct.test.ts']);

  const directJsInc = discoverIncrementalVerifyCommands(repo, 'main', { files: ['test/direct-js.test.js'] });
  assert.equal(directJsInc.fallbackToFull, false);
  assert.deepEqual(directJsInc.commands, ['npx vitest run test/direct-js.test.js']);

  // Unmapped source file -> falls back to full suite discovery
  const fullFallback = discoverIncrementalVerifyCommands(repo, 'main', { files: ['src/unmapped.mjs'] });
  assert.equal(fullFallback.fallbackToFull, true);
  assert.deepEqual(fullFallback.unmappedSources, ['src/unmapped.mjs']);
  assert.deepEqual(fullFallback.commands, ['npm test']);

  // Mixed change (mapped test + unmapped prod source) must also fall back to full suite
  const mixedFallback = discoverIncrementalVerifyCommands(repo, 'main', { files: ['test/direct.test.ts', 'src/unmapped.mjs'] });
  assert.equal(mixedFallback.fallbackToFull, true);
  assert.deepEqual(mixedFallback.unmappedSources, ['src/unmapped.mjs']);
  assert.ok(mixedFallback.commands.includes('npm test'));

  // Mapped source + exempt doc stays narrow
  const docAndMapped = discoverIncrementalVerifyCommands(repo, 'main', { files: ['src/widget.ts', 'README.md'] });
  assert.equal(docAndMapped.fallbackToFull, false);
  assert.deepEqual(docAndMapped.unmappedSources, []);
});

test('5. B2 tier2-verify: incremental working-tree & --fast skip receipt and narrow tests, while full closing writes receipt + failureSummary', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'wb-tv', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/foo.mjs': 'export const foo = () => 1;\n',
    'src/bar.mjs': 'export const bar = () => 2;\n',
    'test/foo.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { foo } from "../src/foo.mjs"; test("foo", () => assert.equal(foo(), 1));\n',
    'test/bar.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { bar } from "../src/bar.mjs"; test("broken bar guard", () => assert.equal(bar(), 2));\n',
  });
  const wt = path.join(baseTmp, 'wt-tv');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/wb-tv', wt, 'HEAD');

  // Uncommitted edit to src/foo.mjs -> --working-tree --auto-verify runs only test/foo.test.mjs and writes NO receipt
  fs.writeFileSync(path.join(wt, 'src/foo.mjs'), 'export const foo = () => 10;\n');
  fs.writeFileSync(path.join(wt, 'test/foo.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { foo } from "../src/foo.mjs"; test("foo", () => assert.equal(foo(), 10));\n');
  const wtRes = runNode(TIER2_VERIFY, ['main', '--working-tree', '--auto-verify', '--json'], wt, env);
  assert.equal(wtRes.status, 0, wtRes.out);
  const wtJson = JSON.parse(wtRes.stdout);
  assert.equal(wtJson.verifyLayer, 'incremental');
  assert.deepEqual(wtJson.verifyResults.map((r) => r.command), ['node --test test/foo.test.mjs']);

  // Commit src/foo.mjs + test/foo.test.mjs and also make bar fail ONLY if full suite runs?
  // Better: commit foo change cleanly, check --fast writes NO closing receipt!
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-qm', 'update foo');
  const receiptFile = path.join(sh(wt, 'rev-parse', '--git-dir'), 'paseo-tier2-verify.json');
  const absReceipt = path.isAbsolute(receiptFile) ? receiptFile : path.join(wt, receiptFile);

  const fastRes = runNode(TIER2_VERIFY, ['main', '--fast', '--auto-verify', '--no-mutate', '--json'], wt, env);
  assert.equal(fastRes.status, 0, fastRes.out);
  const fastJson = JSON.parse(fastRes.stdout);
  assert.equal(fastJson.verifyLayer, 'incremental');
  assert.equal(fs.existsSync(absReceipt), false, '--fast incremental verify must NOT write closing receipt');

  // Full closing run DOES run npm test and write receipt (2nd run hits cache)
  const fullRes = runNode(TIER2_VERIFY, ['main', '--auto-verify', '--no-mutate', '--json'], wt, env);
  assert.equal(fullRes.status, 0, fullRes.out);
  const fullJson = JSON.parse(fullRes.stdout);
  assert.equal(fullJson.verifyLayer, 'full');
  assert.deepEqual(fullJson.verifyResults.map((r) => r.command), ['npm test']);
  assert.equal(fs.existsSync(absReceipt), true);

  // Failing verify populates failureSummary even when error line exceeds 2048B digest budget
  fs.writeFileSync(path.join(wt, 'src/foo.mjs'), 'export const foo = () => { throw new Error("OVERSIZED_" + "x".repeat(3000)); };\n');
  sh(wt, 'add', 'src/foo.mjs');
  sh(wt, 'commit', '-qm', 'break foo oversized');
  const failRes = runNode(TIER2_VERIFY, ['main', '--auto-verify', '--no-mutate', '--json'], wt, env);
  assert.equal(failRes.status, 1);
  const failJson = JSON.parse(failRes.stdout);
  const failSum = failJson.verifyResults[0]?.failureSummary || '';
  assert.ok(failSum.length > 0 && Buffer.byteLength(failSum, 'utf8') <= 2048);
  assert.match(failSum, /OVERSIZED_|Error:/);
});

test('6. B2 merge-task & acceptance-run: runVerifyCommand unification preserves exit 36/20 & populates failureSummary', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'src/ok.mjs': 'export const ok = () => { throw new Error("ACC_HUGE_" + "y".repeat(3000)); };\n',
    'test/ok.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { ok } from "../src/ok.mjs"; test("SCEN-B2-01 ok", () => assert.equal(ok(), 2));\n',
    'test/missing.test.mjs': 'import "nonexistent-dep-xyz-waveb";\nimport test from "node:test"; test("m", () => {});\n',
    'test/dirty.test.mjs': 'import fs from "node:fs"; import test from "node:test"; test("d", () => fs.writeFileSync("side-effect.txt", "dirty"));\n',
    'openspec/changes/wb/.openspec.yaml': 'schema: paseo-pipeline\n',
    'openspec/changes/wb/proposal.md': '## Why\nwb\n## What Changes\nwb\n',
    'openspec/changes/wb/specs/core/spec.md': '## Purpose\nWave B runner unification test.\n\n## ADDED Requirements\n### Requirement: R\nSHALL run.\n#### Scenario: SCEN-B2-01\n- WHEN x THEN y\n',
    'openspec/changes/wb/tasks.md': [
      '- [ ] 1.1 T-01 missing dep',
      '  - Write scope: src/ok.mjs, test/missing.test.mjs',
      '  - Entry: CLI `node src/ok.mjs`',
      '  - Verify with: node --test test/missing.test.mjs',
      '  - Scenarios: SCEN-B2-01',
      '- [ ] 1.2 T-02 dirty verify',
      '  - Write scope: src/ok.mjs, test/dirty.test.mjs',
      '  - Entry: CLI `node src/ok.mjs`',
      '  - Verify with: node --test test/dirty.test.mjs',
    ].join('\n'),
    'openspec/changes/wb/acceptance.md': '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n|---|---|---|---|---|---|---|\n| SCEN-B2-01 | CLI | T-01 | node --test test/ok.test.mjs | yes | PENDING | pending |\n',
    'openspec/changes/wb/review.md': 'R0: pass(01234567@HEAD)\n',
  });
  const intWt = path.join(baseTmp, 'int');
  sh(repo, 'worktree', 'add', '-q', '-b', 'integration/wb', intWt, 'HEAD');

  // acceptance-run failing row records failureSummary
  const accOut = path.join(baseTmp, 'acc-fail.json');
  const accRes = runNode(ACCEPTANCE, ['run', path.join(intWt, 'openspec/changes/wb'), '--execute', '--source', sh(intWt, 'rev-parse', 'HEAD'), '--evidence', accOut], intWt, env);
  assert.notEqual(accRes.status, 0);
  const accJson = JSON.parse(fs.readFileSync(accOut, 'utf8'));
  assert.equal(accJson.rows[0].result, 'FAIL');
  const accSummary = accJson.rows[0].failureSummary || '';
  assert.ok(accSummary.length > 0 && Buffer.byteLength(accSummary, 'utf8') <= 2048);
  assert.match(accSummary, /ACC_HUGE_|Error:/i);

  // merge-task T-01 missing package -> exit 36
  const wt1 = path.join(baseTmp, 'wt-t01');
  sh(repo, 'worktree', 'add', '-q', '-b', 'task/wb/T-01', wt1, 'integration/wb');
  fs.writeFileSync(path.join(wt1, 'src/ok.mjs'), 'export const ok = () => 3;\n');
  sh(wt1, 'add', 'src/ok.mjs');
  spawnSync('git', ['commit', '-qm', `feat(T-01): dep\n\nPipeline-Role: gongbu\nPipeline-Author: ${WORKER_UUID}`], { cwd: wt1, encoding: 'utf8', env });
  const m1 = runNode(MERGE_TASK, ['task/wb/T-01', 'T-01'], intWt, env);
  assert.equal(m1.status, 36, m1.out);

  // merge-task T-02 worktree mutation during Verify -> exit 20 and leaves integration clean
  const wt2 = path.join(baseTmp, 'wt-t02');
  sh(repo, 'worktree', 'add', '-q', '-b', 'task/wb/T-02', wt2, 'integration/wb');
  fs.writeFileSync(path.join(wt2, 'src/ok.mjs'), 'export const ok = () => 4;\n');
  sh(wt2, 'add', 'src/ok.mjs');
  spawnSync('git', ['commit', '-qm', `feat(T-02): dirty\n\nPipeline-Role: gongbu\nPipeline-Author: ${WORKER_UUID}`], { cwd: wt2, encoding: 'utf8', env });
  const m2 = runNode(MERGE_TASK, ['task/wb/T-02', 'T-02'], intWt, env);
  assert.equal(m2.status, 20, m2.out);
});
