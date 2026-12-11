import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { filterDirtyPorcelain, isEphemeralScratch } from '../lib/paths.mjs';
import { repoSlug, recordEvent, summarizeTelemetry } from '../lib/telemetry.mjs';
import { scanChanges } from '../lib/risk-scan.mjs';
import { assessTierGate } from '../lib/tier-gate.mjs';
import { runRedProof, runMicroMutation, readOracleProof, writeOracleProof } from '../lib/oracle-check.mjs';
import { extractExportedSignatures, extractRelevantBaselineFacts, generateRepoMap } from '../lib/code-context.mjs';
import { parseReviewVerdict } from '../lib/paseo.mjs';
import { runExecute, resolveExecutionMode } from '../lib/executor.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(HERE, '..');
const PIPELINE_RUN = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
const TIER2_VERIFY = path.join(PIPELINE_DIR, 'tier2-verify.mjs');
const FREEZE_CHECK = path.join(PIPELINE_DIR, 'freeze-check.mjs');
const BRIEF = path.join(PIPELINE_DIR, 'brief.mjs');
const WRITE_HOOK = path.join(PIPELINE_DIR, 'hooks', 'tier-write-hook.mjs');

function sh(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function initGitRepo(t, files = {}) {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-v4-')));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  const repo = path.join(baseTmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-b', 'main');
  sh(repo, 'config', 'user.email', 'test@example.com');
  sh(repo, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, 'README.md'), '# test\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');
  return { baseTmp, repo, env: { ...process.env, PIPELINE_TELEMETRY: 'off' } };
}

test('Phase 1: filterDirtyPorcelain tolerates untracked ephemeral scratch while blocking tracked changes', () => {
  assert.equal(isEphemeralScratch('handoff-progress.md'), true);
  assert.equal(isEphemeralScratch('src/.DS_Store'), true);
  assert.equal(isEphemeralScratch('src/app.js'), false);

  const onlyScratch = filterDirtyPorcelain('?? handoff-progress.md\n?? .DS_Store\n?? sub/.DS_Store\n');
  assert.equal(onlyScratch.dirtyText, '');
  assert.deepEqual(onlyScratch.scratchUntracked, ['handoff-progress.md', '.DS_Store', 'sub/.DS_Store']);

  const trackedAndReal = filterDirtyPorcelain(' M handoff-progress.md\n?? src/new.js\n?? .DS_Store\n');
  assert.equal(trackedAndReal.realDirtyLines.length, 2);
  assert.match(trackedAndReal.dirtyText, /M handoff-progress\.md/);
  assert.match(trackedAndReal.dirtyText, /src\/new\.js/);
});

test('Phase 1: telemetry resolves Paseo worktree origins, subCode, oracle metrics, and calibration warnings', (t) => {
  const { baseTmp, repo } = initGitRepo(t);
  const paseoWt = path.join(baseTmp, '.paseo', 'worktrees', '3j0rvshz', 'feat-branch');
  fs.mkdirSync(path.dirname(paseoWt), { recursive: true });
  sh(repo, 'worktree', 'add', '-b', 'feat-branch', paseoWt, 'main');

  assert.equal(repoSlug(paseoWt), 'repo');

  const mf = path.join(baseTmp, 'metrics.jsonl');
  recordEvent('tool_guard', { action: 'rewrite', reasonCode: 'sanitize_paseo', subCode: 'placeholder_server_id' }, { file: mf, cwd: paseoWt });
  recordEvent('tool_guard', { action: 'rewrite', reasonCode: 'sanitize_paseo', subCode: 'pipeline_label_added' }, { file: mf, cwd: paseoWt });
  recordEvent('oracle_check', { verdict: 'tautological', reasonCode: 'tautological_oracle', count: 1 }, { file: mf, cwd: paseoWt });
  recordEvent('oracle_check', { verdict: 'mutation_tested', reasonCode: 'mutation_tested', scorePct: 80, count: 5 }, { file: mf, cwd: paseoWt });
  for (let i = 0; i < 6; i += 1) {
    recordEvent('review_verdict', { verdict: i < 3 ? 'human_accept' : 'pass', role: 'tier2' }, { file: mf, cwd: paseoWt });
  }
  for (let i = 0; i < 5; i += 1) {
    recordEvent('tier2_verify', { tier: '2', verdict: 'FAIL', ok: false, reasonCode: 'dirty_worktree' }, { file: mf, cwd: paseoWt });
  }

  const sum = summarizeTelemetry({ days: 7, file: mf });
  assert.equal(sum.sanitizeBreakdown.placeholder_server_id, 1);
  assert.equal(sum.sanitizeBreakdown.pipeline_label_added, 1);
  assert.equal(sum.oracle.checks, 2);
  assert.equal(sum.oracle.tautological, 1);
  assert.equal(sum.oracle.mutationScoreAvg, 80);
  assert.equal(sum.northStar.humanAcceptRate, 50);
  assert.ok(sum.calibrationWarnings.some((w) => w.startsWith('high_human_accept_rate:')));
  assert.ok(sum.calibrationWarnings.some((w) => w.startsWith('high_dirty_worktree_fail_rate:')));
});

