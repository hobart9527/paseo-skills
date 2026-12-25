import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gitDirOf } from '../lib/git.mjs';
import { writeChangeBinding, computeSpecHash } from '../lib/openspec.mjs';
import { recordReview, findReviewSignoff, findLatestPassWatermark, prepareReviewSnapshot } from '../lib/review-record.mjs';
import { encodePaseoDir } from '../lib/hook-core.mjs';
import { assessSelfSignedReviewPass, isBusyWaitPolling } from '../lib/bash-guard.mjs';
import { runBrief } from '../brief.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_ROOT = path.resolve(HERE, '..');
const PLUGIN_DIR = path.resolve(PIPELINE_ROOT, 'plugin');
const GUARD_HOOK = path.resolve(PIPELINE_ROOT, 'hooks', 'tool-guard-hook.mjs');
const MERGE_GATE_HOOK = path.resolve(PIPELINE_ROOT, 'hooks', 'pre-merge-commit-gate.mjs');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function loadPluginModules(t, tmp) {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = path.join(tmp, 'plugin-build');
  fs.mkdirSync(path.join(outDir, 'server'), { recursive: true });
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const idxSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'index.server.ts'), 'utf8');
  const idxOut = ts.transpileModule(idxSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  fs.writeFileSync(path.join(outDir, 'index.server.js'), idxOut.outputText, 'utf8');
  const prevState = process.env.PIPELINE_CONTROL_STATE_FILE;
  const prevHome = process.env.PIPELINE_HOME;
  const prevPaseoHome = process.env.PASEO_HOME;
  const testPaseoHome = path.join(tmp, 'paseo-home');
  fs.mkdirSync(testPaseoHome, { recursive: true });
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, 'state.json');
  process.env.PIPELINE_HOME = PIPELINE_ROOT;
  process.env.PASEO_HOME = testPaseoHome;
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE;
    else process.env.PIPELINE_CONTROL_STATE_FILE = prevState;
    if (prevHome === undefined) delete process.env.PIPELINE_HOME;
    else process.env.PIPELINE_HOME = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });
  return {
    config: req(path.join(outDir, 'server', 'config.js')),
    state: req(path.join(outDir, 'server', 'state.js')),
    mergeTrain: req(path.join(outDir, 'server', 'merge-train.js')),
    tools: req(path.join(outDir, 'server', 'tools.js')),
    watchdog: req(path.join(outDir, 'server', 'watchdog.js')),
    indexServer: req(path.join(outDir, 'index.server.js')),
  };
}

function makeBoundRepo(t, slug = 'demo-intent') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'isgp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, `wt-${slug}`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  write(repo, 'src/core.mjs', 'export const v = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'chore: init');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-b', `feat/${slug}`, wt, 'main');

  write(wt, `openspec/changes/${slug}/baseline-facts.md`, '# Baseline Facts\n\n## Verified Code Facts\n- src/core.mjs:1 verified\n');
  write(
    wt,
    `openspec/changes/${slug}/specs/${slug}/spec.md`,
    `## Purpose\nDemo capability for intent-scoped golden path verification.\n\n## ADDED Requirements\n\n### Requirement: Demo\nThe system SHALL work.\n\n#### Scenario: SCEN-DEMO-01\n- **WHEN** invoked\n- **THEN** returns 2\n`,
  );
  write(
    wt,
    `openspec/changes/${slug}/tasks.md`,
    `# Tasks\n\n- [ ] 1.1 T-01 Phase 1\n  - Depends on: none\n  - Write scope: src/core.mjs, test/core.test.mjs\n  - Entry: node src/core.mjs\n  - Verify with: node --test test/core.test.mjs\n  - Scenarios: SCEN-DEMO-01\n`,
  );
  write(wt, 'src/core.mjs', 'export const v = 2;\n');
  write(wt, 'test/core.test.mjs', '// SCEN-DEMO-01\nexport const ok = true;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: phase 1');
  writeChangeBinding(gitDirOf(wt), { mode: 'openspec', change: slug, specHash: computeSpecHash(path.join(wt, `openspec/changes/${slug}`)) });
  return { tmp, repo, wt, slug, baseSha };
}

