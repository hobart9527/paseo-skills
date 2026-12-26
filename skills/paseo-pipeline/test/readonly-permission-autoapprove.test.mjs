import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assessAiHumanAccept, assessSelfSignedReviewPass } from '../lib/bash-guard.mjs';
import { buildScorecard } from '../lib/scorecard.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SKILL_ROOT, '..', '..');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');

let outDir;
let configMod;
let stateMod;
let guardsMod;
let watchdogMod;
let contribute;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-rpa-hooks-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['index.server', ...['config', 'state', 'guards', 'scheduler', 'watchdog', 'tools'].map((n) => `server/${n}`)]) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  configMod = load(path.join(outDir, 'server', 'config.js'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  guardsMod = load(path.join(outDir, 'server', 'guards.js'));
  watchdogMod = load(path.join(outDir, 'server', 'watchdog.js'));
  contribute = load(path.join(outDir, 'index.server.js')).default;
});

after(() => {
  if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
});

const REAL_CHANPIN_COMMANDS = [
  'rg -n "recognizeAttachment|handleAttachmentRole|evidenceRole" packages/web/src/components/forms/ExpenseBillForm.tsx',
  'rg -n "bills/attachments/upload" packages/server/src packages/web/src e2e/ 2>/dev/null',
  'find . -maxdepth 5 \\( -name "*invoice*" -o -name "*evidence*" -o -name "*occupancy*" -o -name "*lease*" -o -name "*ledger*" \\) -not -path "*/node_modules/*" -not -path "*/.git/*" | sort',
  'ls -la openspec/changes/invoice-channel-occupancy 2>/dev/null || find openspec -maxdepth 4 2>/dev/null | sort',
  'rg -n "invoice_occup|invoiceOccupancy|reimburse|REIMBURSED|lease|first.party|firstParty|invoice_ledger|invoiceLedger|db/index" --glob \'!node_modules/**\' --glob \'!.git/**\' -l | sort',
  'rg -n --glob \'!node_modules\' --glob \'!.git\' --glob \'!dist\' \'invoice-channel-occupancy|invoices/parse|invoices/lease|batch-lease|/usage|bills/attachments/upload\' .',
  'git status -sb && ls -la && ls -la openspec openspec/specs openspec/changes 2>/dev/null || true',
  'ls -la openspec/changes/invoice-channel-occupancy 2>/dev/null || true; find openspec -type f 2>/dev/null | sort',
  'find . -maxdepth 4 \\( -path \'./.git\' -o -path \'./node_modules\' -o -path \'./.pnpm-store\' -o -path \'./dist\' -o -path \'./build\' -o -path \'./coverage\' \\) -prune -o -type f \\( -name \'*test*\' -o -name \'*spec*\' \\) -print | sort',
];

