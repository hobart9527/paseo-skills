import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SHARED_POLICY as HOOK_POLICY, resolveReadOnlyModeForProvider as hookResolveReadOnly } from '../lib/hook-core.mjs';
import { runTier2Verify } from '../tier2-verify.mjs';
import { buildCandidateShasForCommit, partitionPushSegments } from '../hooks/pre-merge-commit-gate.mjs';
import { writeChangeBinding } from '../lib/openspec.mjs';
import { gitDirOf } from '../lib/git.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');
const HOOK_PATH = path.join(SKILL_ROOT, 'hooks', 'tool-guard-hook.mjs');
const PRE_PUSH_GATE = path.join(SKILL_ROOT, 'hooks', 'pre-merge-commit-gate.mjs');
const CLI = path.join(SKILL_ROOT, 'pipeline-run.mjs');
const POLICY_JSON = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), 'utf8'));

// Empirically verified Paseo v0.22.4 provider mode catalogs.
const VERIFIED_PROVIDER_MODES = {
  antigravity: new Set(['default', 'accept-edits', 'auto', 'plan', 'full-access']),
  claude: new Set(['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions']),
  codex: new Set(['auto', 'auto-review', 'full-access']),
};

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  PIPELINE_TELEMETRY: '0',
};

let outDir;
let cfgMod;
let stateMod;
let guardsMod;
let schedMod;
let toolsMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-w2a4-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  for (const j of ['roles.json', 'policy.json']) {
    fs.copyFileSync(path.join(PLUGIN_DIR, 'server', j), path.join(outDir, 'server', j));
  }
  for (const name of ['config', 'state', 'guards', 'scheduler', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  cfgMod = req(path.join(outDir, 'server', 'config.js'));
  stateMod = req(path.join(outDir, 'server', 'state.js'));
  guardsMod = req(path.join(outDir, 'server', 'guards.js'));
  schedMod = req(path.join(outDir, 'server', 'scheduler.js'));
  toolsMod = req(path.join(outDir, 'server', 'tools.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function makeTempEnv(t, prefix = 'paseo-w2a4-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  const stateFile = path.join(home, 'pipeline-control-state.json');
  const healthFile = path.join(home, 'provider-health.json');
  const profiles = [
    { id: 'agent_profile_chanpin', name: '产品', provider: 'antigravity', model: 'gemini-4-hydrogen', modeId: 'full-access' },
    { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt-5', modeId: 'full-access' },
    { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'sonnet', modeId: 'auto' },
    { id: 'agent_profile_hanlin', name: '翰林', provider: 'openai', model: 'writer', modeId: 'auto' },
  ];
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: profiles } }));
  return { dir, repo, home, stateFile, healthFile };
}

function runPrePush(cwd, remoteSha, localSha, env = {}) {
  return spawnSync(process.execPath, [PRE_PUSH_GATE, '--hook=pre-push'], {
    cwd,
    input: `refs/heads/main ${localSha} refs/heads/main ${remoteSha}\n`,
    encoding: 'utf8',
    env: { ...GIT_ENV, ...env },
  });
}

function appendReviewPass(repo, { sha, branch = 'main', reviewer = 'anchasi-codex' }) {
  const gDir = gitDirOf(repo);
  const ledger = path.join(gDir, 'paseo-reviews.jsonl');
  fs.appendFileSync(ledger, `${JSON.stringify({ ts: Date.now(), mode: 'tier2', branch, verdict: 'PASS', sha, reviewer })}\n`, 'utf8');
}

function makeArchiveCommit(repo, changeName) {
  const archiveDir = path.join(repo, 'openspec', 'changes', 'archive', `2026-12-26-${changeName}`);
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, 'proposal.md'), `# Archived ${changeName}\n`);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', `chore(openspec): archive ${changeName}`]);
  return git(repo, ['rev-parse', 'HEAD']);
}