test('SCEN-ISGP-01: slice_review enforces tasks.md closure and HEAD tier2-verify receipt before final review, while allowing incremental Phase checkpoints', async (t) => {
  const { tmp, repo, wt, slug } = makeBoundRepo(t, 'ordered-gate');
  const { state, mergeTrain, tools } = loadPluginModules(t, tmp);
  const store = new state.ControlStateStore(tmp);
  const createdPrompts = [];
  const paseo = {
    workspaces: {
      open: async (directory) => ({
        id: 'ws-rev',
        directory,
        agents: {
          create: async (req) => {
            createdPrompts.push(req.prompt);
            return { id: `rev-${createdPrompts.length}`, workspaceId: 'ws-rev' };
          },
        },
      }),
    },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  const caller = { id: 'orch-1', cwd: wt, provider: 'claude/flash', background: false, metadata: {} };
  const reviewTool = tools.createPipelineTools(store, new mergeTrain.MergeTrain(store, { send: async () => {} })).find((x) => x.name === 'slice_review');
  const call = (input) => reviewTool.execute(reviewTool.input.parse(input), { agent: caller, paseo, signal: new AbortController().signal });

  // 1. Final review rejected when tasks.md still has unchecked T-01
  const rTasks = await call({ base: 'main' });
  assert.equal(rTasks.isError, true);
  assert.equal(rTasks.structuredContent.stage, 'pre-review-tasks');
  assert.deepEqual(rTasks.structuredContent.uncheckedTasks, ['T-01']);

  // 2. Incremental Phase review allowed even while later tasks remain unchecked and before final tier2-verify
  const rInc = await call({ base: 'main', incremental: true });
  assert.equal(Boolean(rInc.isError), false, rInc.text);
  assert.equal(rInc.structuredContent.incremental, true);
  // Mark incremental review completed so next call is not blocked by active review
  store.updateReview(rInc.structuredContent.reviewKey, { status: 'completed', verdict: 'PASS' });

  // 3. Check off T-01 and commit without writing tier2-verify receipt -> rejected with pre-review-verify
  const tasksPath = path.join(wt, `openspec/changes/${slug}/tasks.md`);
  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, 'utf8').replace('- [ ] 1.1 T-01', '- [x] 1.1 T-01'), 'utf8');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'docs: close tasks');
  const headSha = git(wt, 'rev-parse', 'HEAD');

  const rVerify = await call({ base: 'main' });
  assert.equal(rVerify.isError, true);
  assert.equal(rVerify.structuredContent.stage, 'pre-review-verify');

  // 4. Write matching HEAD verify receipt -> final slice_review succeeds
  fs.writeFileSync(
    path.join(gitDirOf(wt), 'paseo-tier2-verify.json'),
    JSON.stringify({ tip: headSha, allVerifyPassed: true, closureOk: true, closureRequested: true, at: Date.now() }),
    'utf8',
  );
  const rFinal = await call({ base: 'main' });
  assert.equal(Boolean(rFinal.isError), false, rFinal.text);
  assert.equal(rFinal.structuredContent.sha, headSha);
  assert.equal(Boolean(rFinal.structuredContent.incremental), false);
  for (const response of [rInc, rFinal]) {
    assert.equal(response.structuredContent.nextAction, 'yield_turn');
    assert.equal(response.structuredContent.resume, 'automatic');
    assert.equal(response.structuredContent.requiresUserInput, false);
    assert.match(response.text, /end (the|your) turn/i);
    assert.match(response.structuredContent.guidance, /without sleeping or polling/);
  }
});

test('SCEN-RTY-01: block long timer-only waits but allow real Node operations', () => {
  assert.ok(isBusyWaitPolling('node -e "setTimeout(()=>{}, 180000)"'));
  assert.ok(isBusyWaitPolling("node --eval 'setTimeout(() => {}, 15000);'"));
  assert.equal(isBusyWaitPolling('node -e "setTimeout(()=>{}, 100)"'), false);
  assert.equal(isBusyWaitPolling('node -e "setTimeout(()=>run(), 180000)"'), false);
});

test('SCEN-RTY-02 SCEN-RTY-03: retry wake after restart; deliver full findings once only for current parent and checkout', async t => {
  const { tmp, repo, wt, slug } = makeBoundRepo(t, 'review-wake');
  const { state, watchdog, tools, mergeTrain } = loadPluginModules(t, tmp);
  let store = new state.ControlStateStore(tmp);
  const tip = git(wt, 'rev-parse', 'HEAD');
  const snap = prepareReviewSnapshot(wt, tip);
  const key = store.reviewKey(fs.realpathSync(repo), `feat/${slug}`, tip);
  const report = `BLOCKED\nCounts: P0=0 P1=1 P2=0\n${'context '.repeat(200)}\n**P1 Blockers**\n1. src/modal.ts:982 Wrong attachment B`;
  store.upsertReview({ key, repoRoot: fs.realpathSync(repo), sourceWorktree: fs.realpathSync(wt), reviewWorktree: snap,
    branch: `feat/${slug}`, baseBranch: 'main', sha: tip, change: slug, agentId: 'rev-wake', parentAgentId: 'owner',
    status: 'running', createdAt: Date.now() - 5000, updatedAt: Date.now() });
  const sends = [];
  const paseo = { agents: { ref: id => ({
    refresh: async () => ({ agent: { id, status: 'idle' } }),
    timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: report } }] }) },
    send: async (msg, opts) => {
      sends.push({ id, msg, opts });
      if (sends.length === 1) throw new Error('temporary transport failure');
    },
  }) } };
  const tick = () => watchdog.checkReviewers(store, {}, paseo);
  await tick();
  assert.equal(store.getReview(key).verdict, 'BLOCKED');
  assert.equal(sends.length, 1);
  store = new state.ControlStateStore(tmp);
  await Promise.all([tick(), tick()]);
  await tick();
  assert.equal(sends.length, 2);
  assert.equal(sends[1].id, 'owner');
  assert.equal(sends[1].opts.activeTurnBehavior, 'queue');
  assert.match(sends[1].msg, /wave_status.*consumeReviewAgentId.*rev-wake/);
  assert.doesNotMatch(sends[1].msg, /Wrong attachment|HUMAN_ACCEPT|repair --repo/);
  assert.equal(fs.readFileSync(path.join(repo, '.git/paseo-reviews.jsonl'), 'utf8').split('rev-wake').length, 2);
  const tool = tools.createPipelineTools(store, new mergeTrain.MergeTrain(store, {})).find(x => x.name === 'wave_status');
  const claim = async (id = 'owner', reviewer = 'rev-wake') => (await tool.execute(tool.input.parse({ consumeReviewAgentId: reviewer }), { agent: { id, cwd: repo } })).structuredContent;
  assert.equal((await claim('other')).ok, false);
  const pending = store.getReview(key);
  const results = await Promise.all([claim(), claim()]);
  assert.equal(results.filter(r => r.ok).length, 1);
  const result = results.find(r => r.ok);
  assert.equal(result.report, report);
  assert.equal(result.counts.p1, 1);
  assert.equal(result.sha, tip);
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.incremental, false);
  assert.equal(result.budgetExhausted, false);
  assert.equal((await claim()).ok, false);
  store.upsertReview({ ...pending, agentId: 'replacement' });
  assert.equal((await claim()).ok, false);
  git(wt, 'switch', '-qc', 'different-branch');
  assert.equal((await claim('owner', 'replacement')).ok, false);
  git(wt, 'switch', '-q', `feat/${slug}`);
  git(wt, 'commit', '--allow-empty', '-qm', 'fix: supersede reviewed commit');
  const stale = await claim('owner', 'replacement');
  assert.equal(stale.ok, false);
  assert.equal(stale.report, undefined);
});