const UNSAFE_COMMANDS = [
  'echo `id`',
  'echo $(id)',
  'cat <(ls)',
  'echo ${HOME}',
  'ls\nrm -rf x',
  'cat <<EOF\nhello\nEOF',
  'echo hi > out.txt',
  'echo hi >> out.txt',
  'rg --pre=./cmd.sh foo',
  'rg --pre-glob "*.js" foo',
  'rg --hostname-bin ./x foo',
  'find . -exec rm {} \\;',
  'find . -execdir x',
  'find . -ok x',
  'find . -okdir x',
  'find . -delete',
  'find . -fprint out',
  'find . -fls out',
  "sed 's/a/b/' file",
  "sed -n 's/a/b/p' file",
  'sort -o out in',
  'sort -uo out in',
  'sort -1o/tmp/out',
  'sort --output=out in',
  'uniq - /tmp/out',
  'uniq - -out',
  'uniq in.txt -c',
  'uniq -- in.txt out.txt',
  'sort --compress-program=sh in',
  'git -c core.pager=sh log',
  'git --config-env=foo=bar log',
  'git --exec-path=/tmp log',
  'git --git-dir=/tmp log',
  'git --work-tree=/tmp status',
  'git log --output=out',
  'git log --ext-diff',
  'git log --textconv',
  "git grep -nO'printf READONLY_GUARD_EXECUTED' READONLY_SHELL_TOOLS -- skills/paseo-pipeline/plugin/server/guards.ts",
  "git grep -1O'printf RECHECK_EXECUTED' READONLY_SHELL_TOOLS -- skills/paseo-pipeline/plugin/server/guards.ts",
  "git grep -n1O'printf RECHECK_EXECUTED' READONLY_SHELL_TOOLS -- skills/paseo-pipeline/plugin/server/guards.ts",
  'git grep -O/usr/bin/true foo',
  'git grep --open-files-in-pager=sh foo',
  'git grep $GREP_OPTS READONLY_SHELL_TOOLS -- skills/paseo-pipeline/plugin/server/guards.ts',
  'git grep "$GREP_OPTS" foo',
  'git diff $DIFF_OPTS',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.external GIT_CONFIG_VALUE_0=/usr/bin/true git diff HEAD^ HEAD',
  'GIT_CONFIG_GLOBAL=/tmp/evil git status',
  'GREP_OPTIONS=-Osh git grep foo',
  'RIPGREP_CONFIG_PATH=/tmp/evil rg foo',
  'file -mC magic.mgc',
  'git commit -m x',
  'git push',
  'git checkout -- .',
  'git branch newbr',
  'git branch -D old',
  'git tag v1',
  'git remote add origin x',
  'git config user.name x',
  'LD_PRELOAD=/tmp/x.so ls',
  'PATH=/tmp ls',
  'GIT_EXTERNAL_DIFF=foo git diff',
  'PAGER=less git log',
  "awk '1' file",
  "perl -e '1'",
  "python -c '1'",
  "python3 -c '1'",
  "node -e '1'",
  'sh -c ls',
  'bash -c ls',
  'zsh -c ls',
  'xargs ls',
  'tee out',
  'paseo list',
  'rm x',
  'mv a b',
  'cp a b',
  'curl http://example.com',
  'wget http://example.com',
  'env ls',
  'eval ls',
  'exec ls',
  'gitx status',
];