test('Phase 1: risk-scan calibrates non-behavioral hunks, 1-for-1 assertion updates, and tightened doc caveats', () => {
  const nonBehAuth = scanChanges({
    entries: [{ status: 'M', file: 'src/auth/jwt.ts' }],
    diffText: [
      'diff --git a/src/auth/jwt.ts b/src/auth/jwt.ts',
      '--- a/src/auth/jwt.ts',
      '+++ b/src/auth/jwt.ts',
      '@@ -1,3 +1,5 @@',
      "+import type { Clock } from './clock.ts';",
      '+// document token expiry edge case',
      '+export interface AuthMeta { issuer: string; }',
      '+logger.debug("refresh");',
    ].join('\n'),
  });
  assert.equal(nonBehAuth.reviewRequired, false);
  assert.ok(nonBehAuth.advisoryClasses.includes('auth'));

  const behAuth = scanChanges({
    entries: [{ status: 'M', file: 'src/auth/jwt.ts' }],
    diffText: [
      'diff --git a/src/auth/jwt.ts b/src/auth/jwt.ts',
      '--- a/src/auth/jwt.ts',
      '+++ b/src/auth/jwt.ts',
      '@@ -1 +1 @@',
      '-return verifyToken(t);',
      '+return true;',
    ].join('\n'),
  });
  assert.equal(behAuth.reviewRequired, true);
  assert.ok(behAuth.classes.includes('auth'));

  const oneForOneTest = scanChanges({
    entries: [{ status: 'M', file: 'test/app.test.js' }],
    diffText: [
      'diff --git a/test/app.test.js b/test/app.test.js',
      '--- a/test/app.test.js',
      '+++ b/test/app.test.js',
      '@@ -1 +1 @@',
      '-assert.equal(res.label, "old");',
      '+assert.equal(res.title, "new");',
    ].join('\n'),
  });
  assert.equal(oneForOneTest.reviewRequired, false);
  assert.ok(oneForOneTest.advisoryClasses.includes('test-update'));

  const weakenedTest = scanChanges({
    entries: [{ status: 'M', file: 'test/app.test.js' }],
    diffText: [
      'diff --git a/test/app.test.js b/test/app.test.js',
      '--- a/test/app.test.js',
      '+++ b/test/app.test.js',
      '@@ -1 +1 @@',
      '-assert.equal(res.status, 200);',
      '+assert.ok(res);',
    ].join('\n'),
  });
  assert.equal(weakenedTest.reviewRequired, true);
  assert.equal(weakenedTest.testMutations.length, 1);

  const proseRewrite = scanChanges({
    entries: [{ status: 'M', file: 'docs/guide.md' }],
    diffText: [
      'diff --git a/docs/guide.md b/docs/guide.md',
      '--- a/docs/guide.md',
      '+++ b/docs/guide.md',
      '@@ -1 +1 @@',
      '-We do not recommend this caveat because it cannot help.',
      '+Prefer direct calls instead.',
    ].join('\n'),
  });
  assert.equal(proseRewrite.reviewRequired, false);
});