test('SCEN-ISGP-02: incremental PASS writes watermark for subsequent reviews but never satisfies final outer-gate signoff', async (t) => {
  const { tmp, wt, slug, baseSha } = makeBoundRepo(t, 'watermark-demo');
  const { config, state, mergeTrain, tools } = loadPluginModules(t, tmp);
  // Touch high-risk auth surface so outer-gate review is genuinely required by live risk-scan
  write(wt, 'src/auth/session.mjs', 'export function verifySignature(token) { return Boolean(token); }\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat(auth): add session helper in phase 1');
  const p1 = git(wt, 'rev-parse', 'HEAD');

  // Cannot combine incremental with HUMAN_ACCEPT
  assert.throws(
    () => recordReview({ cwd: wt, mode: 'tier2', verdict: 'HUMAN_ACCEPT', sha: p1, reason: 'User explicitly approved this', incremental: true }),
    /--incremental cannot be combined with HUMAN_ACCEPT/i,
  );

  // Record incremental PASS at Phase 1 commit P1
  const incRec = recordReview({ cwd: wt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-p1', sha: p1, incremental: true });
  assert.equal(incRec.ok, true);
  assert.equal(incRec.incremental, true);

  // Outer-gate signoff readers MUST ignore incremental PASS
  assert.equal(findReviewSignoff({ cwd: wt, sha: p1, mode: 'tier2' }), null);
  const wtInfo = config.inspectWorktreeFast(wt);
  assert.equal(config.isReviewSatisfiedAtSha(wtInfo, p1, 'tier2'), false);

  // Native pre-merge-commit-gate (both pre-push and merge modes) MUST also reject incremental PASS even with a matching verify receipt
  fs.writeFileSync(
    path.join(gitDirOf(wt), 'paseo-tier2-verify.json'),
    JSON.stringify({ tip: p1, allVerifyPassed: true, closureOk: true, closureRequested: true, at: Date.now() }),
    'utf8',
  );
  const prePushBlocked = spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=pre-push', 'origin', 'file:///tmp/origin'], {
    cwd: wt,
    input: `refs/heads/feat/${slug} ${p1} refs/heads/main ${baseSha}\n`,
    encoding: 'utf8',
    env: GIT_ENV,
  });
  assert.notEqual(prePushBlocked.status, 0, 'native pre-push gate must reject incremental PASS');
  assert.match(prePushBlocked.stderr, /anchasi PASS|HUMAN_ACCEPT/i);

  // Add Phase 2 commit P2 and close tasks + verify receipt
  write(wt, 'src/phase2.mjs', 'export const phase2 = true;\n');
  const tasksPath = path.join(wt, `openspec/changes/${slug}/tasks.md`);
  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, 'utf8').replace('- [ ] 1.1 T-01', '- [x] 1.1 T-01'), 'utf8');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: phase 2');
  const p2 = git(wt, 'rev-parse', 'HEAD');

  // Watermark lookup finds P1 from P2
  const wm = findLatestPassWatermark({ cwd: wt, branch: `feat/${slug}`, tipSha: p2, baseSha, mode: 'tier2' });
  assert.equal(wm?.sha, p1);
  assert.equal(wm?.incremental, true);

  // Brief compiler includes watermark delta section
  const briefRes = await runBrief(['tier2-review', '--repo', wt, '--base', baseSha, '--since', p1, '--change', slug, '--json'], { quiet: true });
  assert.equal(briefRes.status, 0, briefRes.stderr);
  assert.match(briefRes.data.prompt, /Incremental Delta Since Prior PASS Watermark/);
  assert.match(briefRes.data.prompt, /src\/phase2\.mjs/);

  // Final slice_review auto-detects watermark P1 and passes it into prompt + structuredContent
  fs.writeFileSync(
    path.join(gitDirOf(wt), 'paseo-tier2-verify.json'),
    JSON.stringify({ tip: p2, allVerifyPassed: true, closureOk: true, closureRequested: true, at: Date.now() }),
    'utf8',
  );
  const store = new state.ControlStateStore(tmp);
  let capturedPrompt = '';
  const paseo = {
    workspaces: {
      open: async (directory) => ({
        id: 'ws-rev-p2',
        directory,
        agents: {
          create: async (req) => {
            capturedPrompt = req.prompt;
            return { id: 'rev-final', workspaceId: 'ws-rev-p2' };
          },
        },
      }),
    },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  const caller = { id: 'orch-2', cwd: wt, provider: 'claude/flash', background: false, metadata: {} };
  const reviewTool = tools.createPipelineTools(store, new mergeTrain.MergeTrain(store, { send: async () => {} })).find((x) => x.name === 'slice_review');
  const res = await reviewTool.execute(reviewTool.input.parse({ base: 'main' }), { agent: caller, paseo, signal: new AbortController().signal });
  assert.equal(Boolean(res.isError), false, res.text);
  assert.equal(res.structuredContent.sinceSha, p1);
  assert.match(capturedPrompt, new RegExp(`prior PASS watermark ${p1.slice(0, 7)}`));
  assert.match(capturedPrompt, new RegExp(`${p1}\\.\\.\\.${p2}`));

  // Once a non-incremental final PASS is recorded at P2, native pre-push gate allows P2
  const finalPass = recordReview({ cwd: wt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-final', sha: p2 });
  assert.equal(finalPass.ok, true);
  const prePushAllowed = spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=pre-push', 'origin', 'file:///tmp/origin'], {
    cwd: wt,
    input: `refs/heads/feat/${slug} ${p2} refs/heads/main ${baseSha}\n`,
    encoding: 'utf8',
    env: GIT_ENV,
  });
  assert.equal(prePushAllowed.status, 0, prePushAllowed.stderr);
});