test('SCEN-W2A4-01 INV-01 provider-aware read-only mode SSOT across scheduler, guards, hook, and verified mode catalog', async (t) => {
  const modeMap = POLICY_JSON.readOnlyModeByProvider;
  assert.deepEqual(modeMap, { antigravity: 'plan', claude: 'plan', codex: 'auto' });

  // Provider capability catalog contract: mapped values MUST exist in verified catalogs and never be 'read-only'.
  for (const [provider, mode] of Object.entries(modeMap)) {
    assert.ok(VERIFIED_PROVIDER_MODES[provider]?.has(mode), `${provider} mode ${mode} must be in verified catalog`);
    assert.notEqual(mode, 'read-only', `${provider} must never map to invalid mode 'read-only'`);
  }

  for (const fn of [hookResolveReadOnly, cfgMod.resolveReadOnlyModeForProvider]) {
    assert.equal(fn('antigravity/gemini-4-hydrogen', 'full-access'), 'plan');
    assert.equal(fn('antigravity/gemini-4-hydrogen', 'read-only'), 'plan');
    assert.equal(fn('claude/sonnet', 'bypassPermissions'), 'plan');
    assert.equal(fn('claude/sonnet', 'read-only'), 'plan');
    assert.equal(fn('codex/gpt-5', 'full-access'), 'auto');
    assert.equal(fn('codex/gpt-5', 'read-only'), 'auto');
    assert.equal(fn('openai/custom', 'plan'), 'plan');
    assert.equal(fn('openai/custom', 'read-only'), 'read-only');
    assert.equal(fn('openai/custom', 'auto'), 'plan');
    assert.equal(fn('openai/custom', ''), 'plan');
  }

  const env = makeTempEnv(t, 'paseo-w2a4-inv01-');
  const prevHome = process.env.PASEO_HOME;
  const prevHealth = process.env.PIPELINE_PROVIDER_HEALTH_FILE;
  const prevBypass = process.env.PIPELINE_PLUGIN_BYPASS;
  process.env.PASEO_HOME = env.home;
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = env.healthFile;
  process.env.PIPELINE_PLUGIN_BYPASS = '0';
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = prevHome;
    if (prevHealth === undefined) delete process.env.PIPELINE_PROVIDER_HEALTH_FILE; else process.env.PIPELINE_PROVIDER_HEALTH_FILE = prevHealth;
    if (prevBypass === undefined) delete process.env.PIPELINE_PLUGIN_BYPASS; else process.env.PIPELINE_PLUGIN_BYPASS = prevBypass;
  });

  // 1) dispatchReadOnlyWorker uses resolveReadOnlyModeForProvider (antigravity profile has full-access -> coerced to 'plan').
  const store = new stateMod.ControlStateStore(env.stateFile);
  let capturedConfig = null;
  const mockPaseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-1',
        agents: {
          create: async ({ config }) => {
            capturedConfig = config;
            return { id: 'agent-ro-1', workspaceId: 'ws-1' };
          },
        },
      }),
    },
  };
  const wt = cfgMod.inspectWorktreeFast(env.repo);
  const res = await schedMod.dispatchReadOnlyWorker({
    store,
    paseo: mockPaseo,
    parentAgentId: 'parent-1',
    wt,
    item: { slug: 'recon-1', goal: 'inspect', change: null },
    batchId: 'batch-1',
  });
  assert.equal(res.ok, true);
  assert.equal(capturedConfig.provider, 'antigravity/gemini-4-hydrogen');
  assert.equal(capturedConfig.modeId, 'plan');
  assert.equal(res.modeId, 'plan');

  // 2) guards.ts failover: antigravity cooled down -> codex/gpt-5 gets 'auto' (not 'read-only').
  const profiles = [
    { id: 'agent_profile_chanpin', name: '产品', provider: 'claude', model: 'cp', modeId: 'plan' },
    { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'codex', model: 'gpt-5', modeId: 'full-access' },
  ];
  fs.writeFileSync(path.join(env.home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: profiles } }));
  fs.writeFileSync(env.healthFile, JSON.stringify({ 'claude/cp': { cooldownUntil: Date.now() + 60_000 } }));
  const emptyStore = { findActiveInWorktree: () => [], countActiveWritersForRepo: () => [] };
  const failover = guardsMod.evaluateAgentCreateBefore(
    { config: { provider: 'claude', model: 'cp', modeId: 'read-only', title: '[Pipeline] chanpin', cwd: env.repo }, metadata: {} },
    emptyStore,
    env.home,
  );
  assert.equal(failover.config.provider, 'codex');
  assert.equal(failover.config.modeId, 'auto');

  // 3) tool-guard-hook.mjs failover: claude/cp cooled down -> codex/gpt-5 gets 'auto'.
  const hookRes = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: 'chanpin', title: 'chanpin', initialPrompt: 'recon' } }),
    encoding: 'utf8',
    env: { ...GIT_ENV, PASEO_HOME: env.home, PIPELINE_PROVIDER_HEALTH_FILE: env.healthFile },
  });
  assert.equal(hookRes.status, 0, hookRes.stderr);
  const hookOut = JSON.parse(hookRes.stdout).hookSpecificOutput;
  assert.equal(hookOut.updatedInput?.provider, 'codex/gpt-5');
  assert.equal(hookOut.updatedInput?.settings?.modeId, 'auto');
});

