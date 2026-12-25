import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test, { before, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkContractStructure } from '../lib/openspec.mjs';
import { buildScorecard } from '../lib/scorecard.mjs';
import { buildProofOfWork, renderProofOfWorkMarkdown } from '../lib/proof-of-work.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(PIPELINE_DIR, '..', '..');
const PLUGIN_DIR = path.join(PIPELINE_DIR, 'plugin');
const BRIEF_CLI = path.join(PIPELINE_DIR, 'brief.mjs');
const PIPELINE_CLI = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

let outDir;
let wdMod;
let stateMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-w1-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  wdMod = load(path.join(outDir, 'server', 'watchdog.js'));
});

after(() => {
  if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
});

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function git(cwd, args) {
  const res = execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
  return String(res || '').trim();
}

function initRepo(dir) {
  git(dir, ['init', '-b', 'main']);
  writeFile(dir, 'README.md', '# Sample\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
}

test('SCEN-W1-01: two-stage reviewer brief preserves lines 1-3, Recheck Delta Scope, and parser compatibility', (t) => {
  const repo = mkTmp('paseo-w1-01-');
  const telFile = path.join(repo, 'metrics.jsonl');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initRepo(repo);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-b', 'feat/two-stage']);
  writeFile(repo, 'src/service.mjs', 'export const run = () => 1;\n');
  git(repo, ['add', 'src/service.mjs']);
  git(repo, ['commit', '-m', 'add service']);
  const r1Sha = git(repo, ['rev-parse', 'HEAD']);
  writeFile(repo, 'src/service.mjs', 'export const run = () => 2;\n');
  writeFile(repo, 'findings.md', '- [P1] src/service.mjs:1: expected return value 2\n');
  git(repo, ['add', 'src/service.mjs']);
  git(repo, ['commit', '-m', 'fix service']);

  const res = spawnSync(
    process.execPath,
    [BRIEF_CLI, 'tier2-review', '--repo', repo, '--base', baseSha, '--prev-sha', r1Sha, '--findings', path.join(repo, 'findings.md'), '--json'],
    { cwd: repo, encoding: 'utf8', env: { ...GIT_ENV, PIPELINE_TELEMETRY_FILE: telFile } },
  );
  assert.equal(res.status, 0, res.stderr);
  const { prompt } = JSON.parse(res.stdout);
  assert.match(prompt, /Stage 1: Spec & Contract Compliance/);
  assert.match(prompt, /Stage 2: Engineering Quality & 4 Safety Baselines/);
  assert.match(prompt, /First line: `PASS` \| `BLOCKED` \| `INCOMPLETE`/);
  assert.match(prompt, /Advisory evidence for the human's merge decision/);
  assert.match(prompt, /Counts: P0=<n> P1=<n> P2=<n>/);
  assert.match(prompt, /Recheck Delta Scope/);

  const headingReport = [
    'BLOCKED',
    "Advisory evidence for the human's merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.",
    'Counts: P0=0 P1=2 P2=1',
    '## Stage 1: Spec & Contract Compliance',
    '- SCEN-W1-01: NOT_MET at skills/paseo-pipeline/brief.mjs:215',
    '### P1 Blockers',
    '- Missing negative assertion in skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs:40',
    '## Stage 2: Engineering Quality & 4 Safety Baselines',
    'P1: Unchecked null branch in skills/paseo-pipeline/lib/scorecard.mjs:120',
    '```md',
    'P0: fake finding inside fenced block src/fake.mjs:1',
    '```',
    '### P2 Advisories (non-blocking)',
    '- Minor wording nit in docs/tier2-reviewer-brief.md:10',
  ].join('\n');

  const v = wdMod.parseReviewVerdictText(headingReport);
  assert.equal(v.verdict, 'BLOCKED');
  assert.deepEqual(v.counts, { p0: 0, p1: 2, p2: 1 });
  const findings = wdMod.parseReviewFindingsText(headingReport);
  assert.ok(findings.some((f) => f.severity === 'P1' && f.location.includes('wave1-high-roi-gaps.test.mjs:40')));
  assert.ok(findings.some((f) => f.severity === 'P1' && f.location.includes('scorecard.mjs:120')));
  assert.ok(findings.some((f) => f.severity === 'P2' && f.location.includes('tier2-reviewer-brief.md:10')));
  assert.equal(findings.some((f) => f.location.includes('fake.mjs')), false);

  const escalated = wdMod.parseReviewVerdictText([
    'PASS',
    "Advisory evidence for the human's merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.",
    'Counts: P0=0 P1=1 P2=0',
  ].join('\n'));
  assert.equal(escalated.verdict, 'BLOCKED');
});

test('SCEN-W1-02: mechanical linters catch placeholders and broken links in <500ms with zero false positives', (t) => {
  const repo = mkTmp('paseo-w1-02-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  writeFile(repo, 'docs/real.md', '# Real\n');
  writeFile(repo, 'docs/guide.md', 'See [missing](no-such.md#frag) and [real](real.md#top) and [ext](https://example.com) and [mail](mailto:a@b.c) and [file](file:///tmp/x) and [anchor](#local).\n');

  const changeDir = path.join(repo, 'openspec', 'changes', 'bad-lint');
  writeFile(repo, 'openspec/changes/bad-lint/specs/bad/spec.md', [
    '## Purpose',
    'Verify placeholder and link linting.',
    '### Requirement: Demo',
    '#### Scenario: SCEN-BL-01',
    '- **WHEN** <R1..R5> is supplied',
    '- **THEN** TODO: replace me',
    '- **AND** backticked `<R1..R5>` and `<TBD>` are ignored',
    '```md',
    '- **WHEN** <TODO> inside fence',
    '[ignored](missing-in-fence.md)',
    '```',
    'See [broken](missing-in-spec.md#s1) and [ok](../../../../../docs/real.md#h).',
  ].join('\n'));
  writeFile(repo, 'openspec/changes/bad-lint/tasks.md', [
    '# Tasks',
    '- [ ] 1.1 T-01 Check docs',
    '  - Write scope: docs/guide.md',
    '  - Scenarios: SCEN-BL-01',
  ].join('\n'));

  const start = performance.now();
  const res = checkContractStructure({ dir: changeDir, repoRoot: repo });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 500, `linter took ${elapsed}ms (>500ms)`);
  assert.equal(res.ok, false);
  const placeholderErrs = res.errors.filter((e) => e.code === 'ERR_UNRESOLVED_PLACEHOLDER');
  const linkErrs = res.errors.filter((e) => e.code === 'ERR_BROKEN_DOC_LINK');
  assert.equal(placeholderErrs.length, 2, JSON.stringify(placeholderErrs));
  assert.equal(linkErrs.length, 2, JSON.stringify(linkErrs));
  assert.ok(linkErrs.some((e) => e.message.includes('missing-in-spec.md')));
  assert.ok(linkErrs.some((e) => e.message.includes('no-such.md')));
  assert.equal(linkErrs.some((e) => /example\.com|mailto:|file:\/\/|#local|missing-in-fence/.test(e.message)), false);

  // Zero false positives on current repository specs
  const realChangeDir = path.join(REPO_ROOT, 'openspec', 'changes', 'wave1-high-roi-gaps');
  if (fs.existsSync(realChangeDir)) {
    const realStart = performance.now();
    const realCheck = checkContractStructure({ dir: realChangeDir, repoRoot: REPO_ROOT });
    assert.ok(performance.now() - realStart < 500);
    assert.equal(realCheck.errors.some((e) => e.code === 'ERR_UNRESOLVED_PLACEHOLDER' || e.code === 'ERR_BROKEN_DOC_LINK'), false, JSON.stringify(realCheck.errors));
  }
  const specDirs = fs.readdirSync(path.join(REPO_ROOT, 'openspec', 'specs'), { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const d of specDirs) {
    const probeRoot = mkTmp('paseo-w1-spec-probe-');
    try {
      const probeChange = path.join(probeRoot, 'openspec', 'changes', d.name);
      fs.cpSync(path.join(REPO_ROOT, 'openspec', 'specs', d.name), path.join(probeChange, 'specs', d.name), { recursive: true });
      writeFile(probeRoot, `openspec/changes/${d.name}/tasks.md`, '# Tasks\n');
      const checked = checkContractStructure({ dir: probeChange, repoRoot: probeRoot });
      assert.equal(
        checked.errors.some((e) => e.code === 'ERR_UNRESOLVED_PLACEHOLDER'),
        false,
        `false positive placeholder in openspec/specs/${d.name}: ${JSON.stringify(checked.errors)}`,
      );
    } finally {
      fs.rmSync(probeRoot, { recursive: true, force: true });
    }
  }
});

test('SCEN-W1-03: test telemetry isolation check catches prod writes and warns on unisolated spawns', (t) => {
  const repo = mkTmp('paseo-w1-03-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const badProdPath = ['/Users/x', '.paseo', 'harness-metrics.jsonl'].join('/');
  writeFile(repo, 'test/direct-write.test.mjs', `import fs from 'node:fs';\nfs.appendFileSync('${badProdPath}', '{}');\n`);
  writeFile(repo, 'test/multiline-write.test.mjs', `import fs from 'node:fs';\nfs.appendFileSync(\n  '${badProdPath}',\n  '{}'\n);\n`);
  writeFile(repo, 'test/separate-read.test.mjs', `import fs from 'node:fs';\n// PASEO_HOME\nfs.writeFileSync('a.txt', 'x');\nfs.readFileSync('${badProdPath}', 'utf8');\n`);
  writeFile(repo, 'test/separate-read-no-semi.test.mjs', `import fs from 'node:fs'\nprocess.env.PIPELINE_TELEMETRY = 'off'\nfs.writeFileSync('a.txt', 'x')\nfs.readFileSync('${badProdPath}', 'utf8')\n`);
  const badJoinArgs = ['os.homedir()', "'.paseo'", "'harness-metrics.jsonl'"].join(', ');
  writeFile(repo, 'test/multiline-join-write.test.mjs', `import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nfs.appendFileSync(\n  path.join(${badJoinArgs}),\n  '{}'\n);\n`);
  writeFile(repo, 'test/unisolated.test.mjs', "import { spawnSync } from 'node:child_process';\nspawnSync('node', ['skills/paseo-pipeline/pipeline-run.mjs', 'scorecard']);\n");
  writeFile(repo, 'test/isolated.test.mjs', "import { spawnSync } from 'node:child_process';\nspawnSync('node', ['skills/paseo-pipeline/pipeline-run.mjs', 'scorecard'], { env: { ...process.env, PIPELINE_TELEMETRY_FILE: '/tmp/m.jsonl' } });\n");
  const changeDir = path.join(repo, 'openspec', 'changes', 'tel-lint');
  writeFile(repo, 'openspec/changes/tel-lint/specs/t/spec.md', '## Purpose\nTelemetry isolation check.\n### Requirement: T\n#### Scenario: SCEN-TL-01\n- **WHEN** tests run\n- **THEN** production telemetry stays clean\n');
  writeFile(repo, 'openspec/changes/tel-lint/tasks.md', [
    '# Tasks',
    '- [ ] 1.1 T-01 Audit tests',
    '  - Write scope: test/direct-write.test.mjs, test/multiline-write.test.mjs, test/separate-read.test.mjs, test/separate-read-no-semi.test.mjs, test/multiline-join-write.test.mjs, test/unisolated.test.mjs, test/isolated.test.mjs',
    '  - Scenarios: SCEN-TL-01',
  ].join('\n'));

  const res = checkContractStructure({ dir: changeDir, repoRoot: repo });
  assert.equal(res.errors.some((e) => e.code === 'ERR_TEST_PROD_TELEMETRY_WRITE' && e.message.includes('direct-write.test.mjs')), true);
  assert.equal(res.errors.some((e) => e.code === 'ERR_TEST_PROD_TELEMETRY_WRITE' && e.message.includes('multiline-write.test.mjs')), true);
  assert.equal(res.errors.some((e) => e.code === 'ERR_TEST_PROD_TELEMETRY_WRITE' && e.message.includes('multiline-join-write.test.mjs')), true);
  assert.equal(res.errors.some((e) => e.message.includes('separate-read.test.mjs')), false);
  assert.equal(res.errors.some((e) => e.message.includes('separate-read-no-semi.test.mjs')), false);
  assert.equal(res.advisories.some((a) => a.startsWith('ADVISORY_TEST_TELEMETRY_UNISOLATED:') && a.includes('unisolated.test.mjs')), true);
  assert.equal(res.advisories.some((a) => /\bisolated\.test\.mjs\b/.test(a)), false);
  assert.equal(res.errors.some((e) => /\bisolated\.test\.mjs\b/.test(e.message)), false);
});

test('SCEN-W1-04: readAgentUsageSnapshot handles real SDK AgentUsage shapes and watchdog emits telemetry', async (t) => {
  const root = mkTmp('paseo-w1-04-');
  const home = path.join(root, 'home');
  const telFile = path.join(root, 'metrics.jsonl');
  const repo = path.join(root, 'app');
  const wt = path.join(root, 'app-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const prevHome = process.env.PASEO_HOME;
  const prevTel = process.env.PIPELINE_TELEMETRY_FILE;
  process.env.PASEO_HOME = home;
  process.env.PIPELINE_TELEMETRY_FILE = telFile;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = prevHome;
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY_FILE; else process.env.PIPELINE_TELEMETRY_FILE = prevTel;
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Direct readAgentUsageSnapshot tests against SDK shape { agent?: { lastUsage?: AgentUsage } }
  const makePaseo = (refreshFn) => ({ agents: { ref: () => ({ refresh: refreshFn }) } });
  const snapFull = await wdMod.readAgentUsageSnapshot(makePaseo(async () => ({
    agent: {
      lastUsage: {
        inputTokens: 12000,
        cachedInputTokens: 4000,
        outputTokens: 1500,
        totalCostUsd: 0.145,
        contextWindowUsedTokens: 32000,
        contextWindowMaxTokens: 100000,
      },
    },
  })), 'ag-1');
  assert.deepEqual(snapFull, {
    inputTokens: 12000,
    cachedInputTokens: 4000,
    outputTokens: 1500,
    totalCostUsd: 0.145,
    contextWindowUsedTokens: 32000,
    contextWindowMaxTokens: 100000,
    contextPct: 32,
  });

  // Zero contextWindowMaxTokens -> omit contextPct
  const snapZeroMax = await wdMod.readAgentUsageSnapshot(makePaseo(async () => ({
    agent: { lastUsage: { inputTokens: 100, contextWindowUsedTokens: 50, contextWindowMaxTokens: 0 } },
  })), 'ag-2');
  assert.deepEqual(snapZeroMax, { inputTokens: 100, contextWindowUsedTokens: 50, contextWindowMaxTokens: 0 });

  // Missing agent / empty lastUsage / rejected refresh -> null without throwing
  assert.equal(await wdMod.readAgentUsageSnapshot(makePaseo(async () => null), 'ag-3'), null);
  assert.equal(await wdMod.readAgentUsageSnapshot(makePaseo(async () => ({ agent: {} })), 'ag-4'), null);
  assert.equal(await wdMod.readAgentUsageSnapshot(makePaseo(async () => { throw new Error('rpc down'); }), 'ag-5'), null);

  // End-to-end emission on change_turn_audit and lease_turn_completed
  initRepo(repo);
  git(repo, ['worktree', 'add', '-b', 'feat/d5-emit', wt, 'main']);
  writeFile(wt, 'src/a.mjs', 'export const a = 1;\n');
  git(wt, ['add', 'src/a.mjs']);
  git(wt, ['commit', '-m', 'add a']);
  const wtGitDir = path.resolve(wt, git(wt, ['rev-parse', '--git-dir']));
  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  store.upsertAgent({
    agentId: 'main-ag',
    parentAgentId: null,
    workspaceId: 'ws-1',
    cwd: wt,
    repoRoot: repo,
    wtRoot: wt,
    branch: 'feat/d5-emit',
    role: 'shangshu',
    access: 'writer',
    isOrchestrator: true,
    providerPair: 'anthropic/test',
    title: 'main',
    sliceKey: null,
    startedAt: now - 5000,
    lastActivityAt: now - 5000,
    inTurn: true,
    stallHandled: false,
  });
  const mockPaseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            lastUsage: {
              inputTokens: 8000,
              outputTokens: 900,
              totalCostUsd: 0.08,
              contextWindowUsedTokens: 25000,
              contextWindowMaxTokens: 100000,
            },
          },
        }),
        timeline: { refetch: async () => ({ entries: [] }) },
        send: async () => {},
      }),
    },
  };
  await wdMod.auditMainSessionTurn(
    { id: 'main-ag', cwd: wt, provider: 'anthropic', parentAgentId: null, workspaceId: 'ws-1', title: 'main', background: false, metadata: {} },
    store.getAgent('main-ag'),
    now - 4200,
    mockPaseo,
    store,
  );
  store.upsertLease({
    key: store.leaseKey(wt, 'lease-ag'),
    slug: 't1',
    repoRoot: repo,
    worktree: wt,
    gitDir: wtGitDir,
    branch: 'feat/d5-emit',
    role: 'gongbu',
    agentId: 'lease-ag',
    parentAgentId: null,
    scopes: ['src/a.mjs'],
    baselineHashes: {},
    baselineDirty: [],
    status: 'running',
    createdAt: now - 3000,
    updatedAt: now - 3000,
  });
  await wdMod.auditLeaseTurn(store.getLease(store.leaseKey(wt, 'lease-ag')), { kind: 'completed' }, mockPaseo, store, now - 2500);

  // Also exercise finishReview via handleTurnAfter so review_completed telemetry has a regression oracle
  const headSha = git(wt, ['rev-parse', 'HEAD']);
  store.upsertAgent({
    agentId: 'rev-ag',
    parentAgentId: 'main-ag',
    workspaceId: 'ws-rev',
    cwd: wt,
    repoRoot: repo,
    wtRoot: wt,
    branch: 'feat/d5-emit',
    role: 'anchasi',
    access: 'reviewer',
    isOrchestrator: false,
    providerPair: 'openai/test',
    title: 'review',
    sliceKey: null,
    startedAt: now - 3500,
    lastActivityAt: now - 3500,
    inTurn: true,
    stallHandled: false,
  });
  store.upsertReview({
    key: store.reviewKey(repo, 'feat/d5-emit', headSha),
    repoRoot: repo,
    sourceWorktree: wt,
    reviewWorktree: wt,
    workspaceId: null,
    branch: 'feat/d5-emit',
    baseBranch: 'main',
    sha: headSha,
    change: null,
    agentId: 'rev-ag',
    parentAgentId: 'main-ag',
    providerPair: 'openai/test',
    status: 'running',
    round: 1,
    createdAt: now - 3500,
    updatedAt: now - 3500,
  });
  await wdMod.handleTurnAfter(
    {
      agent: { id: 'rev-ag', cwd: wt, provider: 'openai', parentAgentId: 'main-ag', workspaceId: 'ws-rev', title: 'review', background: true, metadata: {} },
      outcome: { kind: 'failed', error: { message: 'reviewer terminated for test' } },
    },
    mockPaseo,
    store,
    {},
  );

  const emitted = fs.readFileSync(telFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const auditRow = emitted.find((r) => r.event === 'change_turn_audit');
  const leaseRow = emitted.find((r) => r.event === 'lease_turn_completed');
  const reviewRow = emitted.find((r) => r.event === 'review_completed');
  assert.ok(auditRow);
  assert.equal(auditRow.agentId, 'main-ag');
  assert.equal(typeof auditRow.turnDurationMs, 'number');
  assert.equal(auditRow.usage.contextPct, 25);
  assert.equal(auditRow.usage.totalCostUsd, 0.08);
  assert.ok(leaseRow);
  assert.equal(leaseRow.agentId, 'lease-ag');
  assert.equal(typeof leaseRow.turnDurationMs, 'number');
  assert.equal(leaseRow.usage.contextPct, 25);
  assert.ok(reviewRow);
  assert.equal(reviewRow.agentId, 'rev-ag');
  assert.equal(typeof reviewRow.turnDurationMs, 'number');
  assert.equal(reviewRow.usage.contextPct, 25);
  assert.equal(reviewRow.usage.totalCostUsd, 0.08);
});

test('SCEN-W1-05: scorecard deduplicates cumulative AgentUsage per (branch, agentId) and returns null when empty', (t) => {
  const tmp = mkTmp('paseo-w1-05-');
  const repo = path.join(tmp, 'real-app');
  fs.mkdirSync(repo, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  initRepo(repo);

  const now = Date.now();
  const telFile = path.join(tmp, 'metrics.jsonl');
  const rows = [
    // Polluted fixture row (must be filtered out)
    { ts: now - 1000, event: 'change_turn_audit', repo: 'repo', branch: 'feat/x', agentId: 'a1', usage: { totalCostUsd: 99, contextPct: 99 } },
    // Branch A, Agent 1: two cumulative snapshots -> must NOT sum (keep max 0.30, peak 38%)
    { ts: now - 5000, event: 'change_turn_audit', repo: 'real-app', branch: 'feat/a', agentId: 'ag-1', turnDurationMs: 1000, usage: { inputTokens: 1000, outputTokens: 200, totalCostUsd: 0.12, contextWindowUsedTokens: 20000, contextWindowMaxTokens: 100000 } },
    { ts: now - 4000, event: 'change_turn_audit', repo: 'real-app', branch: 'feat/a', agentId: 'ag-1', turnDurationMs: 3000, usage: { inputTokens: 2500, outputTokens: 500, totalCostUsd: 0.30, contextWindowUsedTokens: 38000, contextWindowMaxTokens: 100000 } },
    // Branch A, Agent 2 (reviewer): separate agent on same branch (0.10, 22%)
    { ts: now - 3000, event: 'review_completed', repo: 'real-app', branch: 'feat/a', agentId: 'rev-1', turnDurationMs: 2000, usage: { inputTokens: 800, outputTokens: 100, totalCostUsd: 0.10, contextPct: 22 } },
    // Branch B, Agent 3: second branch (0.20, 35%)
    { ts: now - 2000, event: 'lease_turn_completed', repo: 'real-app', branch: 'feat/b', agentId: 'ag-3', turnDurationMs: 4000, usage: { inputTokens: 1500, outputTokens: 300, totalCostUsd: 0.20, contextPct: 35 } },
  ];
  fs.writeFileSync(telFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const card = buildScorecard({ days: 7, repo, telemetryFile: telFile, now });
  assert.equal(card.telemetry.filteredFixtureRows, 1);
  assert.equal(card.d5.usageSamples, 3);
  assert.equal(card.d5.totalCostUsd, 0.6); // 0.30 + 0.10 + 0.20 (NOT 0.72)
  assert.equal(card.d5.avgCostPerBranchUsd, 0.3); // 0.60 / 2 branches
  assert.equal(card.d5.tokenCostPerChange, 0.3);
  assert.equal(card.d5.peakContextPct, 38);
  assert.equal(card.d5.p90ContextPct, 38);
  assert.equal(card.d5.contextSweetSpotPct, 40);
  assert.equal(card.d5.contextSweetSpotStatus, 'WITHIN_SWEET_SPOT');
  assert.equal(card.d5.avgTurnDurationMs, 2500);

  // Duration-only telemetry (zero usage samples) -> honest null / UNVERIFIED for all D5 usage metrics including avgTurnDurationMs
  const durOnlyTel = path.join(tmp, 'dur-only.jsonl');
  fs.writeFileSync(durOnlyTel, `${JSON.stringify({ ts: now - 1000, event: 'change_turn_audit', repo: 'real-app', branch: 'feat/c', agentId: 'ag-9', turnDurationMs: 1500 })}\n`, 'utf8');
  const durOnlyCard = buildScorecard({ days: 7, repo, telemetryFile: durOnlyTel, now });
  assert.equal(durOnlyCard.d5.usageSamples, 0);
  assert.equal(durOnlyCard.d5.totalCostUsd, null);
  assert.equal(durOnlyCard.d5.avgCostPerBranchUsd, null);
  assert.equal(durOnlyCard.d5.peakContextPct, null);
  assert.equal(durOnlyCard.d5.p90ContextPct, null);
  assert.equal(durOnlyCard.d5.contextSweetSpotStatus, 'UNVERIFIED');
  assert.equal(durOnlyCard.d5.avgTurnDurationMs, null);
});

test('SCEN-W1-06: proof-of-work renders D5 telemetry fields and principles doc keeps D6/D8 PLANNED', (t) => {
  const tmp = mkTmp('paseo-w1-06-');
  const repo = path.join(tmp, 'app');
  fs.mkdirSync(repo, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  initRepo(repo);
  git(repo, ['checkout', '-b', 'feat/pow-d5']);
  writeFile(repo, 'src/ok.mjs', 'export const ok = true;\n');
  git(repo, ['add', 'src/ok.mjs']);
  git(repo, ['commit', '-m', 'ok']);

  const telFile = path.join(tmp, 'metrics.jsonl');
  const now = Date.now();
  fs.writeFileSync(telFile, `${[
    { ts: now - 2000, event: 'change_turn_audit', repo: 'app', branch: 'feat/pow-d5', agentId: 'a1', delegated: true, turnDurationMs: 1800, usage: { totalCostUsd: 0.25, contextWindowUsedTokens: 31000, contextWindowMaxTokens: 100000 } },
    { ts: now - 1000, event: 'change_turn_audit', repo: 'app', branch: 'feat/pow-d5', agentId: 'a1', delegated: true, turnDurationMs: 2200, usage: { totalCostUsd: 0.42, contextWindowUsedTokens: 39000, contextWindowMaxTokens: 100000 } },
  ].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const pow = buildProofOfWork({ base: 'main', cwd: repo, telemetryFile: telFile });
  assert.equal(pow.telemetrySummary.peakContextPct, 39);
  assert.equal(pow.telemetrySummary.estCostUsd, 0.42);
  assert.equal(pow.telemetrySummary.avgTurnDurationMs, 2000);
  const md = renderProofOfWorkMarkdown(pow);
  assert.match(md, /peakContextPct=39\.0%/);
  assert.match(md, /estCostUsd=\$0\.4200/);
  assert.match(md, /avgTurnDurationMs=2000ms/);

  // Branch without telemetry -> null, never fabricated
  const powEmpty = buildProofOfWork({ base: 'main', cwd: repo, telemetryFile: path.join(tmp, 'none.jsonl') });
  assert.equal(powEmpty.telemetrySummary, null);

  // Verify north-star principles doc status alignment
  const docText = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'architecture', 'harness-principles-and-north-star.md'), 'utf8');
  assert.match(docText, /\*\*D5.*已采集.*AgentUsage/s);
  assert.match(docText, /\*\*D6.*\[PLANNED/s);
  assert.match(docText, /\*\*D8.*\[PLANNED/s);

  // CLI smoke check with isolated PIPELINE_TELEMETRY_FILE
  const cliRes = spawnSync(process.execPath, [PIPELINE_CLI, 'proof-of-work', 'main', '--cwd', repo, '--json'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...GIT_ENV, PIPELINE_TELEMETRY_FILE: telFile },
  });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.telemetrySummary.estCostUsd, 0.42);
});