test('SCEN-ISGP-03: watchdog checkReviewers self-heals missed idle reviewer completion, records PASS, releases snapshot, and notifies parent', async (t) => {
  const { tmp, repo, wt, slug } = makeBoundRepo(t, 'reconcile-review');
  const { state, watchdog, indexServer } = loadPluginModules(t, tmp);
  const tip = git(wt, 'rev-parse', 'HEAD');
  const snap = prepareReviewSnapshot(wt, tip);
  assert.equal(fs.existsSync(snap), true);

  const store = new state.ControlStateStore(tmp);
  const revKey = store.reviewKey(fs.realpathSync(repo), `feat/${slug}`, tip);
  store.upsertAgent({
    agentId: 'rev-idle-1', parentAgentId: 'orch-parent', workspaceId: 'ws-snap', cwd: snap,
    repoRoot: fs.realpathSync(repo), wtRoot: fs.realpathSync(snap), branch: null,
    role: 'anchasi', access: 'reviewer', isOrchestrator: false, providerPair: 'codex/gpt-5',
    title: 'review', sliceKey: null, startedAt: Date.now() - 5_000, lastActivityAt: Date.now() - 5_000, inTurn: true, stallHandled: false,
  });
  store.upsertReview({
    key: revKey,
    repoRoot: fs.realpathSync(repo),
    sourceWorktree: fs.realpathSync(wt),
    reviewWorktree: fs.realpathSync(snap),
    workspaceId: 'ws-snap',
    branch: `feat/${slug}`,
    baseBranch: 'main',
    sha: tip,
    change: slug,
    agentId: 'rev-idle-1',
    parentAgentId: 'orch-parent',
    providerPair: 'codex/gpt-5',
    status: 'running',
    createdAt: Date.now() - 5_000,
    updatedAt: Date.now() - 5_000,
  });

  const parentMsgs = [];
  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, status: 'idle' } }),
        send: async (msg) => { parentMsgs.push({ id, msg }); },
        timeline: {
          refetch: async () => ({
            entries: [{ item: { type: 'assistant_message', text: `PASS\nCounts: P0=0 P1=0 P2=0\nHEAD confirmed: ${tip}` } }],
          }),
        },
      }),
    },
  };

  // Even 5 seconds after start (well below 240s reviewStallMs), watchdog reconciles idle completed review
  await watchdog.checkReviewers(store, { send: async () => {} }, paseo);
  assert.equal(store.getReview(revKey).status, 'completed');
  assert.equal(store.getReview(revKey).verdict, 'PASS');
  assert.equal(store.getAgent('rev-idle-1').inTurn, false);
  assert.equal(fs.existsSync(snap), false, 'snapshot worktree must be released after reconciled PASS');
  const recorded = findReviewSignoff({ cwd: wt, sha: tip, mode: 'tier2' });
  assert.equal(recorded?.verdict, 'PASS');
  assert.equal(parentMsgs.length, 1);
  assert.match(parentMsgs[0].msg, /Async review PASS/);

  // Second tick is idempotent (no duplicate notification)
  await watchdog.checkReviewers(store, { send: async () => {} }, paseo);
  assert.equal(parentMsgs.length, 1);

  // Close-before-watchdog lifecycle: agent.close.after MUST reconcile missed completion instead of marking failed/INCOMPLETE
  const { wt: wt2, repo: repo2, slug: slug2 } = makeBoundRepo(t, 'close-reconcile');
  const tip2 = git(wt2, 'rev-parse', 'HEAD');
  const snap2 = prepareReviewSnapshot(wt2, tip2);
  const hooks = new Map();
  const cleanup = await indexServer.default({
    stateDir: tmp,
    notifications: { send: async () => {} },
    addHook: (name, fn) => { hooks.set(name, fn); return () => {}; },
  });
  t.after(() => cleanup());

  const closeStore = new state.ControlStateStore(tmp);
  const revKey2 = closeStore.reviewKey(fs.realpathSync(repo2), `feat/${slug2}`, tip2);
  closeStore.upsertAgent({
    agentId: 'rev-closed-1', parentAgentId: 'orch-parent-2', workspaceId: 'ws-snap-2', cwd: snap2,
    repoRoot: fs.realpathSync(repo2), wtRoot: fs.realpathSync(snap2), branch: null,
    role: 'anchasi', access: 'reviewer', isOrchestrator: false, providerPair: 'codex/gpt-5',
    title: 'review2', sliceKey: null, startedAt: Date.now() - 3_000, lastActivityAt: Date.now() - 3_000, inTurn: true, stallHandled: false,
  });
  closeStore.upsertReview({
    key: revKey2,
    repoRoot: fs.realpathSync(repo2),
    sourceWorktree: fs.realpathSync(wt2),
    reviewWorktree: fs.realpathSync(snap2),
    workspaceId: 'ws-snap-2',
    branch: `feat/${slug2}`,
    baseBranch: 'main',
    sha: tip2,
    change: slug2,
    agentId: 'rev-closed-1',
    parentAgentId: 'orch-parent-2',
    providerPair: 'codex/gpt-5',
    status: 'running',
    createdAt: Date.now() - 3_000,
    updatedAt: Date.now() - 3_000,
  });
  // Reload a fresh store instance simulating boot reconciliation: running review stays intact for reconciliation
  const bootStore = new state.ControlStateStore(tmp);
  bootStore.reconcileOnBoot();
  assert.equal(bootStore.getReview(revKey2).status, 'running');

  // Now simulate agent.close.after firing directly on the plugin server before watchdog ticks
  const closeMsgs = [];
  const closePaseo = {
    agents: {
      ref: (id) => ({
        send: async (msg) => { closeMsgs.push({ id, msg }); },
        timeline: {
          refetch: async () => ({
            entries: [{ item: { type: 'assistant_message', text: `PASS\nCounts: P0=0 P1=0 P2=0\nHEAD confirmed: ${tip2}` } }],
          }),
        },
      }),
    },
  };
  // Re-initialize server on the persisted state file that now contains revKey2
  const cleanup2 = await indexServer.default({
    stateDir: tmp,
    notifications: { send: async () => {} },
    addHook: (name, fn) => { hooks.set(name, fn); return () => {}; },
  });
  t.after(() => cleanup2());
  await hooks.get('agent.close.after')({ agent: { id: 'rev-closed-1', cwd: snap2 } }, { paseo: closePaseo });

  const afterCloseStore = new state.ControlStateStore(tmp);
  assert.equal(afterCloseStore.getReview(revKey2).status, 'completed');
  assert.equal(afterCloseStore.getReview(revKey2).verdict, 'PASS');
  assert.equal(fs.existsSync(snap2), false, 'snapshot worktree must be released on close-time reconciliation');
  assert.equal(findReviewSignoff({ cwd: wt2, sha: tip2, mode: 'tier2' })?.verdict, 'PASS');
  assert.equal(closeMsgs.length, 1);
  assert.match(closeMsgs[0].msg, /Async review PASS/);

  // Concurrent close-during-completion race: agent.close.after arriving while handleTurnAfter is mid-flight
  // MUST NOT mark the review failed/INCOMPLETE or release the active-review lock prematurely.
  const { wt: wt3, repo: repo3, slug: slug3 } = makeBoundRepo(t, 'concurrent-close');
  const tip3 = git(wt3, 'rev-parse', 'HEAD');
  const snap3 = prepareReviewSnapshot(wt3, tip3);
  const raceStore = new state.ControlStateStore(tmp);
  const revKey3 = raceStore.reviewKey(fs.realpathSync(repo3), `feat/${slug3}`, tip3);
  raceStore.upsertAgent({
    agentId: 'rev-race-1', parentAgentId: 'orch-parent-3', workspaceId: 'ws-snap-3', cwd: snap3,
    repoRoot: fs.realpathSync(repo3), wtRoot: fs.realpathSync(snap3), branch: null,
    role: 'anchasi', access: 'reviewer', isOrchestrator: false, providerPair: 'codex/gpt-5',
    title: 'review3', sliceKey: null, startedAt: Date.now() - 2_000, lastActivityAt: Date.now() - 2_000, inTurn: true, stallHandled: false,
  });
  raceStore.upsertReview({
    key: revKey3,
    repoRoot: fs.realpathSync(repo3),
    sourceWorktree: fs.realpathSync(wt3),
    reviewWorktree: fs.realpathSync(snap3),
    workspaceId: 'ws-snap-3',
    branch: `feat/${slug3}`,
    baseBranch: 'main',
    sha: tip3,
    change: slug3,
    agentId: 'rev-race-1',
    parentAgentId: 'orch-parent-3',
    providerPair: 'codex/gpt-5',
    status: 'running',
    createdAt: Date.now() - 2_000,
    updatedAt: Date.now() - 2_000,
  });

  let releaseTimeline;
  const timelineGate = new Promise((resolve) => { releaseTimeline = resolve; });
  const raceMsgs = [];
  const racePaseo = {
    agents: {
      ref: (id) => ({
        send: async (msg) => { raceMsgs.push({ id, msg }); },
        timeline: {
          refetch: async () => {
            await timelineGate;
            return { entries: [{ item: { type: 'assistant_message', text: `PASS\nCounts: P0=0 P1=0 P2=0\nHEAD confirmed: ${tip3}` } }] };
          },
        },
      }),
    },
  };
  const raceHooks = new Map();
  const cleanup3 = await indexServer.default({
    stateDir: tmp,
    notifications: { send: async () => {} },
    addHook: (name, fn) => { raceHooks.set(name, fn); return () => {}; },
  });
  t.after(() => cleanup3());

  const turnPromise = raceHooks.get('agent.turn.after')({ agent: { id: 'rev-race-1', cwd: snap3, provider: 'codex/gpt-5', parentAgentId: 'orch-parent-3' }, outcome: { kind: 'completed' } }, { paseo: racePaseo });
  // Yield one microtask so handleReviewTurnCompleted enters the timeline await
  await Promise.resolve();
  const closePromise = raceHooks.get('agent.close.after')({ agent: { id: 'rev-race-1', cwd: snap3 } }, { paseo: racePaseo });
  await Promise.resolve();
  // While completion is still in flight, persisted review MUST remain running (never failed/INCOMPLETE)
  const midStore = new state.ControlStateStore(tmp);
  assert.equal(midStore.getReview(revKey3).status, 'running');
  releaseTimeline();
  await Promise.all([turnPromise, closePromise]);

  const finalRaceStore = new state.ControlStateStore(tmp);
  assert.equal(finalRaceStore.getReview(revKey3).status, 'completed');
  assert.equal(finalRaceStore.getReview(revKey3).verdict, 'PASS');
  assert.equal(fs.existsSync(snap3), false, 'snapshot worktree must be released after concurrent completion');
  assert.equal(findReviewSignoff({ cwd: wt3, sha: tip3, mode: 'tier2' })?.verdict, 'PASS');
  assert.equal(raceMsgs.length, 1, 'concurrent close must not duplicate parent notification');
});

