import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugin');
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' };
let outDir;
let contribute;

before(() => {
  const req = createRequire(path.join(PLUGIN, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-ordinary-hooks-'));
  fs.symlinkSync(path.join(PLUGIN, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['index.server', ...['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools'].map(n => `server/${n}`)]) {
    const source = fs.readFileSync(path.join(PLUGIN, `${name}.ts`), 'utf8');
    const built = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    fs.writeFileSync(path.join(outDir, `${name}.js`), built.outputText);
  }
  contribute = createRequire(path.join(PLUGIN, 'package.json'))(path.join(outDir, 'index.server.js')).default;
});
after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

function fixture(t, { failNotifications = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-session-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  const wt = path.join(dir, 'feature');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true }); fs.mkdirSync(home);
  fs.writeFileSync(path.join(repo, 'src', 'tracked.txt'), 'base\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['add', '.'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', wt, 'main'], { cwd: repo, env: GIT_ENV });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: [
    { id: 'agent_profile_gongbu', provider: 'claude', model: 'flash' },
  ] } }));
  const stopLog = path.join(home, 'stops');
  fs.writeFileSync(path.join(home, 'paseo'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${stopLog}'\nexit 1\n`, { mode: 0o755 });
  const prior = { ...process.env };
  Object.assign(process.env, { PASEO_HOME: home, PIPELINE_HOME: ROOT, PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'), PIPELINE_PROVIDER_HEALTH_FILE: path.join(home, 'health.json'), PIPELINE_TELEMETRY: 'off', PIPELINE_PLUGIN_BYPASS: '0', PIPELINE_MAX_CONCURRENT_WRITERS: '3', PATH: `${home}:${prior.PATH}` });
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k]; Object.assign(process.env, prior); });
  const hooks = {};
  const notices = [];
  const notificationAttempts = [];
  const ctx = { paseo: { agents: { ref: () => ({ send: async text => notices.push(text) }) } } };
  const dispose = contribute({ addHook(name, fn) { hooks[name] = data => fn(data, ctx); return () => {}; }, notifications: { send: async notice => { notificationAttempts.push(notice); if (failNotifications) throw new Error('notification unavailable'); notices.push(notice); } } });
  t.after(async () => dispose());
  const make = (id, cwd, options = {}) => ({ id, cwd, title: options.title ?? `ordinary ${id}`, provider: options.provider ?? 'claude', model: options.model, modeId: options.modeId ?? 'full-access', metadata: options.metadata, parentAgentId: options.parentAgentId ?? null });
  const create = async agent => {
    const result = await hooks['agent.create.before']({ request: { config: agent, metadata: agent.metadata } });
    if (result?.metadata) agent.metadata = result.metadata;
    return agent;
  };
  const afterCreate = async agent => hooks['agent.create.after']({ agent });
  const start = async agent => { await create(agent); await afterCreate(agent); await hooks['agent.turn.before']({ agent }); return agent; };
  const seedTracked = async agent => { await afterCreate(agent); return agent; };
  const finish = agent => hooks['agent.turn.after']({ agent, outcome: { kind: 'completed' } });
  const open = agent => hooks['agent.open.before']({ request: { ...agent, agentId: agent.id, purpose: 'interactive', reason: 'resume', capabilities: { tools: true } } });
  return { repo: fs.realpathSync(repo), home, worktree: fs.realpathSync(wt), hooks, notices, notificationAttempts, create, afterCreate, start, seedTracked, finish, open, make, stopLog, state: () => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')) };
}

test('SCEN-HH-11 ordinary create, resume, warm turns across providers, worktrees, metadata, and profile matches', async t => {
  const f = fixture(t);
  const first = f.make('ordinary-primary', f.worktree, { metadata: { 'pipeline.control': { access: 'writer' } } });
  await f.seedTracked(first);
  const second = f.make('ordinary-linked', f.worktree, { provider: 'codex', model: 'gpt-5', title: '', metadata: { 'pipeline.control': { access: 'writer' } } });
  await assert.doesNotReject(() => f.create(second), 'ordinary create must not be denied');
  await f.seedTracked(second);
  await assert.doesNotReject(() => f.open(second), 'second ordinary writer resume must not be denied');
  await assert.doesNotReject(() => f.open(first), 'first ordinary writer resume must not be denied');
  const third = f.make('ordinary-subdir', path.join(f.worktree, 'src'), { provider: 'claude', model: 'flash', title: 'regular', modeId: 'auto', metadata: { 'pipeline.control': { role: null, access: 'writer' } } });
  await f.afterCreate(third);
  await f.hooks['agent.turn.before']({ agent: third });
  assert.equal(f.state().agents['ordinary-primary'].role, null);
  assert.equal(f.state().agents['ordinary-primary'].parentAgentId, null);
  assert.equal(f.state().agents['ordinary-primary'].access, 'writer');
  assert.equal(fs.existsSync(f.stopLog), false, 'ordinary warm turn must never stop');
});

test('SCEN-HH-12 one best-effort warning for overlapping warm turn; create/reopen do not warn; idle release clears warning', async t => {
  const f = fixture(t, { failNotifications: true });
  const a = f.make('warning-peer', f.worktree);
  await f.seedTracked(a);
  const b = f.make('warning-incoming', f.worktree, { provider: 'codex', model: 'gpt-5' });
  await f.seedTracked(b);
  await f.finish(a);
  await f.finish(b);
  await assert.doesNotReject(() => f.open(b));
  assert.equal(f.notificationAttempts.length, 0, 'reopen must not notify');
  await f.seedTracked(a);
  await assert.doesNotReject(() => f.hooks['agent.turn.before']({ agent: b }), 'failed notification must not stop or deny ordinary turn');
  assert.equal(f.notificationAttempts.length, 1, 'one notification attempt per overlapping turn');
  assert.match(JSON.stringify(f.notificationAttempts[0]), /feature/);
  assert.match(JSON.stringify(f.notificationAttempts[0]), /isolat/i);
  assert.equal(fs.existsSync(f.stopLog), false, 'ordinary turn must never stop');
  await f.finish(a);
  await f.finish(b);
  const attemptsAtIdle = f.notificationAttempts.length;
  const solo = f.make('warning-solo', f.worktree);
  await f.afterCreate(solo);
  await f.hooks['agent.turn.before']({ agent: solo });
  assert.equal(f.notificationAttempts.length, attemptsAtIdle, 'solo turn after peer completion must not notify');
  assert.equal(fs.existsSync(f.stopLog), false, 'ordinary turns must never stop');
});

test('SCEN-HH-13 managed peers in either order, guarded worktrees, and warm stop failure retain exclusion', async t => {
  const f = fixture(t);
  const managed = f.make('managed-first', f.worktree, { title: '[Pipeline] gongbu', metadata: { 'pipeline.control': { role: 'gongbu', sliceKey: 'slice-key' } } });
  await f.seedTracked(managed);
  const ordinaryNew = f.make('ordinary-after-managed', f.worktree);
  await assert.rejects(f.create(ordinaryNew), { code: 'worktree_concurrency_conflict' });
  ordinaryNew.metadata = { 'pipeline.control': { access: 'writer' } };
  await assert.rejects(f.open(ordinaryNew), { code: 'worktree_concurrency_conflict' });
  const warm = f.make('warm-managed-conflict', f.worktree);
  await f.seedTracked(warm);
  await f.hooks['agent.turn.before']({ agent: warm });
  assert.match(fs.readFileSync(f.stopLog, 'utf8'), /stop warm-managed-conflict/);
  assert.equal(f.state().agents['warm-managed-conflict'].inTurn, true, 'unconfirmed stop retains active lock');

  const reverse = fixture(t);
  const ordinary = reverse.make('ordinary-first', reverse.worktree);
  await reverse.seedTracked(ordinary);
  const managedLast = reverse.make('managed-last', reverse.worktree, { title: '[Pipeline] gongbu', metadata: { 'pipeline.control': { role: 'gongbu', sliceKey: 'managed-slice' } } });
  await assert.rejects(reverse.create(managedLast), { code: 'worktree_concurrency_conflict' });

  const guarded = fixture(t);
  const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: guarded.worktree, encoding: 'utf8' }).trim();
  const absoluteGitDir = path.resolve(guarded.worktree, gitDir);
  fs.writeFileSync(path.join(absoluteGitDir, 'paseo-task-guard.json'), JSON.stringify({ taskId: 'slice:guarded', scopes: ['src/tracked.txt'] }));
  const lone = guarded.make('guarded-lone', guarded.worktree);
  await guarded.seedTracked(lone);
  await assert.rejects(guarded.create(guarded.make('guarded-new', guarded.worktree)), { code: 'worktree_concurrency_conflict' });
});