test('SCEN-RPA-01: strict read-only shell allowlist, fail-closed rejections, readonly-role write denial, antigravity plan preserved', () => {
  const allowReq = (command) => ({ id: 'req-1', name: 'shell', kind: 'shell', detail: { type: 'shell', command }, actions: [{ id: 'allow-action', behavior: 'allow' }] });

  for (const command of REAL_CHANPIN_COMMANDS) {
    assert.equal(guardsMod.isSafeReadOnlyShellCommand(command), true, `expected safe: ${command}`);
    assert.deepEqual(guardsMod.evaluatePermissionBefore(allowReq(command), 'chanpin'), { behavior: 'allow', selectedActionId: 'allow-action' }, command);
  }

  for (const command of [
    'ls -la',
    'ls\nls',
    'cat file.txt | sort | uniq -c',
    'rg foo . && git status -sb || true',
    'git diff --stat; git log -1 --oneline',
    "sed -n '1,20p' file",
    "sed -n '/needle/p' file",
    'git --no-pager log -1',
    'git branch --list "feat/*"',
    'git branch -a',
    'git tag -l "v*"',
    'git tag -v v1.0.0',
    'git remote -v',
    'git remote get-url origin',
    'git remote show origin',
    'git worktree list',
    'git stash list',
    'git stash show -p',
    'git config --get user.name',
    'git config --get-all remote.origin.url',
    'git config --list',
    'git show HEAD:README.md',
    'git grep "needle"',
    'git rev-parse HEAD',
    'git ls-files',
    'git blame file.txt',
    'echo hi 2>/dev/null',
    'printf "%s\\n" hi 2>&1',
    'ls 1>&2',
    'rg -n "foo$" src/',
    'LANG=C sort file.txt',
    'git grep foo -- -Ofile',
    'uniq -c -f 1 in.txt',
  ]) {
    assert.equal(guardsMod.isSafeReadOnlyShellCommand(command), true, `expected safe: ${command}`);
    assert.deepEqual(guardsMod.evaluatePermissionBefore(allowReq(command), 'chanpin'), { behavior: 'allow', selectedActionId: 'allow-action' }, command);
  }

  for (const command of UNSAFE_COMMANDS) {
    assert.equal(guardsMod.isSafeReadOnlyShellCommand(command), false, `expected unsafe: ${JSON.stringify(command)}`);
    assert.equal(guardsMod.evaluatePermissionBefore(allowReq(command), 'chanpin'), null, `expected fail-closed: ${JSON.stringify(command)}`);
  }

  // extractPermissionShellCommand covers shell detail and common input field shapes
  assert.equal(guardsMod.extractPermissionShellCommand({ detail: { type: 'shell', command: 'ls -la' } }), 'ls -la');
  assert.equal(guardsMod.extractPermissionShellCommand({ input: { CommandLine: 'rg foo' } }), 'rg foo');
  assert.equal(guardsMod.extractPermissionShellCommand({ input: { command: 'git status -sb' } }), 'git status -sb');
  assert.equal(guardsMod.extractPermissionShellCommand({ detail: { type: 'shell', command: 'rm -rf /' } }), 'rm -rf /');
  assert.equal(guardsMod.extractPermissionShellCommand({ name: 'write_file' }), null);

  // Explicit file-write tools denied for read-only roles, allowed to pass through for writers
  for (const name of ['write_file', 'edit_file', 'Write', 'Edit', 'MultiEdit', 'str_replace_editor', 'apply_patch', 'create_directory', 'delete_path']) {
    for (const role of ['chanpin', 'anchasi']) {
      const req = { id: 'w1', name, actions: [{ id: 'deny-action', behavior: 'deny' }] };
      assert.deepEqual(guardsMod.evaluatePermissionBefore(req, role), { behavior: 'deny', selectedActionId: 'deny-action' }, `${role}:${name}`);
    }
    assert.equal(guardsMod.evaluatePermissionBefore({ id: 'w2', name }, 'gongbu'), null, `writer tool must not be auto-denied: ${name}`);
  }
  for (const name of ['Read', 'Glob', 'Grep', 'read_file', 'list_dir', 'search_files', 'shell']) {
    assert.equal(guardsMod.evaluatePermissionBefore({ id: 'r1', name }, 'chanpin'), null, `read tool must not be auto-denied: ${name}`);
  }

  const policy = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), 'utf8'));
  assert.equal(policy.readOnlyModeByProvider.antigravity, 'plan');
});