test('SCEN-ISGP-04: auditMainSessionTurn halts on 需你确认/关闭点 without trailing question mark and Auto-continue directives forbid merge/push', async (t) => {
  const { tmp, repo, wt } = makeBoundRepo(t, 'stop-cues');
  const { state, watchdog, indexServer } = loadPluginModules(t, tmp);
  const store = new state.ControlStateStore(tmp);
  const queued = [];
  let assistantText = '复审结果：PASS。合入 main 是关闭点，需你确认是否执行 tier2-ship main --auto-verify --closure --cleanup。';
  const paseo = {
    agents: {
      ref: (id) => ({
        send: async (msg) => { queued.push({ id, msg }); },
        timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: assistantText } }] }) },
      }),
    },
  };
  store.upsertAgent({
    agentId: 'orch-stop', parentAgentId: null, workspaceId: 'ws-main', cwd: repo,
    repoRoot: fs.realpathSync(repo), wtRoot: fs.realpathSync(repo), branch: 'main',
    role: 'shangshu', access: 'reader', isOrchestrator: true, providerPair: 'claude/flash',
    title: 'main', sliceKey: null, startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: true, stallHandled: false,
    activeWorktree: fs.realpathSync(wt), activeWorktreeUpdatedAt: Date.now(), lastTurnHead: null,
  });

  // 1. Explicit Chinese confirmation phrasing without trailing question mark MUST NOT auto-continue
  const resStop = await watchdog.auditMainSessionTurn({ id: 'orch-stop', cwd: repo }, store.getAgent('orch-stop'), null, paseo, store);
  assert.equal(resStop.continued, false);
  assert.equal(resStop.reason, 'stop_or_question_signal');
  assert.equal(queued.length, 0);

  // 2. Non-question intermediate Phase commit DOES auto-continue with explicit no-merge/no-push redline
  assistantText = '已完成 Phase 1 本地提交，继续推进后续实现。';
  write(wt, 'src/core.mjs', 'export const v = 3;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: phase 1b');
  const branch = 'feat/stop-cues';
  const sha = git(wt, 'rev-parse', 'HEAD');
  const key = store.reviewKey(fs.realpathSync(repo), branch, sha);
  const before = store.getAgent('orch-stop');
  store.upsertReview({ key, repoRoot: fs.realpathSync(repo), branch, sha, parentAgentId: 'orch-stop',
    status: 'completed', result: { report: 'BLOCKED' }, updatedAt: Date.now() });
  const handoff = await watchdog.auditMainSessionTurn({ id: 'orch-stop', cwd: repo }, before, null, paseo, store);
  assert.equal(handoff.reason, 'review_handoff');
  assert.equal(queued.length, 0);
  store.removeReview(key);
  store.upsertAgent(before);
  const resCont = await watchdog.auditMainSessionTurn({ id: 'orch-stop', cwd: repo }, store.getAgent('orch-stop'), null, paseo, store);
  assert.equal(resCont.continued, true);
  assert.equal(queued.length, 1);
  assert.match(queued[0].msg, /Auto-continue \(1\/3\)/);
  assert.match(queued[0].msg, /do NOT run tier2-ship, merge into `main`, or git push/i);
});