test('SCEN-HH-13 metadata-free interactive reopen rejects against active managed writer', async t => {
  const f = fixture(t);
  const managed = f.make('managed-reopen-peer', f.worktree, { title: '[Pipeline] gongbu', metadata: { 'pipeline.control': { role: 'gongbu', sliceKey: 'reopen-slice' } } });
  await f.seedTracked(managed);
  const reopened = f.make('ordinary-edit-reopen', f.worktree, { title: 'ordinary edit' });
  assert.equal(reopened.metadata, undefined);
  await assert.rejects(f.open(reopened), { code: 'worktree_concurrency_conflict' });
});

test('SCEN-HH-14 real detached review snapshot excludes writers; reviewers and writers exclude symmetrically', async t => {
  const f = fixture(t);
  const writer = f.make('review-writer', f.worktree, { title: 'ordinary edit', metadata: { 'pipeline.control': { access: 'writer' } } });
  await f.seedTracked(writer);
  const reviewer = f.make('reviewer', f.worktree, { title: '[Pipeline] anchasi', provider: 'codex', model: 'gpt-5', metadata: { 'pipeline.control': { role: 'anchasi', access: 'reviewer' } } });
  await assert.rejects(f.create(reviewer), { code: 'worktree_concurrency_conflict' });

  const warmFixture = fixture(t);
  const warmReviewer = warmFixture.make('warm-reviewer-peer', warmFixture.worktree, { title: '[Pipeline] anchasi', provider: 'codex', model: 'gpt-5', metadata: { 'pipeline.control': { role: 'anchasi', access: 'reviewer' } } });
  await warmFixture.seedTracked(warmReviewer);
  const warmWriter = warmFixture.make('ordinary-edit-warm-review-conflict', warmFixture.worktree, { title: 'ordinary edit', metadata: { 'pipeline.control': { access: 'writer' } } });
  await warmFixture.seedTracked(warmWriter);
  await warmFixture.hooks['agent.turn.before']({ agent: warmWriter });
  assert.match(fs.readFileSync(warmFixture.stopLog, 'utf8'), /stop ordinary-edit-warm-review-conflict/);

  const reviewLib = await import('../lib/review-record.mjs');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.worktree, encoding: 'utf8' }).trim();
  const snapshot = reviewLib.prepareReviewSnapshot(f.worktree, sha);
  try {
    const writerOnSnapshot = f.make('writer-on-review-snapshot', snapshot, { title: 'ordinary edit', metadata: { 'pipeline.control': { access: 'writer' } } });
    await assert.rejects(f.create(writerOnSnapshot), { code: 'worktree_concurrency_conflict' });
  } finally { reviewLib.releaseReviewSnapshot(snapshot); }

  const reverse = fixture(t);
  const activeReviewer = reverse.make('active-reviewer', reverse.worktree, { title: '[Pipeline] anchasi', provider: 'codex', model: 'gpt-5', metadata: { 'pipeline.control': { role: 'anchasi', access: 'reviewer' } } });
  await reverse.seedTracked(activeReviewer);
  const blockedWriter = reverse.make('writer-after-review', reverse.worktree, { metadata: { 'pipeline.control': { access: 'writer' } } });
  await reverse.seedTracked(blockedWriter);
  await assert.rejects(reverse.create(blockedWriter), { code: 'worktree_concurrency_conflict' });
  await assert.rejects(reverse.open(blockedWriter), { code: 'worktree_concurrency_conflict' });
  await reverse.hooks['agent.turn.before']({ agent: blockedWriter });
  assert.match(fs.readFileSync(reverse.stopLog, 'utf8'), /stop writer-after-review/);
});