test('SCEN-W2A4-02 INV-02 batch wave_dispatch total failure returns fail-closed error', async (t) => {
  const env = makeTempEnv(t, 'paseo-w2a4-inv02-');
  const wtPath = path.join(env.dir, 'wt-batch');
  git(env.repo, ['worktree', 'add', '-q', '-b', 'feat/batch-fail', wtPath, 'main']);
  fs.writeFileSync(path.join(wtPath, 'src', 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(wtPath, 'src', 'b.mjs'), 'export const b = 1;\n');
  git(wtPath, ['add', '.']);
  git(wtPath, ['commit', '-m', 'add files']);

  const prevHome = process.env.PASEO_HOME;
  const prevHealth = process.env.PIPELINE_PROVIDER_HEALTH_FILE;
  process.env.PASEO_HOME = env.home;
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = env.healthFile;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = prevHome;
    if (prevHealth === undefined) delete process.env.PIPELINE_PROVIDER_HEALTH_FILE; else process.env.PIPELINE_PROVIDER_HEALTH_FILE = prevHealth;
  });

  const store = new stateMod.ControlStateStore(env.stateFile);
  const tools = toolsMod.createPipelineTools(store);
  const waveDispatch = tools.find((tool) => tool.name === 'wave_dispatch');
  const failingPaseo = {
    workspaces: {
      open: async () => { throw new Error('simulated workspace open failure'); },
    },
  };
  const res = await waveDispatch.execute(
    {
      cwd: wtPath,
      tasks: [
        { slug: 'task-a', goal: 'edit a', scope: ['src/a.mjs'], role: 'gongbu' },
        { slug: 'task-b', goal: 'edit b', scope: ['src/b.mjs'], role: 'gongbu' },
      ],
    },
    { agent: { id: 'orch-1', cwd: wtPath }, paseo: failingPaseo },
  );
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent.ok, false);
  assert.equal(res.structuredContent.stage, 'batch-dispatch-failed');
  assert.equal(res.structuredContent.failedCount, 2);
  assert.equal(res.structuredContent.dispatched.length, 0);
  assert.equal(res.structuredContent.queueDepth, 0);
  assert.notEqual(res.structuredContent.dispatchMode, 'queued_dag');
});