test('SCEN-ISGP-05: tool-guard-hook blocks non-reviewer self-signed record-review --verdict PASS while allowing snapshot reviewer and explicit HUMAN_ACCEPT', (t) => {
  const { wt } = makeBoundRepo(t, 'no-self-pass');
  const tip = git(wt, 'rev-parse', 'HEAD');

  const runHook = (command, cwd, envExtra = {}) => {
    const res = spawnSync(process.execPath, [GUARD_HOOK], {
      cwd,
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
      encoding: 'utf8',
      env: { ...process.env, ...envExtra },
    });
    const parsed = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
    return { status: res.status, parsed };
  };

  // 1. Normal feature worktree cannot record --verdict PASS
  const selfPassCmd = `node pipeline-run.mjs record-review --mode tier2 --verdict PASS --reviewer fake-id --sha ${tip}`;
  assert.equal(assessSelfSignedReviewPass(selfPassCmd, wt)?.reasonCode, 'self_signed_review_pass');
  const denied = runHook(selfPassCmd, wt);
  assert.equal(denied.parsed?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(denied.parsed?.hookSpecificOutput?.permissionDecisionReason || '', /separation of powers/i);

  // 2. Detached review snapshot worktree IS allowed to record PASS
  const snap = prepareReviewSnapshot(wt, tip);
  const snapAllowed = runHook(selfPassCmd, snap);
  assert.equal(snapAllowed.parsed, null);

  // 3. Established Paseo agent metadata (pipeline.role: anchasi) in named worktree IS allowed without PIPELINE_ROLE env var
  const mockPaseoHome = path.join(path.dirname(wt), 'paseo-meta-home');
  const anchasiMetaPath = path.join(mockPaseoHome, 'agents', encodePaseoDir(wt), 'agent-anchasi-1.json');
  fs.mkdirSync(path.dirname(anchasiMetaPath), { recursive: true });
  fs.writeFileSync(anchasiMetaPath, JSON.stringify({ id: 'agent-anchasi-1', labels: { 'pipeline.role': 'anchasi' }, title: 'review' }), 'utf8');
  const metaAllowed = runHook(selfPassCmd, wt, { PASEO_HOME: mockPaseoHome, PASEO_AGENT_ID: 'agent-anchasi-1', PIPELINE_ROLE: '' });
  assert.equal(metaAllowed.parsed, null);

  // Non-anchasi Paseo agent metadata (shangshu) remains denied
  const shangshuMetaPath = path.join(mockPaseoHome, 'agents', encodePaseoDir(wt), 'agent-shangshu-1.json');
  fs.writeFileSync(shangshuMetaPath, JSON.stringify({ id: 'agent-shangshu-1', labels: { 'pipeline.role': 'shangshu' }, title: 'main' }), 'utf8');
  const metaDenied = runHook(selfPassCmd, wt, { PASEO_HOME: mockPaseoHome, PASEO_AGENT_ID: 'agent-shangshu-1', PIPELINE_ROLE: '' });
  assert.equal(metaDenied.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // 4. Explicit PIPELINE_ROLE=anchasi IS allowed
  const roleAllowed = runHook(selfPassCmd, wt, { PIPELINE_ROLE: 'anchasi' });
  assert.equal(roleAllowed.parsed, null);

  // 5. Explicit HUMAN_ACCEPT with valid reason remains allowed in normal worktree
  const humanCmd = `node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --sha ${tip} --reason "User explicitly accepted remaining edge case in chat"`;
  const humanAllowed = runHook(humanCmd, wt);
  assert.equal(humanAllowed.parsed, null);
});

test('SCEN-ISGP-07: slice_review rejects incremental-only on R1, accepts incremental on R2 with ancestor full closure PASS, and protects full receipt during --incremental', async (t) => {
  // Traceability: preserves SCEN-ISGP-06 incremental treeSha cache reuse (verified in wave-b-context-verify.test.mjs).
  const { tmp, repo, wt } = makeBoundRepo(t, 'r2-inc-gate');
  const { state, mergeTrain, tools } = loadPluginModules(t, tmp);
  const store = new state.ControlStateStore(tmp);
  const mt = new mergeTrain.MergeTrain(store);
  const sliceReview = tools.createPipelineTools(store, mt).find((x) => x.name === 'slice_review');
  const gDir = gitDirOf(wt);
  const r1Sha = git(wt, 'rev-parse', 'HEAD');
  const r1Tree = git(wt, 'rev-parse', 'HEAD^{tree}');
  const caller = { id: 'coord-inc', cwd: wt, provider: 'claude/flash', background: false, metadata: {} };
  const paseo = {
    providers: { listUsage: async () => ({ providers: [] }), listAvailable: async () => ({ providers: [] }) },
    workspaces: { open: async (dir) => ({ id: 'ws-inc', directory: dir, agents: { create: async (req) => ({ id: 'rev-inc-1', ...req }) } }) },
    agents: { ref: (id) => ({ refresh: async () => ({ agent: { id, status: 'idle' } }), send: async () => {} }) },
  };

  // Mark tasks checked so contract-check --closure passes
  const tasksPath = path.join(wt, 'openspec', 'changes', 'r2-inc-gate', 'tasks.md');
  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, 'utf8').replace('- [ ]', '- [x]'));
  write(wt, 'test/core.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; test("SCEN-DEMO-01 ok", () => assert.ok(true));\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'chore: check tasks and trace');
  const checkedSha = git(wt, 'rev-parse', 'HEAD');
  const checkedTree = git(wt, 'rev-parse', 'HEAD^{tree}');

  // 1. R1 with only incremental receipt -> rejected with pre-review-verify
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify-incremental.json'), JSON.stringify({ tip: checkedSha, treeSha: checkedTree, allVerifyPassed: true, closureRequested: false, closureOk: true, at: Date.now() }));
  const r1Reject = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: caller, paseo });
  assert.equal(r1Reject.isError, true);
  assert.equal(r1Reject.structuredContent?.stage, 'pre-review-verify');

  // 2. Write ancestor full closure PASS receipt at checkedSha, record R1 BLOCKED, commit R2 fix
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: checkedSha, treeSha: checkedTree, allVerifyPassed: true, closureRequested: true, closureOk: true, at: Date.now() }));
  fs.appendFileSync(path.join(gDir, 'paseo-reviews.jsonl'), `${JSON.stringify({ ts: Date.now(), mode: 'tier2', branch: 'feat/r2-inc-gate', sha: checkedSha, verdict: 'BLOCKED', reviewer: 'rev-r1', counts: { p0: 0, p1: 1, p2: 0 } })}\n`);
  write(wt, 'src/core.mjs', 'export const v = 3;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'fix: r2 repair');
  const r2Sha = git(wt, 'rev-parse', 'HEAD');
  const r2Tree = git(wt, 'rev-parse', 'HEAD^{tree}');

  // Without HEAD incremental receipt, R2 error hints --incremental acceleration
  const r2Hint = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: caller, paseo });
  assert.equal(r2Hint.isError, true);
  assert.equal(r2Hint.structuredContent?.stage, 'pre-review-verify');
  assert.match(r2Hint.text, /--incremental/);

  // With HEAD incremental receipt matching r2Sha, R2 accepts!
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify-incremental.json'), JSON.stringify({ tip: r2Sha, treeSha: r2Tree, allVerifyPassed: true, closureRequested: false, closureOk: true, at: Date.now() }));
  const r2Ok = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: caller, paseo });
  assert.equal(Boolean(r2Ok.isError), false, r2Ok.text);
  assert.ok(r2Ok.structuredContent?.reviewWorktree);
  try { git(repo, 'worktree', 'remove', '--force', r2Ok.structuredContent.reviewWorktree); } catch {}
  // Verify explicit tier2-verify --incremental does NOT overwrite existing full paseo-tier2-verify.json
  const incRun = spawnSync(process.execPath, [path.join(PIPELINE_ROOT, 'tier2-verify.mjs'), 'main', '--incremental', '--verify', 'node --test test/core.test.mjs', '--cwd', wt, '--json'], { encoding: 'utf8' });
  assert.equal(incRun.status, 0, incRun.stdout + incRun.stderr);
  const savedFull = JSON.parse(fs.readFileSync(path.join(gDir, 'paseo-tier2-verify.json'), 'utf8'));
  assert.equal(savedFull.tip, checkedSha, 'explicit --incremental must not overwrite full closure receipt');
  assert.equal(savedFull.closureRequested, true);
  assert.equal(r1Sha.length > 0 && r1Tree.length > 0, true);
});