test('SCEN-HH-14 metadata-free interactive reopen rejects against active reviewer and detached snapshot', async t => {
  const f = fixture(t);
  const reviewer = f.make('review-reopen-peer', f.worktree, { title: '[Pipeline] anchasi', provider: 'codex', model: 'gpt-5', metadata: { 'pipeline.control': { role: 'anchasi', access: 'reviewer' } } });
  await f.seedTracked(reviewer);
  const reopened = f.make('ordinary-edit-review-reopen', f.worktree, { title: 'ordinary edit' });
  assert.equal(reopened.metadata, undefined);
  const reviewerReopen = await f.open(reopened).then(() => null, error => error);

  const reviewLib = await import('../lib/review-record.mjs');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.worktree, encoding: 'utf8' }).trim();
  const snapshot = reviewLib.prepareReviewSnapshot(f.worktree, sha);
  let snapshotReopenError;
  try {
    const snapshotReopen = f.make('ordinary-edit-snapshot-reopen', snapshot, { title: 'ordinary edit' });
    assert.equal(snapshotReopen.metadata, undefined);
    snapshotReopenError = await f.open(snapshotReopen).then(() => null, error => error);
  } finally { reviewLib.releaseReviewSnapshot(snapshot); }
  assert.equal(reviewerReopen?.code, 'worktree_concurrency_conflict', 'active reviewer must reject metadata-free interactive reopen');
  assert.equal(snapshotReopenError?.code, 'worktree_concurrency_conflict', 'detached review snapshot must reject metadata-free interactive reopen');
});