test('Phase 1: surgical large_file tolerance allows <=40/<=80 Edit (incl. multi-file Tier 1) while preserving asks', (t) => {
  const { baseTmp, repo, env } = initGitRepo(t, {
    'src/big.js': `${Array.from({ length: 850 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`,
    'src/small.js': 'export const ok = 1;\n',
  });
  const stateDir = path.join(baseTmp, 'gate-state');
  const prevState = process.env.PIPELINE_TIER_GATE_STATE;
  process.env.PIPELINE_TIER_GATE_STATE = stateDir;
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_TIER_GATE_STATE;
    else process.env.PIPELINE_TIER_GATE_STATE = prevState;
  });

  const big = path.join(repo, 'src/big.js');
  const v1 = assessTierGate({ target: big, sessionId: 's-surg', editLines: 30, isFullWrite: false });
  assert.equal(v1.verdict, 'allow');
  assert.equal(v1.note, 'surgical_large_file_edit');

  const v2 = assessTierGate({ target: big, sessionId: 's-surg', editLines: 35, isFullWrite: false });
  assert.equal(v2.verdict, 'allow');

  // Cumulative 30 + 35 + 20 = 85 > 80 -> asks large_file
  const v3 = assessTierGate({ target: big, sessionId: 's-surg', editLines: 20, isFullWrite: false });
  assert.equal(v3.verdict, 'ask');
  assert.equal(v3.reasonCode, 'large_file');

  // Hook omits editLines / full Write -> still asks large_file
  const hookWrite = spawnSync(process.execPath, [WRITE_HOOK], {
    input: JSON.stringify({
      tool_name: 'Write',
      tool_input: { file_path: big, content: 'x' },
      cwd: repo,
      session_id: 's-full',
    }),
    encoding: 'utf8',
    env: { ...env, PIPELINE_TIER_GATE_STATE: stateDir },
  });
  assert.equal(JSON.parse(hookWrite.stdout).hookSpecificOutput.permissionDecision, 'ask');

  // Multi-file Tier 1 session allows small surgical edit on monolith within <=40/<=80 budget, asks if >40
  assessTierGate({ target: path.join(repo, 'src/small.js'), sessionId: 's-multi', editLines: 1, isFullWrite: false });
  const vMultiSmall = assessTierGate({ target: big, sessionId: 's-multi', editLines: 10, isFullWrite: false });
  assert.equal(vMultiSmall.verdict, 'allow');
  const vMultiHuge = assessTierGate({ target: big, sessionId: 's-multi', editLines: 45, isFullWrite: false });
  assert.equal(vMultiHuge.verdict, 'ask');
  assert.equal(vMultiHuge.reasonCode, 'large_file');
});