test('SCEN-W2A4-03 INV-03 segmented pre-push passes valid multi-Change pushes and blocks smuggling', (t) => {
  // Case A: high-risk signed+archived Change A followed by low-risk Change B -> PASS
  {
    const env = makeTempEnv(t, 'paseo-w2a4-push-ab-');
    const baseSha = git(env.repo, ['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(env.repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'guard.mjs'), 'export function checkToken(tok) { return tok.length > 0; }\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: change A auth']);
    const shaA = git(env.repo, ['rev-parse', 'HEAD']);
    appendReviewPass(env.repo, { sha: shaA, branch: 'main' });
    const archA = makeArchiveCommit(env.repo, 'change-a');

    fs.writeFileSync(path.join(env.repo, 'README.md'), '# Low-risk docs update\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'docs: change B']);
    const shaB = git(env.repo, ['rev-parse', 'HEAD']);

    const candA = buildCandidateShasForCommit(env.repo, 'main', archA);
    assert.ok(candA.candidateShas.includes(shaA));
    const segs = partitionPushSegments(env.repo, 'main', baseSha, shaB, new Set([shaA.toLowerCase()]));
    assert.equal(segs.length, 2);
    assert.equal(segs[0].targetSha, archA);
    assert.equal(segs[1].baseSha, archA);
    assert.equal(segs[1].targetSha, shaB);

    const res = runPrePush(env.repo, baseSha, shaB);
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }

  // Case B: two signed+archived high-risk Changes A + B -> PASS
  {
    const env = makeTempEnv(t, 'paseo-w2a4-push-aabb-');
    const baseSha = git(env.repo, ['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(env.repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'a.mjs'), 'export const authA = true;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: change A auth']);
    const shaA = git(env.repo, ['rev-parse', 'HEAD']);
    appendReviewPass(env.repo, { sha: shaA, branch: 'main' });
    makeArchiveCommit(env.repo, 'change-a');

    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'b.mjs'), 'export const authB = true;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: change B auth']);
    const shaB = git(env.repo, ['rev-parse', 'HEAD']);
    appendReviewPass(env.repo, { sha: shaB, branch: 'main' });
    const archB = makeArchiveCommit(env.repo, 'change-b');

    const res = runPrePush(env.repo, baseSha, archB);
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }

  // Case C: unreviewed high-risk Change appended after signed Change -> BLOCK
  {
    const env = makeTempEnv(t, 'paseo-w2a4-push-after-');
    const baseSha = git(env.repo, ['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(env.repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'a.mjs'), 'export const authA = true;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: signed change A']);
    const shaA = git(env.repo, ['rev-parse', 'HEAD']);
    appendReviewPass(env.repo, { sha: shaA, branch: 'main' });
    makeArchiveCommit(env.repo, 'change-a');

    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'unreviewed.mjs'), 'export const bypass = true;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: unreviewed auth after signed']);
    const tip = git(env.repo, ['rev-parse', 'HEAD']);

    const res = runPrePush(env.repo, baseSha, tip);
    assert.notEqual(res.status, 0, 'unreviewed high-risk commit after signed Change must be blocked');
  }

  // Case D: unreviewed high-risk commit right BEFORE a signed --no-ff merge commit -> BLOCK (zero smuggling)
  {
    const env = makeTempEnv(t, 'paseo-w2a4-push-smuggle-');
    const baseSha = git(env.repo, ['rev-parse', 'HEAD']);
    // Branch feat/signed off baseSha
    git(env.repo, ['checkout', '-q', '-b', 'feat/signed']);
    fs.writeFileSync(path.join(env.repo, 'src', 'safe.mjs'), 'export const safe = 1;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: safe signed branch']);
    const featTip = git(env.repo, ['rev-parse', 'HEAD']);

    // Sneak unreviewed high-risk commit directly onto main before merging feat/signed
    git(env.repo, ['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(env.repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'smuggled.mjs'), 'export const secret = 1;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: smuggled raw auth commit']);
    const smuggledSha = git(env.repo, ['rev-parse', 'HEAD']);

    git(env.repo, ['merge', '--no-ff', '-m', "Merge branch 'feat/signed'", 'feat/signed']);
    const mergeSha = git(env.repo, ['rev-parse', 'HEAD']);
    appendReviewPass(env.repo, { sha: featTip, branch: 'feat/signed' });
    appendReviewPass(env.repo, { sha: mergeSha, branch: 'feat/signed' });

    const segs = partitionPushSegments(env.repo, 'main', baseSha, mergeSha, new Set([featTip.toLowerCase(), mergeSha.toLowerCase()]));
    assert.equal(segs.length, 2);
    assert.equal(segs[0].targetSha, smuggledSha);
    assert.equal(segs[1].targetSha, mergeSha);

    const res = runPrePush(env.repo, baseSha, mergeSha);
    assert.notEqual(res.status, 0, 'unreviewed raw commit before signed --no-ff merge must be blocked');
  }

  // Case E: valid reviewed Change B containing intermediate OpenSpec-only refinement commit -> PASS
  {
    const env = makeTempEnv(t, 'paseo-w2a4-push-mid-spec-');
    const baseSha = git(env.repo, ['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(env.repo, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'a.mjs'), 'export const authA = true;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: change A auth']);
    const shaA = git(env.repo, ['rev-parse', 'HEAD']);
    appendReviewPass(env.repo, { sha: shaA, branch: 'main' });
    const archA = makeArchiveCommit(env.repo, 'change-a');

    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'b1.mjs'), 'export const authB1 = true;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: change B auth part 1']);

    const specDir = path.join(env.repo, 'openspec', 'changes', 'change-b');
    fs.mkdirSync(specDir, { recursive: true });
    fs.writeFileSync(path.join(specDir, 'proposal.md'), '# Mid-change refinement\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'docs(openspec): refine change-b mid-flight']);

    fs.writeFileSync(path.join(env.repo, 'src', 'auth', 'b2.mjs'), 'export const authB2 = true;\n');
    git(env.repo, ['add', '.']);
    git(env.repo, ['commit', '-m', 'feat: change B auth part 2']);
    const shaB = git(env.repo, ['rev-parse', 'HEAD']);
    appendReviewPass(env.repo, { sha: shaB, branch: 'main' });
    const archB = makeArchiveCommit(env.repo, 'change-b');

    const segs = partitionPushSegments(env.repo, 'main', baseSha, archB, new Set([shaA.toLowerCase(), shaB.toLowerCase()]));
    assert.equal(segs.length, 2, 'intermediate OpenSpec-only commit must not prematurely split Change B');
    assert.equal(segs[0].targetSha, archA);
    assert.equal(segs[1].baseSha, archA);
    assert.equal(segs[1].targetSha, archB);

    const res = runPrePush(env.repo, baseSha, archB);
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }
});

test('SCEN-W2A4-04 INV-04 tier2-verify surfaces proofOfWorkCommand on closure PASS only', async (t) => {
  const env = makeTempEnv(t, 'paseo-w2a4-inv04-');
  const wtPath = path.join(env.dir, 'wt-pow');
  git(env.repo, ['worktree', 'add', '-q', '-b', 'feat/pow-cmd', wtPath, 'main']);
  fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 2;\n');
  git(wtPath, ['add', '.']);
  git(wtPath, ['commit', '-m', 'chore: low-risk bump']);

  // 1) Closure PASS JSON report & stdout NEXT: line
  const closureJson = await runTier2Verify(['main', '--auto-verify', '--closure', '--json'], { cwd: wtPath, quiet: true });
  assert.equal(closureJson.status, 0);
  assert.equal(closureJson.data.verdict, 'PASS');
  assert.equal(closureJson.data.proofOfWorkCommand, 'node "$PIPELINE_HOME/pipeline-run.mjs" proof-of-work main');
  assert.deepEqual(closureJson.data.nextActions, []);

  const closureStdout = spawnSync(process.execPath, [CLI, 'tier2-verify', 'main', '--auto-verify', '--closure'], {
    cwd: wtPath,
    encoding: 'utf8',
    env: GIT_ENV,
  });
  assert.equal(closureStdout.status, 0, closureStdout.stderr);
  assert.match(closureStdout.stdout, /NEXT: node "\$PIPELINE_HOME\/pipeline-run\.mjs" proof-of-work main/);

  // 2) Working-tree mode omits proofOfWorkCommand
  const wtRes = await runTier2Verify(['main', '--auto-verify', '--working-tree', '--json'], { cwd: wtPath, quiet: true });
  assert.equal(wtRes.data.verdict, 'PASS');
  assert.equal('proofOfWorkCommand' in wtRes.data, false);

  // 3) Non-closure (--incremental) omits proofOfWorkCommand
  const incRes = await runTier2Verify(['main', '--auto-verify', '--incremental', '--json'], { cwd: wtPath, quiet: true });
  assert.equal(incRes.data.verdict, 'PASS');
  assert.equal('proofOfWorkCommand' in incRes.data, false);
});

test('SCEN-W2A4-05 INV-05..07 yield_turn handoff, pending-spec lock, and entropy-gc safety', async (t) => {
  const env = makeTempEnv(t, 'paseo-w2a4-inv0567-');
  const wtPath = path.join(env.dir, 'wt-inv');
  git(env.repo, ['worktree', 'add', '-q', '-b', 'feat/inv-check', wtPath, 'main']);
  fs.writeFileSync(path.join(wtPath, 'src', 'x.mjs'), 'export const x = 1;\n');
  git(wtPath, ['add', '.']);
  git(wtPath, ['commit', '-m', 'add x']);

  // INV-05: wave_dispatch returns yield_turn automatic handoff contract.
  const prevHome = process.env.PASEO_HOME;
  const prevHealth = process.env.PIPELINE_PROVIDER_HEALTH_FILE;
  process.env.PASEO_HOME = env.home;
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = env.healthFile;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = prevHome;
    if (prevHealth === undefined) delete process.env.PIPELINE_PROVIDER_HEALTH_FILE; else process.env.PIPELINE_PROVIDER_HEALTH_FILE = prevHealth;
  });
  const store = new stateMod.ControlStateStore(env.stateFile);
  const waveDispatch = toolsMod.createPipelineTools(store).find((tool) => tool.name === 'wave_dispatch');
  const mockPaseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-inv',
        agents: { create: async () => ({ id: 'w-1', workspaceId: 'ws-inv' }) },
      }),
    },
  };
  const disp = await waveDispatch.execute(
    { cwd: wtPath, slug: 'edit-x', goal: 'update x', scope: ['src/x.mjs'], role: 'gongbu' },
    { agent: { id: 'orch-inv', cwd: wtPath }, paseo: mockPaseo },
  );
  assert.equal(disp.isError, undefined);
  assert.equal(disp.structuredContent.nextAction, 'yield_turn');
  assert.equal(disp.structuredContent.resume, 'automatic');
  assert.equal(disp.structuredContent.requiresUserInput, false);

  // INV-06: bind-change --pending blocks non-openspec/ writes until binding completes.
  const wtPending = path.join(env.dir, 'wt-pending');
  git(env.repo, ['worktree', 'add', '-q', '-b', 'feat/pending-lock', wtPending, 'main']);
  writeChangeBinding(gitDirOf(wtPending), { mode: 'openspec', change: 'pending-demo', pendingSpec: true });
  const deniedWrite = spawnSync(process.execPath, [HOOK_PATH], {
    cwd: wtPending,
    input: JSON.stringify({ tool_name: 'Write', cwd: wtPending, tool_input: { file_path: path.join(wtPending, 'src', 'app.mjs'), content: 'blocked\n' } }),
    encoding: 'utf8',
    env: { ...GIT_ENV, PASEO_HOME: env.home },
  });
  assert.equal(deniedWrite.status, 0);
  const deniedOut = JSON.parse(deniedWrite.stdout).hookSpecificOutput;
  assert.equal(deniedOut.permissionDecision, 'deny');
  assert.match(deniedOut.permissionDecisionReason, /pending/i);

  const allowedSpecWrite = spawnSync(process.execPath, [HOOK_PATH], {
    cwd: wtPending,
    input: JSON.stringify({ tool_name: 'Write', cwd: wtPending, tool_input: { file_path: path.join(wtPending, 'openspec', 'changes', 'pending-demo', 'proposal.md'), content: '# ok\n' } }),
    encoding: 'utf8',
    env: { ...GIT_ENV, PASEO_HOME: env.home },
  });
  assert.equal(allowedSpecWrite.status, 0);
  assert.equal(allowedSpecWrite.stdout.trim(), '');

  // INV-07: entropy-gc never deletes dirty worktrees, clean unmerged worktrees, or local branches.
  const wtMerged = path.join(env.dir, 'wt-merged');
  git(env.repo, ['worktree', 'add', '-q', '-b', 'feat/merged-clean', wtMerged, 'main']);
  const wtUnmerged = path.join(env.dir, 'wt-unmerged');
  git(env.repo, ['worktree', 'add', '-q', '-b', 'feat/unmerged-clean', wtUnmerged, 'main']);
  fs.writeFileSync(path.join(wtUnmerged, 'src', 'unmerged.mjs'), 'export const unmerged = true;\n');
  git(wtUnmerged, ['add', '.']);
  git(wtUnmerged, ['commit', '-m', 'feat: unmerged clean commit']);
  fs.writeFileSync(path.join(wtPending, 'src', 'dirty.txt'), 'uncommitted\n');

  const gcDry = spawnSync(process.execPath, [CLI, 'entropy-gc', '--repo', env.repo, '--json'], { encoding: 'utf8', env: GIT_ENV });
  assert.equal(gcDry.status, 0, gcDry.stderr);
  assert.equal(fs.existsSync(wtMerged), true);
  assert.equal(fs.existsSync(wtPending), true);
  assert.equal(fs.existsSync(wtUnmerged), true);

  const gcApply = spawnSync(process.execPath, [CLI, 'entropy-gc', '--repo', env.repo, '--apply', '--json'], { encoding: 'utf8', env: GIT_ENV });
  assert.equal(gcApply.status, 0, gcApply.stderr);
  assert.equal(fs.existsSync(wtMerged), false, 'clean merged worktree should be removed');
  assert.equal(fs.existsSync(wtPending), true, 'dirty worktree must be spared');
  assert.equal(fs.existsSync(wtUnmerged), true, 'clean committed unmerged worktree must be spared');
  const branches = git(env.repo, ['branch', '--list']).split(/\r?\n/).map((b) => b.replace(/^[*+]?\s*/, '').trim());
  assert.ok(branches.includes('feat/merged-clean'), 'local branch must never be deleted by entropy-gc');
  assert.ok(branches.includes('feat/pending-lock'), 'local branch must never be deleted by entropy-gc');
  assert.ok(branches.includes('feat/unmerged-clean'), 'local branch must never be deleted by entropy-gc');
});