test('SCEN-HH-11 legacy top-level generated writer role stays ordinary on reopen and warm turns', async t => {
  const f = fixture(t);
  const legacy = f.make('legacy-generated-gongbu', f.worktree, {
    title: 'ordinary session without worker title',
    metadata: { 'pipeline.control': { role: 'gongbu', access: 'writer', providerPair: { provider: 'claude', model: 'flash' } } },
  });
  await f.create(legacy);
  await f.seedTracked(legacy);
  const stored = f.state().agents[legacy.id];
  assert.equal(stored.role, 'gongbu');
  assert.equal(stored.access, 'writer');
  assert.equal(stored.sliceKey, null);
  assert.equal(stored.parentAgentId, null);

  const peer = f.make('legacy-role-ordinary-peer', f.worktree, { provider: 'codex', model: 'gpt-5' });
  await assert.doesNotReject(() => f.create(peer), 'legacy generated role must not block ordinary creation');
  await f.seedTracked(peer);
  await assert.doesNotReject(() => f.open(peer), 'legacy generated role must not block ordinary reopen');
  await assert.doesNotReject(() => f.hooks['agent.turn.before']({ agent: peer }), 'legacy generated role must not block ordinary warm turn');
  await assert.doesNotReject(() => f.open(legacy), 'legacy ordinary record must reopen');
  assert.equal(fs.existsSync(f.stopLog), false, 'ordinary overlap must not stop either writer');
});

test('SCEN-HH-14 untracked role-labelled reviewer and reader retain reopen and warm access', async t => {
  const snapshotFixture = fixture(t);
  const snapshotLib = await import('../lib/review-record.mjs');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: snapshotFixture.worktree, encoding: 'utf8' }).trim();
  const snapshot = snapshotLib.prepareReviewSnapshot(snapshotFixture.worktree, sha);
  try {
    await assert.doesNotReject(() => snapshotFixture.hooks['agent.open.before']({ request: {
      ...snapshotFixture.make('untracked-snapshot-anchasi', snapshot, { title: '[Pipeline] anchasi', provider: 'codex', model: 'gpt-5' }),
      agentId: 'untracked-snapshot-anchasi',
      labels: { 'pipeline.role': 'anchasi' },
      purpose: 'interactive', reason: 'resume', capabilities: { tools: true },
    } }), 'untracked labelled reviewer must reopen detached review snapshot');
  } finally { snapshotLib.releaseReviewSnapshot(snapshot); }

  const f = fixture(t);
  const writer = f.make('writer-for-untracked-readers', f.worktree);
  await f.seedTracked(writer);
  const readerRequest = {
    ...f.make('untracked-reader-against-reviewer', f.worktree, { title: '[Pipeline] chanpin' }),
    agentId: 'untracked-reader-against-reviewer', labels: { 'pipeline.role': 'chanpin' },
    purpose: 'interactive', reason: 'resume', capabilities: { tools: true },
  };
  await assert.doesNotReject(() => f.hooks['agent.open.before']({ request: readerRequest }), 'untracked labelled reader must resume beside writer');
  const warmReader = f.make('untracked-warm-chanpin', f.worktree, { title: '[Pipeline] chanpin' });
  warmReader.labels = { 'pipeline.role': 'chanpin' };
  await assert.doesNotReject(() => f.hooks['agent.turn.before']({ agent: warmReader }), 'untracked reader warm turn must resume beside writer');
  assert.equal(fs.existsSync(f.stopLog), false, 'read-only reader must not stop or block');

  const reviewerFixture = fixture(t);
  const activeReviewer = reviewerFixture.make('warm-untracked-peer-anchasi', reviewerFixture.worktree, { title: '[Pipeline] anchasi', provider: 'codex', model: 'gpt-5' });
  await reviewerFixture.hooks['agent.turn.before']({ agent: activeReviewer });
  const readerBesideReviewer = reviewerFixture.make('warm-untracked-peer-chanpin', reviewerFixture.worktree, { title: '[Pipeline] chanpin', provider: 'codex', model: 'gpt-5' });
  await assert.doesNotReject(() => reviewerFixture.hooks['agent.turn.before']({ agent: readerBesideReviewer }), 'untracked reader must resume beside active reviewer');
  assert.equal(fs.existsSync(reviewerFixture.stopLog), false, 'reader and reviewer warm turns must not stop');
});