test('SCEN-GPS-06: auditMainSessionTurn emits delegated telemetry and guides ready>=2 tasks to wave_dispatch', async (t) => {
  const { tmp, repo, wt } = makeBoundRepo(t, 'deleg-cue');
  const { state, watchdog } = loadPluginModules(t, tmp);
  const store = new state.ControlStateStore(tmp);
  const telFile = path.join(tmp, 'metrics.jsonl');
  const prevTel = process.env.PIPELINE_TELEMETRY_FILE;
  process.env.PIPELINE_TELEMETRY_FILE = telFile;
  t.after(() => {
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY_FILE;
    else process.env.PIPELINE_TELEMETRY_FILE = prevTel;
  });

  // Ensure tasks.md has 2 ready unchecked tasks
  const tasksPath = path.join(wt, 'openspec', 'changes', 'deleg-cue', 'tasks.md');
  fs.writeFileSync(tasksPath, [
    '# Tier 2 Tasks',
    '## 1. Phase 1',
    '- [ ] 1.1 T-01 first task',
    '  - Depends on: none',
    '  - Write scope: src/a.mjs',
    '  - Verify with: node --test test/a.test.mjs',
    '- [ ] 1.2 T-02 second task',
    '  - Depends on: none',
    '  - Write scope: src/b.mjs',
    '  - Verify with: node --test test/b.test.mjs',
  ].join('\n'));
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'chore: two ready tasks');
  const queued = [];
  const paseo = {
    agents: {
      ref: (id) => ({
        send: async (msg) => { queued.push({ id, msg }); },
        timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: '已完成本轮本地提交，继续执行。' } }] }) },
      }),
    },
  };
  store.upsertAgent({
    agentId: 'orch-deleg', parentAgentId: null, workspaceId: 'ws-main', cwd: repo,
    repoRoot: fs.realpathSync(repo), wtRoot: fs.realpathSync(repo), branch: 'main',
    role: 'shangshu', access: 'reader', isOrchestrator: true, providerPair: 'claude/flash',
    title: 'main', sliceKey: null, startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: true, stallHandled: false,
    activeWorktree: fs.realpathSync(wt), activeWorktreeUpdatedAt: Date.now(), lastTurnHead: null,
  });
  const res1 = await watchdog.auditMainSessionTurn({ id: 'orch-deleg', cwd: repo }, store.getAgent('orch-deleg'), null, paseo, store);
  assert.equal(res1.continued, true);
  assert.match(queued[0].msg, /wave_dispatch/);
  const rows1 = fs.readFileSync(telFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const audit1 = rows1.filter((r) => r.event === 'change_turn_audit').at(-1);
  assert.equal(audit1.delegated, false);

  // Add a branch lease and verify delegated becomes true
  store.upsertLease({
    key: store.leaseKey(wt, 'w-deleg'), slug: 'w-deleg', repoRoot: fs.realpathSync(repo), worktree: fs.realpathSync(wt),
    gitDir: gitDirOf(wt), branch: 'feat/deleg-cue', role: 'gongbu', agentId: 'w-deleg', parentAgentId: 'orch-deleg',
    scopes: ['src/a.mjs'], baselineHashes: {}, baselineDirty: [], status: 'completed', createdAt: Date.now(), updatedAt: Date.now(),
  });
  write(wt, 'src/core.mjs', 'export const v = 99;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: after lease');
  await watchdog.auditMainSessionTurn({ id: 'orch-deleg', cwd: repo }, store.getAgent('orch-deleg'), null, paseo, store);
  const rows2 = fs.readFileSync(telFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const audit2 = rows2.filter((r) => r.event === 'change_turn_audit').at(-1);
  assert.equal(audit2.delegated, true);
});