test('SCEN-W2A4-06 INV-08..10 review consumption completion contracts and read-only SSOT lockstep', async (t) => {
  const env = makeTempEnv(t, 'paseo-w2a4-inv08910-');
  // INV-10: SSOT lockstep across policy.json, hook-core.mjs, and config.ts.
  assert.deepEqual(HOOK_POLICY.readOnlyModeByProvider, POLICY_JSON.readOnlyModeByProvider);
  assert.deepEqual(cfgMod.SHARED_POLICY.readOnlyModeByProvider, POLICY_JSON.readOnlyModeByProvider);
  for (const [prov, expected] of Object.entries(POLICY_JSON.readOnlyModeByProvider)) {
    assert.equal(hookResolveReadOnly(`${prov}/any-model`, 'full-access'), expected);
    assert.equal(cfgMod.resolveReadOnlyModeForProvider(`${prov}/any-model`, 'full-access'), expected);
  }

  // INV-08 (continuous: true) & INV-09 (continuous: false/absent).
  const store = new stateMod.ControlStateStore(env.stateFile);
  const waveStatus = toolsMod.createPipelineTools(store).find((tool) => tool.name === 'wave_status');
  for (const [slug, continuous, expectedAction] of [
    ['cont-yes', true, 'auto_ship_local_and_continue'],
    ['cont-no', false, 'ready_for_delivery_confirmation'],
  ]) {
    const wtPath = path.join(env.dir, `wt-${slug}`);
    const branch = `feat/${slug}`;
    git(env.repo, ['worktree', 'add', '-q', '-b', branch, wtPath, 'main']);
    fs.writeFileSync(path.join(wtPath, 'src', `${slug}.mjs`), 'export const ok = true;\n');
    git(wtPath, ['add', '.']);
    git(wtPath, ['commit', '-m', `feat: ${slug}`]);
    const sha = git(wtPath, ['rev-parse', 'HEAD']);
    if (continuous) cfgMod.writeChangeWorkflow(gitDirOf(wtPath), { continuous: true });

    const reviewerId = `rev-${slug}`;
    const key = store.reviewKey(env.repo, branch, sha);
    store.upsertReview({
      key,
      repoRoot: env.repo,
      sourceWorktree: wtPath,
      reviewWorktree: path.join(env.dir, `snap-${slug}`),
      workspaceId: null,
      branch,
      baseBranch: 'main',
      sha,
      change: null,
      agentId: reviewerId,
      parentAgentId: 'orch-rev',
      providerPair: 'codex/gpt-5',
      status: 'completed',
      verdict: 'PASS',
      incremental: false,
      result: { verdict: 'PASS', counts: { p0: 0, p1: 0, p2: 0 }, report: 'PASS\n' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const out = await waveStatus.execute(
      { consumeReviewAgentId: reviewerId },
      { agent: { id: 'orch-rev', cwd: wtPath } },
    );
    assert.equal(out.structuredContent.ok, true);
    assert.equal(out.structuredContent.nextAction, expectedAction);
    assert.match(out.structuredContent.proofOfWorkCommand, /proof-of-work/);
    if (continuous) {
      assert.match(out.structuredContent.shipLocalCommand, /tier2-ship/);
      assert.doesNotMatch(out.structuredContent.shipLocalCommand, /git push/);
    }
  }
});