test('SCEN-HH-14 role-labelled neutral reviewer open remains reviewer and hard-stops on warm turn', async t => {
  const f = fixture(t);
  const reviewer = f.make('neutral-reviewer-peer', f.worktree, { title: 'Silver Compass Session', provider: 'codex', model: 'gpt-5' });
  await f.hooks['agent.open.before']({ request: {
    ...reviewer, agentId: reviewer.id, labels: { 'pipeline.role': 'anchasi' },
    purpose: 'interactive', reason: 'resume', capabilities: { tools: true },
  } });
  assert.equal(fs.existsSync(path.join(f.home, 'state.json')), false, 'reviewer open must remain non-locking');
  const warmInitialReviewer = f.make(reviewer.id, f.worktree, { title: reviewer.title, provider: 'codex', model: 'gpt-5' });
  assert.equal(warmInitialReviewer.labels, undefined, 'PluginHookAgent warm callback has no labels');
  await f.hooks['agent.turn.before']({ agent: warmInitialReviewer });
  assert.equal(f.state().agents[reviewer.id]?.access, 'reviewer', 'open role label must survive label-free warm callback');
  assert.equal(f.state().agents[reviewer.id]?.role, 'anchasi');
  assert.equal(fs.existsSync(f.stopLog), false, 'reviewer without active writer must not be stopped');

  const writer = f.make('later-ordinary-writer', f.worktree, { title: 'Copper Meadow Session' });
  await f.seedTracked(writer);
  const resumedReviewer = f.make(reviewer.id, f.worktree, { title: reviewer.title, provider: 'codex', model: 'gpt-5' });
  await f.hooks['agent.turn.before']({ agent: resumedReviewer });
  assert.match(fs.readFileSync(f.stopLog, 'utf8'), /stop neutral-reviewer-peer/, 'reviewer against active writer must hard-stop');
  assert.equal(f.notificationAttempts.some(notice => notice.title === 'Shared worktree warning'), false, 'review conflict must never downgrade to soft warning');
});

test('SCEN-HH-14 role-labelled neutral reader stays non-conflicting beside reviewer', async t => {
  const f = fixture(t);
  const reviewer = f.make('neutral-active-reviewer', f.worktree, { title: 'Amber Harbor Session' });
  await f.hooks['agent.open.before']({ request: {
    ...reviewer, agentId: reviewer.id, labels: { 'pipeline.role': 'anchasi' },
    purpose: 'interactive', reason: 'resume', capabilities: { tools: true },
  } });
  const warmReviewer = f.make(reviewer.id, f.worktree, { title: reviewer.title });
  await f.hooks['agent.turn.before']({ agent: warmReviewer });
  assert.equal(f.state().agents[reviewer.id]?.access, 'reviewer');
  const reader = f.make('neutral-reader-beside-reviewer', f.worktree, { title: 'Quiet River Session' });
  await f.hooks['agent.open.before']({ request: {
    ...reader, agentId: reader.id, labels: { 'pipeline.role': 'chanpin' },
    purpose: 'interactive', reason: 'resume', capabilities: { tools: true },
  } });
  const warmReader = f.make(reader.id, f.worktree, { title: reader.title });
  assert.equal(warmReader.labels, undefined);
  await assert.doesNotReject(() => f.hooks['agent.turn.before']({ agent: warmReader }), 'reader must remain non-conflicting beside reviewer');
  assert.equal(f.state().agents[reader.id]?.access, 'reader', 'open role label must survive label-free warm callback');
  assert.equal(fs.existsSync(f.stopLog), false, 'reader beside reviewer must not be stopped');
});