test('SCEN-RPA-02: hook and 30s watchdog sweep share bounded requestId dedupe, emit telemetry, respect bypass', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-rpa-')));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: [] } }));
  const telFile = path.join(dir, 'telemetry.jsonl');
  const prev = { ...process.env };
  Object.assign(process.env, {
    PASEO_HOME: home,
    PIPELINE_HOME: SKILL_ROOT,
    PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'),
    PIPELINE_PROVIDER_HEALTH_FILE: path.join(home, 'health.json'),
    PIPELINE_TELEMETRY_FILE: telFile,
    PIPELINE_TELEMETRY: '',
    PIPELINE_PLUGIN_BYPASS: '0',
  });
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const hooks = {};
  let watchdogTick = null;
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => {
    if (ms === 30_000) {
      watchdogTick = fn;
      return realSetInterval(() => {}, 60_000);
    }
    return realSetInterval(fn, ms);
  };
  let dispose;
  try {
    dispose = contribute({
      addHook(name, fn) { hooks[name] = fn; return () => {}; },
      notifications: { send: async () => {} },
    });
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  t.after(async () => { if (dispose) await dispose(); });
  assert.equal(typeof watchdogTick, 'function', 'startWatchdog must register the 30s interval');

  const makeReq = (id, command, extra = {}) => ({
    id,
    provider: 'antigravity',
    name: 'shell',
    kind: 'shell',
    detail: { type: 'shell', command },
    actions: [{ id: 'allow', behavior: 'allow' }],
    ...extra,
  });
  const reqHook = makeReq('req-hook-1', 'rg -n "needle" src');
  const reqWrite = { id: 'req-write-1', provider: 'antigravity', name: 'write_file', kind: 'tool', actions: [{ id: 'deny', behavior: 'deny' }] };
  const reqWatch = makeReq('req-watch-1', 'git status -sb');
  const reqUnsafe = makeReq('req-unsafe-1', 'rm -rf /tmp/x');
  const agent = {
    id: 'chanpin-1',
    title: '[Pipeline] chanpin recon',
    provider: 'antigravity',
    modeId: 'plan',
    metadata: { 'pipeline.control': { role: 'chanpin', access: 'reader' } },
    pendingPermissions: [reqHook, reqWrite, reqWatch, reqUnsafe],
  };
  const responses = [];
  const paseo = {
    agents: {
      async list() { return { entries: [agent] }; },
      ref(agentId) {
        return {
          async respondToPermission(payload) { responses.push({ agentId, ...payload }); },
          async refresh() { return { agent }; },
          async send() {},
        };
      },
    },
    workspaces: { async list() { return { entries: [] }; } },
  };
  const ctx = { paseo };

  await hooks['agent.permission.before']({ agent, request: reqHook }, ctx);
  await hooks['agent.permission.before']({ agent, request: reqWrite }, ctx);
  await hooks['agent.permission.before']({ agent, request: reqHook }, ctx);
  assert.equal(responses.length, 2, 'duplicate hook requestId must be answered at most once');
  assert.deepEqual(responses[0], { agentId: 'chanpin-1', requestId: 'req-hook-1', response: { behavior: 'allow', selectedActionId: 'allow' } });
  assert.deepEqual(responses[1], { agentId: 'chanpin-1', requestId: 'req-write-1', response: { behavior: 'deny', selectedActionId: 'deny' } });

  await watchdogTick();
  assert.equal(responses.length, 3, 'watchdog must skip hook-answered requestIds and answer safe pending once');
  assert.deepEqual(responses[2], { agentId: 'chanpin-1', requestId: 'req-watch-1', response: { behavior: 'allow', selectedActionId: 'allow' } });
  assert.equal(responses.some((r) => r.requestId === 'req-unsafe-1'), false, 'unsafe request must stay unanswered');

  await watchdogTick();
  assert.equal(responses.length, 3, 'second sweep must not re-answer');

  const rows = fs.readFileSync(telFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.event === 'permission_guard');
  assert.equal(rows.length, 3);
  assert.ok(rows.some((r) => r.trigger === 'hook' && r.action === 'allow' && r.reasonCode === 'readonly_shell_command'));
  assert.ok(rows.some((r) => r.trigger === 'hook' && r.action === 'deny' && r.reasonCode === 'readonly_role_file_write'));
  assert.ok(rows.some((r) => r.trigger === 'watchdog' && r.action === 'allow' && r.reasonCode === 'readonly_shell_command'));

  // Bypass kill switch stops both hook and watchdog sweep
  process.env.PIPELINE_PLUGIN_BYPASS = '1';
  const reqBypass = makeReq('req-bypass-1', 'ls -la');
  await hooks['agent.permission.before']({ agent, request: reqBypass }, ctx);
  const store = new stateMod.ControlStateStore(home);
  let handlerCalls = 0;
  const swept = await watchdogMod.sweepReadOnlyPendingPermissions(store, paseo, async () => { handlerCalls += 1; });
  assert.equal(swept, 0);
  assert.equal(handlerCalls, 0);
  assert.equal(responses.some((r) => r.requestId === 'req-bypass-1'), false);
  process.env.PIPELINE_PLUGIN_BYPASS = '0';
});