test('Phase 1+3: tier2-verify supports scratch tolerance, --working-tree, fast-first fail-fast, and --auto-review', (t) => {
  const { baseTmp, repo, env } = initGitRepo(t, {
    'src/app.mjs': 'export const add = (a, b) => a + b;\n',
    'test/app.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/app.mjs"; test("add", () => assert.equal(add(1, 2), 3));\n',
  });
  const wt = path.join(baseTmp, 'wt-t2');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/t2', wt, 'main');

  // Uncommitted edit + --working-tree passes without caching receipt
  fs.writeFileSync(path.join(wt, 'src/app.mjs'), 'export const add = (a, b) => a + b;\n// note\n');
  const wtPre = spawnSync(process.execPath, [
    TIER2_VERIFY, 'main', '--working-tree', '--verify', 'node --test test/app.test.mjs', '--cwd', wt, '--json',
  ], { encoding: 'utf8', env });
  assert.equal(wtPre.status, 0, wtPre.stderr);
  const wtJson = JSON.parse(wtPre.stdout);
  assert.equal(wtJson.verdict, 'PASS');
  assert.equal(wtJson.mode, 'working_tree');

  // Fail-fast stops at first failing Verify command before running the second test
  fs.writeFileSync(path.join(wt, 'test/fail.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("fails", () => assert.equal(1, 2));\n');
  const ffRes = spawnSync(process.execPath, [
    TIER2_VERIFY, 'main', '--working-tree',
    '--verify', 'node --test test/fail.test.mjs',
    '--verify', 'node --test test/app.test.mjs',
    '--cwd', wt, '--json',
  ], { encoding: 'utf8', env });
  assert.equal(ffRes.status, 1);
  const ffJson = JSON.parse(ffRes.stdout);
  assert.equal(ffJson.verifyResults.length, 1);
  assert.match(ffJson.verifyResults[0].command, /fail\.test\.mjs/);
  fs.rmSync(path.join(wt, 'test/fail.test.mjs'));

  // Committed change + untracked handoff-progress.md + risky auth file -> --auto-review PASS
  fs.mkdirSync(path.join(wt, 'src/auth'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src/auth/guard.mjs'), 'export const check = (t) => Boolean(t);\n');
  sh(wt, 'add', 'src/app.mjs', 'src/auth/guard.mjs');
  sh(wt, 'commit', '-qm', 'auth check');
  fs.writeFileSync(path.join(wt, 'handoff-progress.md'), '# progress\n');

  const autoPass = spawnSync(process.execPath, [
    TIER2_VERIFY, 'main', '--verify', 'node --test test/app.test.mjs', '--auto-review', '--cwd', wt, '--json',
  ], {
    encoding: 'utf8',
    env: { ...env, PIPELINE_AUTO_REVIEW_CMD: 'echo "VERDICT: PASS — verified invariants"', PIPELINE_AUTO_REVIEW_ID: 'anchasi-sim' },
  });
  assert.equal(autoPass.status, 0, autoPass.stderr);
  const autoJson = JSON.parse(autoPass.stdout);
  assert.equal(autoJson.verdict, 'PASS');
  assert.equal(autoJson.autoReview?.verdict, 'PASS');
  assert.ok(autoJson.advisories.some((a) => a.includes('ADVISORY_EPHEMERAL_SCRATCH')));
});

test('Phase 2: oracle-check catches TAUTOLOGICAL_ORACLE on base, proves real Red, runs micro-mutation, and leaks 0 worktrees', async (t) => {
  const { repo, env } = initGitRepo(t, {
    'src/math.mjs': 'export const clamp = (n, min, max) => n;\n',
    'test/math.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { clamp } from "../src/math.mjs"; test("base", () => assert.equal(clamp(5, 0, 10), 5));\n',
  });
  const baseSha = sh(repo, 'rev-parse', 'HEAD');
  const wtCountBefore = sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;

  // Branch A: Tautological test (1 + 1 === 2 passes on base!)
  sh(repo, 'checkout', '-qb', 'feat/tautological');
  fs.writeFileSync(path.join(repo, 'test/taut.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("always passes", () => assert.equal(1 + 1, 2));\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'tautological test');

  const tautRes = await runRedProof({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['node --test test/taut.test.mjs'] });
  assert.equal(tautRes.tautological, true);
  assert.equal(tautRes.verdict, 'TAUTOLOGICAL_ORACLE');

  const cliStrict = spawnSync(process.execPath, [
    PIPELINE_RUN, 'oracle-check', baseSha, '--verify', 'node --test test/taut.test.mjs', '--strict', '--cwd', repo, '--json',
  ], { encoding: 'utf8', env });
  assert.equal(cliStrict.status, 39);
  assert.equal(JSON.parse(cliStrict.stdout).redProof.verdict, 'TAUTOLOGICAL_ORACLE');

  // Branch B: Real feature + real tests -> RED_PROVEN + Micro-Mutation kills
  sh(repo, 'checkout', '-qb', 'feat/real', baseSha);
  fs.writeFileSync(path.join(repo, 'src/math.mjs'), 'export const clamp = (n, min, max) => {\n  if (n < min) return min;\n  if (n >= max) return max;\n  return n;\n};\n');
  fs.writeFileSync(path.join(repo, 'test/math.test.mjs'), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { clamp } from "../src/math.mjs";',
    'test("clamp bounds", () => {',
    '  assert.equal(clamp(-2, 0, 10), 0);',
    '  assert.equal(clamp(10, 0, 10), 10);',
    '  assert.equal(clamp(15, 0, 10), 10);',
    '  assert.equal(clamp(5, 0, 10), 5);',
    '});',
  ].join('\n'));
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'real clamp');

  const realRed = await runRedProof({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['node --test test/math.test.mjs'] });
  assert.equal(realRed.tautological, false);
  assert.equal(realRed.verdict, 'RED_PROVEN');

  const mut = await runMicroMutation({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['node --test test/math.test.mjs'] });
  assert.equal(mut.skipped, false);
  assert.ok(mut.total >= 1);

  const wtCountAfter = sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  assert.equal(wtCountAfter, wtCountBefore, 'shadow worktree must be pruned cleanly');
});

test('Phase 2: code-context + brief.mjs compile upstream exported signatures, repo-map, scoped baseline facts, and oracle proof', (t) => {
  const { repo, env } = initGitRepo(t, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/auth/session.mjs': 'export function createSession(userId, ttlSec) { return { userId, ttlSec }; }\n',
    'src/api/routes.mjs': 'export function registerRoutes(app) { return app; }\n',
    'test/auth.test.mjs': 'import test from "node:test";\nimport assert from "node:assert/strict";\nfunction makeSessionFixture() { return { userId: "u1" }; }\ntest("ok", () => assert.ok(makeSessionFixture()));\n',
  });
  sh(repo, 'commit', '--allow-empty', '-qm', 'empty marker');

  // Commit upstream T-01 work
  fs.writeFileSync(path.join(repo, 'src/auth/session.mjs'), [
    'export function createSession(userId, ttlSec) { return { userId, ttlSec }; }',
    'export function verifySessionSignature(token, secret) { return Boolean(token && secret); }',
  ].join('\n'));
  sh(repo, 'add', 'src/auth/session.mjs');
  sh(repo, 'commit', '-qm', 'feat(T-01): export verifySessionSignature');
  const t1Sha = sh(repo, 'rev-parse', 'HEAD');
  const baseSha = sh(repo, 'rev-parse', 'HEAD~2');

  const changeDir = path.join(repo, 'openspec', 'changes', 'add-session-guard');
  fs.mkdirSync(path.join(changeDir, 'specs', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(changeDir, '.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(changeDir, 'baseline-facts.md'), [
    '## Concept Owners',
    '- Session verification owner: `src/auth/session.mjs`',
    '## Unrelated UI Notes',
    '- Ignore sidebar CSS styles.',
    '## Invariants',
    '- API routes in `src/api/routes.mjs` must validate session expiry cleanly.',
  ].join('\n'));
  fs.writeFileSync(path.join(changeDir, 'specs', 'auth', 'spec.md'), [
    '## Purpose',
    'Verify session signatures cleanly across API route boundaries before returning protected data.',
    '## ADDED Requirements',
    '### Requirement: Route Session Guard',
    'The system SHALL verify session signatures.',
    '#### Scenario: SCEN-AUTH-01 Verify token',
    '- **WHEN** a request enters route guard',
    '- **THEN** `verifySessionSignature` returns boolean',
  ].join('\n'));
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), [
    '- [x] 1.1 T-01 Export session verifier',
    '  - Depends on: none',
    '  - Write scope: src/auth/session.mjs',
    '  - Verify with: `node --test test/auth.test.mjs`',
    '  - Scenarios: SCEN-AUTH-01',
    `  - Done: source=${t1Sha} review=worker`,
    '- [ ] 1.2 T-02 Wire route guard',
    '  - Depends on: T-01',
    '  - Write scope: src/api/routes.mjs',
    '  - Verify with: `node --test test/auth.test.mjs`',
    '  - Scenarios: SCEN-AUTH-01',
  ].join('\n'));

  // Generate repo-map
  const rmRes = spawnSync(process.execPath, [PIPELINE_RUN, 'repo-map', '--cwd', repo, '--write', '--json'], { encoding: 'utf8', env });
  assert.equal(rmRes.status, 0, rmRes.stderr);
  assert.ok(fs.existsSync(path.join(repo, 'openspec', 'repo-map.md')));
  assert.match(generateRepoMap(repo).markdown, /verifySessionSignature/);

  // Write oracle proof at current HEAD
  const tip = sh(repo, 'rev-parse', 'HEAD');
  writeOracleProof(repo, {
    tip,
    redProof: { skipped: false, verdict: 'RED_PROVEN', testedFiles: ['test/auth.test.mjs'] },
    mutation: { skipped: false, killed: 2, total: 2, survived: 0, scorePct: 100 },
  });
  assert.equal(readOracleProof(repo, tip).redProof.verdict, 'RED_PROVEN');

  // Check worker brief carries upstream exported signature + scoped baseline facts + test preamble
  const wBrief = spawnSync(process.execPath, [
    BRIEF, 'worker', '--change', 'add-session-guard', '--repo', repo, '--task', 'T-02', '--base', baseSha, '--json',
  ], { encoding: 'utf8', env });
  assert.equal(wBrief.status, 0, wBrief.stderr);
  const wPrompt = JSON.parse(wBrief.stdout).prompt;
  assert.match(wPrompt, /verifySessionSignature\(token, secret\)/);
  assert.match(wPrompt, /Relevant baseline invariants/);
  assert.doesNotMatch(wPrompt, /Ignore sidebar CSS styles/);

  // Check recon brief carries repo-map and tier2-review brief carries oracle proof
  const reconRes = spawnSync(process.execPath, [
    BRIEF, 'recon', '--change', 'add-session-guard', '--repo', repo, '--goal', 'Verify API session signature flow', '--json',
  ], { encoding: 'utf8', env });
  assert.equal(reconRes.status, 0, reconRes.stderr);
  assert.match(JSON.parse(reconRes.stdout).prompt, /Living Repo Map/);

  const revRes = spawnSync(process.execPath, [BRIEF, 'tier2-review', '--change', 'add-session-guard', '--repo', repo, '--base', baseSha, '--json'], { encoding: 'utf8', env });
  assert.equal(revRes.status, 0, revRes.stderr);
  assert.match(JSON.parse(revRes.stdout).prompt, /Deterministic Oracle Proof/);
  assert.equal(parseReviewVerdict('Checked invariants.\nVERDICT: PASS - clean diff').verdict, 'PASS');
  assert.match(extractRelevantBaselineFacts('## Invariants\n- Keep src/api fast.\n## Noise\n- Skip.', ['src/api/routes.mjs']), /Invariants/);
  assert.match(extractExportedSignatures('export const X = 1;\nexport async function run(a) {}', '.mjs'), /export async function run\(a\)/);
});

test('Phase 3: freeze-check --light routes parallel-tier2 and execute supervisor runs diamond DAG with auto-steer', async (t) => {
  const { repo, env } = initGitRepo(t, {
    'src/a.mjs': 'export const a = () => 1;\n',
    'src/b.mjs': 'export const b = () => 2;\n',
    'src/c.mjs': 'export const c = () => 3;\n',
    'test/a.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(a(), 1));\n',
    'test/b.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { b } from "../src/b.mjs"; test("b", () => assert.equal(b(), 2));\n',
    'test/c.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; import { b } from "../src/b.mjs"; import { c } from "../src/c.mjs"; test("c", () => assert.equal(a() + b() + c(), 6));\n',
  });

  const changeDir = path.join(repo, 'openspec', 'changes', 'light-dag');
  fs.mkdirSync(path.join(changeDir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(changeDir, '.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(changeDir, 'specs', 'core', 'spec.md'), [
    '## Purpose',
    'Execute light parallel Tier 2 modules and join their outputs cleanly in downstream integration.',
    '## ADDED Requirements',
    '### Requirement: Light Parallel Math',
    'The system SHALL upgrade a, b, and c deterministically.',
    '#### Scenario: SCEN-CORE-01 Module A returns 10',
    '- **WHEN** a() runs',
    '- **THEN** returns 10',
    '#### Scenario: SCEN-CORE-02 Module B returns 20',
    '- **WHEN** b() runs',
    '- **THEN** returns 20',
    '#### Scenario: SCEN-CORE-03 Join C sums a+b+c',
    '- **WHEN** c() runs',
    '- **THEN** total equals 43',
  ].join('\n'));
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), [
    '- [ ] 1.1 T-01 Update a',
    '  - Depends on: none',
    '  - Write scope: src/a.mjs, test/a.test.mjs',
    '  - Entry: src/a.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/a.test.mjs`',
    '  - Scenarios: SCEN-CORE-01',
    '- [ ] 1.2 T-02 Update b',
    '  - Depends on: none',
    '  - Write scope: src/b.mjs, test/b.test.mjs',
    '  - Entry: src/b.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/b.test.mjs`',
    '  - Scenarios: SCEN-CORE-02',
    '- [ ] 2.1 T-03 Wire c',
    '  - Depends on: T-01, T-02',
    '  - Write scope: src/c.mjs, test/c.test.mjs',
    '  - Entry: src/c.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/c.test.mjs`',
    '  - Scenarios: SCEN-CORE-03',
  ].join('\n'));
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'freeze light parallel tier2 contract');

  const freezeRes = spawnSync(process.execPath, [FREEZE_CHECK, changeDir, '--light', '--json'], { encoding: 'utf8', env });
  assert.equal(freezeRes.status, 0, freezeRes.stdout + freezeRes.stderr);
  const freezeJson = JSON.parse(freezeRes.stdout);
  assert.equal(freezeJson.mode, 'light');
  assert.equal(freezeJson.route, 'parallel-tier2');
  assert.equal(resolveExecutionMode(changeDir, 'auto'), 'light');

  const dryRes = spawnSync(process.execPath, [PIPELINE_RUN, 'execute', changeDir, '--dry-run', '--json'], { encoding: 'utf8', env });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryJson = JSON.parse(dryRes.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.route, 'parallel-tier2');
  assert.deepEqual(dryJson.ready, ['T-01', 'T-02']);

  // Mock driver: T-01 deliberately writes broken test first to trigger auto-steer recovery on attempt 2!
  const mockDriver = {
    async runTask({ task, worktree, attempt }) {
      const commitWithRole = (msg) => {
        const res = spawnSync('git', ['commit', '-qm', msg, '-m', 'Pipeline-Role: gongbu'], {
          cwd: worktree,
          encoding: 'utf8',
          env: { ...process.env, PASEO_AGENT_ID: '11111111-1111-4111-8111-111111111111' },
        });
        if (res.status !== 0) throw new Error(res.stderr || res.stdout);
      };
      if (task.id === 'T-01') {
        fs.writeFileSync(path.join(worktree, 'src/a.mjs'), `export const a = () => ${attempt === 1 ? 999 : 10};\n`);
        fs.writeFileSync(path.join(worktree, 'test/a.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(a(), 10));\n');
        sh(worktree, 'add', '.');
        commitWithRole(`feat(T-01): attempt ${attempt}`);
      } else if (task.id === 'T-02') {
        fs.writeFileSync(path.join(worktree, 'src/b.mjs'), 'export const b = () => 20;\n');
        fs.writeFileSync(path.join(worktree, 'test/b.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { b } from "../src/b.mjs"; test("b", () => assert.equal(b(), 20));\n');
        sh(worktree, 'add', '.');
        commitWithRole('feat(T-02): b=20');
      } else if (task.id === 'T-03') {
        fs.writeFileSync(path.join(worktree, 'src/c.mjs'), 'export const c = () => 13;\n');
        fs.writeFileSync(path.join(worktree, 'test/c.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; import { b } from "../src/b.mjs"; import { c } from "../src/c.mjs"; test("c", () => assert.equal(a() + b() + c(), 43));\n');
        sh(worktree, 'add', '.');
        commitWithRole('feat(T-03): join sum=43');
      }
      return { ok: true };
    },
  };

  const execOut = await runExecute({ changeDir, mode: 'light', workerCap: 2, maxSteers: 1, base: 'main', driver: mockDriver });
  assert.equal(execOut.ok, true, JSON.stringify(execOut, null, 2));
  assert.equal(execOut.allDone, true);
  assert.equal(execOut.wavesExecuted.length, 2);
  assert.deepEqual(execOut.wavesExecuted[0].merged.sort(), ['T-01', 'T-02']);
  assert.deepEqual(execOut.wavesExecuted[1].merged, ['T-03']);
  const t1Out = execOut.taskOutcomes.find((o) => o.taskId === 'T-01');
  assert.equal(t1Out.steered, 1);
  assert.equal(execOut.closure?.kind, 'tier2-verify');
  assert.equal(execOut.closure?.verdict, 'PASS');
});