test('SCEN-RPA-03: read-only search/display segments with verdict literals are not false-positive blocked', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-rpa-guard-'));
  const prevRole = process.env.PIPELINE_ROLE;
  process.env.PIPELINE_ROLE = 'gongbu';
  t.after(() => {
    if (prevRole === undefined) delete process.env.PIPELINE_ROLE;
    else process.env.PIPELINE_ROLE = prevRole;
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const commands = [
    'rg -n "record-review|HUMAN_ACCEPT|--verdict PASS" .',
    'grep -rn "record-review --verdict PASS" .',
    'egrep "record-review HUMAN_ACCEPT" file',
    'fgrep "record-review --verdict PASS" file',
    'ag "record-review --verdict PASS" .',
    'ack "record-review HUMAN_ACCEPT" .',
    'echo "node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --reviewer x"',
    'printf \'%s\\n\' "record-review --verdict PASS"',
    'git grep "record-review --verdict PASS"',
    'git log -S "record-review --verdict PASS"',
    'git show HEAD:file',
    'git diff -- "record-review HUMAN_ACCEPT"',
    'FOO=1 rg "record-review --verdict PASS" .',
    'cd /tmp && echo "record-review --verdict PASS"',
    'rg "record-review" && grep "HUMAN_ACCEPT" file',
  ];
  for (const command of commands) {
    assert.equal(assessAiHumanAccept(command), null, `HUMAN_ACCEPT false positive: ${command}`);
    assert.equal(assessSelfSignedReviewPass(command, cwd), null, `PASS false positive: ${command}`);
  }
});

test('SCEN-RPA-04: real record-review invocations remain blocked across chains and prefixes', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-rpa-guard-'));
  const prevRole = process.env.PIPELINE_ROLE;
  process.env.PIPELINE_ROLE = 'gongbu';
  t.after(() => {
    if (prevRole === undefined) delete process.env.PIPELINE_ROLE;
    else process.env.PIPELINE_ROLE = prevRole;
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  for (const command of [
    'node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --reviewer x',
    'node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --reason "ok"',
    'cd /tmp/repo && node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --reviewer x',
    'VAR=1 node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --reviewer x',
    'rg "record-review" && node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --reviewer x',
    'git grep "record-review" && cd /tmp/repo && node pipeline-run.mjs record-review --verdict=HUMAN_ACCEPT --reviewer x',
  ]) {
    const hit = assessAiHumanAccept(command);
    assert.equal(hit?.reasonCode, 'ai_human_accept_unconfirmed', command);
  }

  for (const command of [
    'node pipeline-run.mjs record-review --mode tier2 --verdict PASS --reviewer x',
    'cd /tmp/repo && node pipeline-run.mjs record-review --verdict PASS --reviewer x',
    'VAR=1 node pipeline-run.mjs record-review --verdict PASS --reviewer x',
    'rg "record-review" && node pipeline-run.mjs record-review --verdict PASS',
    'echo "record-review" && node pipeline-run.mjs record-review --verdict PASS',
    'git grep "record-review" && cd /tmp/repo && node pipeline-run.mjs record-review --verdict=PASS --reviewer x',
  ]) {
    const hit = assessSelfSignedReviewPass(command, cwd);
    assert.equal(hit?.reasonCode, 'self_signed_review_pass', command);
  }
});

test('SCEN-RPA-05: docs aligned, links valid, invariants preserved, zero new server TS files', () => {
  const skillPath = path.join(SKILL_ROOT, 'SKILL.md');
  const overviewPath = path.join(PLUGIN_DIR, 'OVERVIEW.md');
  const principlesPath = path.join(REPO_ROOT, 'docs', 'architecture', 'harness-principles-and-north-star.md');
  const docs = [skillPath, overviewPath, principlesPath];
  for (const docPath of docs) {
    const text = fs.readFileSync(docPath, 'utf8');
    const dir = path.dirname(docPath);
    for (const m of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = m[1].trim();
      if (/^(?:https?:|mailto:|file:)/.test(target)) continue;
      assert.ok(fs.existsSync(path.resolve(dir, target)), `broken link "${target}" in ${path.relative(REPO_ROOT, docPath)}`);
    }
  }
  const skill = fs.readFileSync(skillPath, 'utf8');
  const overview = fs.readFileSync(overviewPath, 'utf8');
  const principles = fs.readFileSync(principlesPath, 'utf8');
  for (const [label, text] of [['SKILL.md', skill], ['OVERVIEW.md', overview], ['principles', principles]]) {
    assert.match(text, /agent\.permission\.before/, `${label} must document agent.permission.before`);
    assert.match(text, /sweepReadOnlyPendingPermissions/, `${label} must document sweepReadOnlyPendingPermissions`);
    assert.match(text, /isSafeReadOnlyShellCommand/, `${label} must document isSafeReadOnlyShellCommand`);
    assert.match(text, /read-only search\/display|search\/display exemption|只读检索\/展示|检索\/展示豁免/i, `${label} must document bash-guard search/display exemption`);
  }

  // Preserved documentation invariants from prior changes
  assert.match(skill, /marks missing signals `?UNVERIFIED`?/);
  assert.match(skill, /continuous:\s*true/);
  assert.match(skill, /yield_turn/);
  assert.match(skill, /singleWriterReason/);
  assert.match(skill, /detached:\s*true,\s*subscribe:\s*true/);
  assert.match(skill, /list_agent_subscriptions/);
  assert.match(skill, /--keep-branch/);
  assert.match(skill, /paseo-baseline-/);
  assert.match(skill, /plan_wave/);
  assert.match(skill, /powCoverageRate/);
  assert.match(overview, /continuous/);
  assert.match(overview, /yield_turn/);
  assert.match(overview, /singleWriterReason/);
  assert.match(overview, /wave_plan/);
  assert.match(overview, /auto_ship_local_and_continue/);
  assert.match(overview, /dirty:/);
  assert.match(overview, /parentAgentId/);
  assert.match(overview, /fromTasks/);
  assert.match(overview, /openOrCreateWorktreeWorkspace/);
  assert.match(overview, /reapOrphanManagedWorkspaces/);
  assert.match(principles, /harness-parity-and-scorecard-v2/);
  assert.match(principles, /warmReuseRate/);
  assert.match(principles, /cacheHitRate/);
  assert.match(principles, /G1/);
  assert.match(principles, /G4–G7|G4–G6/);
  assert.match(principles, /parallelWaveRate/);
  assert.match(principles, /singleWriterOverloadCount/);
  assert.match(principles, /W2-A3/);
  assert.match(principles, /openOrCreateWorktreeWorkspace/);

  const arch = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  assert.match(arch, /2026-12-25/);
  const archDiff = spawnSync('git', ['diff', '--name-only', 'main', '--', 'docs/ARCHITECTURE.md'], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (archDiff.status === 0) assert.equal(archDiff.stdout.trim(), '', 'docs/ARCHITECTURE.md must remain untouched');

  const card = buildScorecard({ cwd: REPO_ROOT, telemetryFile: path.join(os.tmpdir(), 'rpa-nonexistent.jsonl') });
  assert.ok(card.d7.productionLoc <= 13333, `D7 LOC exceeded budget: ${card.d7.productionLoc} > 13333`);

  const baseTs = spawnSync('git', ['ls-tree', '--name-only', 'main', 'skills/paseo-pipeline/plugin/server/'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .stdout.split('\n').filter((f) => f.endsWith('.ts')).sort();
  const curTs = fs.readdirSync(path.join(PLUGIN_DIR, 'server')).filter((f) => f.endsWith('.ts'))
    .map((f) => `skills/paseo-pipeline/plugin/server/${f}`).sort();
  assert.deepEqual(curTs, baseTs);
});
