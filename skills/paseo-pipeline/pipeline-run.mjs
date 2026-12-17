#!/usr/bin/env node
// Unified CLI facade for the SDD pipeline (ADR-0001..0013). Lazy dynamic imports, zero Node-spawning-Node waterfalls.
import fs from 'node:fs';
import path from 'node:path';
import { planOptions, emitOut } from './lib/cli.mjs';

const USAGE = {
  plan: 'plan <change-dir> [--json] [--worker-cap N] [--idle-minutes N]',
  execute: 'execute <change-dir> [--mode auto|light|full] [--worker-cap N] [--max-steers N] [--strict-oracle] [--auto-final] [--dry-run] [--once] [--base main] [--json]',
  fanout: 'fanout <manifest.json> [--eval] [--dry-run] [--force] [--worker-cap N] [--max-steers N] [--strict-oracle] [--base main] [--cwd <dir>] [--json]',
  radar: 'radar [--base main] [--cwd <dir>] [--json]',
  merge: 'merge <change-dir> <task-id> [--timeout=ms] [--allow-attempt-over] [--allow-test-infra] [--strict-oracle]',
  status: 'status <change-dir> [--json]',
  cleanup: 'cleanup <change-dir> [--json] [--change <name>]',
  scenarios: 'scenarios <change-dir> [--json]',
  inspect: 'inspect <change-dir> [--json]',
  freeze: 'freeze <change-dir> [--json] [--explain] [--structural] [--light] [--skip-signer-check] [--strict]',
  profiles: 'profiles [--skill F] [--config F] [--root R] [--json]',
  preflight: 'preflight <repo> [--json] [--strict]',
  acceptance: 'acceptance run|check|sync <change-dir> [--evidence <file>] [--source <full-sha> --execute --timeout <ms>]',
  'prepare-author': 'prepare-author <change-dir> [--repo <path>] [--schema paseo-pipeline|paseo-tier2] [--scaffold] [--capability <cap>] [--hydrate] [--base main] [--json]',
  'prepare-integration': 'prepare-integration <change-dir> [--worktree-root <dir>] [--hydrate] [--replace-hooks] [--json]',
  'prepare-task': 'prepare-task <change-dir> <task-id> [--worktree-root <dir>] [--workspace-dir <dir>] [--hydrate] [--ensure-integration] [--new-attempt] [--allow-attempt-over] [--replace-hooks] [--json]',
  hydrate: 'hydrate [<dir>] [--json]',
  'record-review': 'record-review --mode r0|final|tier2|tier1 --verdict PASS|BLOCKED|INCOMPLETE|HUMAN_ACCEPT --reviewer <id> [--sha <ref>] [--change-dir <dir>] [--write-review-md] [--reason <text>] [--cwd <dir>] [--json]',
  'cp2-merge': 'cp2-merge <change-dir> [--base main] [--verify <cmd>]... [--timeout ms] [--skip-drift-verify] [--json]',
  'tier2-merge': 'tier2-merge <branch> [--base main] [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--no-archive] [--cwd <dir>] [--timeout ms] [--skip-drift-verify] [--json]',
  'tier2-ship': 'tier2-ship [<base>] [--base <name>] [--branch <name>] [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--strict-scope] [--no-red-proof] [--strict-oracle] [--mutate] [--no-mutate] [--auto-review] [--no-archive] [--cwd <dir>] [--timeout ms] [--skip-drift-verify] [--json]',
  'dispatch-slice': 'dispatch-slice <slug> --goal "<text>" --scope "<p1,p2>" [--role gongbu|gaogong|jiangzuo] [--base main] [--verify <cmd>]... [--allow-overlap] [--prepare-only] [--dry-run] [--cli] [--worktree-root <dir>] [--cwd <dir>] [--json]',
  'land-slice': 'land-slice <branch> [--base main] [--verify <cmd>]... [--auto-verify] [--auto-review] [--cleanup] [--no-archive] [--timeout ms] [--cwd <dir>] [--json]',
  brief: 'brief <recon|author|revise|r0|final|tester|worker|reviewer|tier2|tier2-review> --change <name> --repo <path> [--task <id>] [--base <sha>] [--goal <text>] [--json]',
  'worker-check': 'worker-check <change-dir> <task-id> [--timeout ms] [--allow-test-infra] [--static-check <cmd>]',
  'tier2-verify': 'tier2-verify <base> [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--fast] [--incremental] [--working-tree] [--strict-scope] [--no-fail-fast] [--red-proof] [--no-red-proof] [--strict-oracle] [--mutate] [--no-mutate] [--auto-review] [--cwd <dir>] [--timeout ms] [--no-cache] [--json]',
  'oracle-check': 'oracle-check <base> [--head HEAD] [--verify <cmd>]... [--mutate] [--max-mutants N] [--strict] [--cwd <dir>] [--json]',
  'repo-map': 'repo-map [--cwd <dir>] [--write] [--json]',
  'escalate-tier2': 'escalate-tier2 [<slug>] [--into <worktree>] [--branch <name>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]',
  'risk-scan': 'risk-scan <base> [<head>] [--cwd <dir>] [--working-tree] [--files <p1,p2>] [--tracked-only] [--json] [--require-clean]',
  'install-hook': 'install-hook <worktree> [<worktree>...]',
  'role-spec': 'role-spec <role> [--cwd <dir>] [--config <file>] [--json]',
  report: 'report [--days N] [--json]',
};

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h') {
  console.log('Usage: pipeline-run.mjs <subcommand> [options]\n\nSubcommands:\n' + Object.values(USAGE).map((l) => `  ${l}`).join('\n'));
  process.exit(0);
}
if ((rest.includes('--help') || rest.includes('-h')) && Object.hasOwn(USAGE, command)) {
  console.log(`Usage: pipeline-run.mjs ${USAGE[command]}`);
  process.exit(0);
}

const DIRECT_INPROC = {
  brief: ['./brief.mjs', 'runBrief'], 'worker-check': ['./worker-check.mjs', 'runWorkerCheck'],
  'tier2-verify': ['./tier2-verify.mjs', 'runTier2Verify'], freeze: ['./freeze-check.mjs', 'runFreezeCheck'],
  profiles: ['./profiles-check.mjs', 'runProfilesCheck'], preflight: ['./preflight.mjs', 'runPreflight'],
  scenarios: ['./scenarios.mjs', 'runScenarios'], 'risk-scan': ['./risk-scan.mjs', 'runRiskScan'],
  cleanup: ['./lib/cleanup.mjs', 'runCleanup'],
  'prepare-author': ['./lib/worktree-ops.mjs', 'prepareAuthor'], 'prepare-task': ['./lib/worktree-ops.mjs', 'prepareTask'],
  'cp2-merge': ['./lib/merge-ops.mjs', 'runCp2Merge'], 'tier2-merge': ['./lib/merge-ops.mjs', 'runTier2Merge'],
  'tier2-ship': ['./lib/merge-ops.mjs', 'runTier2Ship'], 'escalate-tier2': ['./lib/merge-ops.mjs', 'runEscalateTier2'],
};

async function dispatch() {
  if (Object.hasOwn(DIRECT_INPROC, command)) {
    const [modPath, fnName] = DIRECT_INPROC[command];
    const res = await (await import(modPath))[fnName](rest);
    return typeof res === 'number' ? res : res.status;
  }
  const wt = () => import('./lib/worktree-ops.mjs');
  const git = () => import('./lib/git.mjs');

  if (command === 'acceptance') {
    const [sub, ...subRest] = rest;
    if (sub === 'sync') return (await import('./acceptance-sync.mjs')).runAcceptanceSync(subRest).status;
    let [forwarded, runCwd] = [[...rest], process.cwd()];
    if (sub === 'run' || sub === 'check') {
      let [changeIdx, evidenceIdx] = [-1, -1];
      for (let i = 1; i < forwarded.length; i += 1) {
        const tok = forwarded[i];
        if (tok === '--evidence' || tok === '--source' || tok === '--timeout') { if (tok === '--evidence' && i + 1 < forwarded.length) evidenceIdx = i + 1; i += 1; }
        else if (!tok.startsWith('--') && changeIdx === -1) changeIdx = i;
      }
      if (changeIdx !== -1) {
        const [{ repoTopLevel, worktreeForBranch }, { relInside, headBranchOf }] = await Promise.all([git(), wt()]);
        const abs = fs.existsSync(forwarded[changeIdx]) ? fs.realpathSync(path.resolve(forwarded[changeIdx])) : path.resolve(forwarded[changeIdx]);
        const repoRoot = repoTopLevel(fs.existsSync(abs) ? abs : process.cwd());
        const changeName = path.basename(abs);
        const intBranch = `integration/${changeName}`;
        const relChange = (repoRoot && relInside(repoRoot, abs)) || `openspec/changes/${changeName}`;
        const intWtRaw = repoRoot && headBranchOf(repoRoot) !== intBranch ? worktreeForBranch(repoRoot, intBranch) : null;
        const intWt = intWtRaw ? fs.realpathSync(intWtRaw) : null;
        if (intWt && intWt !== repoRoot && fs.existsSync(path.join(intWt, relChange, 'acceptance.md'))) {
          forwarded[changeIdx] = path.join(intWt, relChange);
          if (evidenceIdx !== -1) forwarded[evidenceIdx] = path.resolve(forwarded[evidenceIdx]);
          runCwd = intWt;
        }
      }
    }
    return (await (await import('./acceptance-run.mjs')).runAcceptance(forwarded, { cwd: runCwd })).status;
  }

  const { fail, parseOrFail } = await wt();
  if (command === 'inspect') {
    const parsed = parseOrFail({ json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail('inspect needs <change-dir>');
    const dir = path.resolve(parsed.positional[0]);
    const [{ runNamespace }, { runScenarios }, { runR0Hotspots }] = await Promise.all([import('./namespace.mjs'), import('./scenarios.mjs'), import('./r0-hotspots.mjs')]);
    const [ns, sc, hs] = [runNamespace([dir, '--json'], { quiet: true }), runScenarios([dir, '--json'], { quiet: true }), runR0Hotspots([dir], { quiet: true })];
    const ok = ns.status === 0 && sc.status === 0 && hs.status === 0;
    emitOut(parsed.options.json, { change: dir, ok, namespace: { exit: ns.status, ...(ns.data ?? { error: ns.stderr }) }, scenarios: { exit: sc.status, ...(sc.data ?? { error: sc.stderr }) }, hotspots: { exit: hs.status, ...(hs.data ?? { error: hs.stderr }) } }, () => {
      console.log(`[inspect] ${dir} (ok=${ok})\n- namespace: exit=${ns.status} prefixes=${ns.data?.scenarios?.length ?? 0}\n- scenarios: exit=${sc.status} declared=${sc.data?.scenarios?.length ?? 0} undeclaredClaims=${sc.data?.undeclaredClaims?.length ?? 0}\n- hotspots: exit=${hs.status} tasks=${hs.data?.tasks?.length ?? 0} requirements=${hs.data?.requirements?.length ?? 0}`);
      for (const s of [ns, sc, hs]) if (s.status !== 0 && s.stderr) console.error(s.stderr);
    });
    return ok ? 0 : 1;
  }
  if (command === 'report') {
    const parsed = parseOrFail({ days: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length) fail('report takes no positional arguments');
    const days = parsed.options.days ? Number(parsed.options.days) : 7;
    if (!Number.isFinite(days) || days <= 0) fail('--days must be a positive number');
    const s = (await import('./lib/telemetry.mjs')).summarizeTelemetry({ days });
    emitOut(parsed.options.json, s, () => {
      const l = [
        `[report] window=${s.windowDays}d events=${s.totalEvents} file=${s.file}`,
        `- tool_guard: rewrite=${s.hookActions.rewrite} deny=${s.hookActions.deny} advise=${s.hookActions.advise}`,
        `- tier2_verify: total=${s.verify.total} pass=${s.verify.pass} review_required=${s.verify.reviewRequired} fail=${s.verify.fail} unprovable=${s.verify.unprovableRejections}${s.verify.p50Ms !== null ? ` latency(p50=${(s.verify.p50Ms / 1000).toFixed(1)}s, p90=${(s.verify.p90Ms / 1000).toFixed(1)}s, max=${(s.verify.maxMs / 1000).toFixed(1)}s)` : ''}`,
        `- worker_check: total=${s.workerCheck.total} pass=${s.workerCheck.pass} fail=${s.workerCheck.fail}`,
        `- tier_stop blocks: total=${s.stopBlocks.total}`,
        ...(s.tierWrite.ask || s.tierWrite.deny ? [`- tier_write: ask=${s.tierWrite.ask} deny=${s.tierWrite.deny}`] : []),
        ...(s.freezeCheck.total ? [`- freeze_check: total=${s.freezeCheck.total} pipeline=${s.freezeCheck.pipeline} handoff=${s.freezeCheck.handoff} failed=${s.freezeCheck.failed}`] : []),
        ...(s.mergeTask.total ? [`- merge_task: total=${s.mergeTask.total} pass=${s.mergeTask.pass} fail=${s.mergeTask.fail}`] : []),
        ...(s.cp2Merge.total ? [`- cp2_merge: total=${s.cp2Merge.total} pass=${s.cp2Merge.pass} fail=${s.cp2Merge.fail} drift_synced=${s.cp2Merge.driftSynced}`] : []),
        ...(s.reviews.total ? [`- reviews: total=${s.reviews.total} pass=${s.reviews.pass} blocked=${s.reviews.blocked} incomplete=${s.reviews.incomplete} human_accept=${s.reviews.humanAccept}`] : []),
        ...(s.fanout?.evals || s.fanout?.runs ? [`- fanout: evals=${s.fanout.evals} (parallel=${s.fanout.parallelRecommended}, serial=${s.fanout.serialRecommended}) runs=${s.fanout.runs} (pass=${s.fanout.passed}, fail=${s.fanout.failed})`] : []),
        ...(s.execute?.runs ? [`- execute: runs=${s.execute.runs} (pass=${s.execute.passed}, fail=${s.execute.failed})${s.execute.p50Ms !== null ? ` p50=${(s.execute.p50Ms / 1000).toFixed(1)}s` : ''}${s.execute.avgSpeedupX !== null ? ` avg_speedup=${s.execute.avgSpeedupX}x` : ''}`] : []),
        ...(s.slices?.dispatched || s.slices?.prepared || s.slices?.landed || s.slices?.landFailed ? [`- slices: dispatched=${s.slices.dispatched} prepared=${s.slices.prepared} landed=${s.slices.landed} failed=${s.slices.landFailed}${s.slices.landP50Ms !== null ? ` land_p50=${(s.slices.landP50Ms / 1000).toFixed(1)}s` : ''}`] : []),
        ...(s.worktreeOverlap?.overlapsDetected ? [`- worktree_overlap: detected=${s.worktreeOverlap.overlapsDetected}`] : []),
      ];
      const ns = s.northStar || {};
      const nsItems = [['tier2_pass', ns.tier2PassRate], ['worker_pass', ns.workerFirstPassRate], ['merge_pass', ns.mergePassRate], ['tier3_handoff', ns.tier3HandoffRate]].filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}%`);
      if (nsItems.length) l.push(`- north_star: ${nsItems.join(', ')}`);
      if (s.pruneCandidates?.length) l.push(`- prune_candidates (${s.windowDays}d 0-hit): ${s.pruneCandidates.join(', ')}`);
      if (s.topReasonCodes.length) l.push(`- top reasons: ${s.topReasonCodes.slice(0, 8).map((r) => `${r.code}=${r.count}`).join(', ')}`);
      console.log(l.join('\n'));
    });
    return 0;
  }
  if (command === 'hydrate') {
    const parsed = parseOrFail({ json: 'boolean' }, rest);
    if (parsed.positional.length > 1) fail('hydrate accepts at most one <dir>');
    const targetDir = path.resolve(parsed.positional[0] || process.cwd());
    if (!fs.existsSync(targetDir)) fail(`missing directory: ${targetDir}`, 3);
    const rootDir = (await git()).repoTopLevel(targetDir) || targetDir;
    const h = (await wt()).hydrateWorktree(rootDir);
    emitOut(parsed.options.json, { dir: rootDir, ...h }, () => { console.log(`[hydrate] ${rootDir}: attempted=${h.attempted}${h.tool ? ` tool=${h.tool} ok=${h.ok}` : ` reason=${h.skippedReason}`}`); if (h.attempted && !h.ok && h.error) console.error(h.error); });
    return h.attempted && !h.ok ? 1 : 0;
  }
  if (command === 'record-review') {
    const parsed = parseOrFail({ mode: 'value', verdict: 'value', reviewer: 'value', sha: 'value', 'change-dir': 'value', 'write-review-md': 'boolean', reason: 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length) fail('record-review takes options only (--mode --verdict --reviewer ...)');
    try {
      const out = (await import('./lib/review-record.mjs')).recordReview({ cwd: parsed.options.cwd || process.cwd(), mode: parsed.options.mode, verdict: parsed.options.verdict, reviewer: parsed.options.reviewer, sha: parsed.options.sha || 'HEAD', changeDir: parsed.options['change-dir'] || null, writeReviewMd: Boolean(parsed.options['write-review-md']), reason: parsed.options.reason || '' });
      emitOut(parsed.options.json, out, () => { console.log(`[record-review] ${out.line} (${out.targets.join(', ')})`); if (out.budgetExhausted && out.verdict === 'BLOCKED') console.log(`[record-review] ${out.mode.toUpperCase()} 1+1 review budget exhausted (${out.blockedRounds} BLOCKED rounds); escalate verbatim to human for --verdict HUMAN_ACCEPT or Terminate (see templates/approvals.md).`); });
      return 0;
    } catch (e) { fail(e.message, 2); }
  }
  if (command === 'plan') {
    const parsed = parseOrFail(planOptions, rest);
    if (parsed.positional.length !== 1) fail('plan needs <change-dir>');
    const [{ changeDirOf, hookWarnings }, { repoTopLevel }] = await Promise.all([wt(), git()]);
    const dir = changeDirOf(parsed.positional[0], { allowBranchOnly: true });
    const root = repoTopLevel(fs.existsSync(dir) ? dir : process.cwd()) || process.cwd();
    for (const w of hookWarnings(path.basename(dir), root)) console.error(`[pipeline-run] ${w}`);
    const planArgs = [...rest];
    const idx = planArgs.indexOf(parsed.positional[0]);
    if (idx !== -1 && fs.existsSync(dir)) planArgs[idx] = dir;
    return (await import('./next-actions.mjs')).runNextActions(planArgs, { cwd: root }).status;
  }
  if (command === 'install-hook') {
    const parsed = parseOrFail({ 'replace-hooks': 'boolean' }, rest);
    return (await wt()).installHooks(parsed.positional.length ? parsed.positional.map((i) => path.resolve(i)) : [process.cwd()], Boolean(parsed.options['replace-hooks'])).ok ? 0 : 1;
  }
  if (command === 'merge') {
    const parsed = parseOrFail({ timeout: 'value', 'allow-attempt-over': 'boolean', 'allow-test-infra': 'boolean', 'strict-oracle': 'boolean' }, rest);
    if (parsed.positional.length !== 2) fail('merge needs <change-dir> <task-id>');
    const [{ changeDirOf, taskAttemptRefs }, { repoTopLevel, worktreeForBranch }] = await Promise.all([wt(), git()]);
    const [dir, taskId] = [changeDirOf(parsed.positional[0]), parsed.positional[1]];
    const change = path.basename(dir);
    const root = repoTopLevel(dir) || repoTopLevel(process.cwd()) || process.cwd();
    const intWt = worktreeForBranch(root, `integration/${change}`);
    const mergeCwd = intWt ? fs.realpathSync(intWt) : root;
    const branch = taskAttemptRefs(mergeCwd, change, taskId).at(-1);
    if (!branch) fail(`no branch for ${taskId} under task/${change}/`, 3);
    const mergeOpts = [...(parsed.options.timeout !== undefined ? [`--timeout=${parsed.options.timeout}`] : []), ...(parsed.options['allow-attempt-over'] ? ['--allow-attempt-over'] : []), ...(parsed.options['allow-test-infra'] ? ['--allow-test-infra'] : []), ...(parsed.options['strict-oracle'] ? ['--strict-oracle'] : [])];
    return (await (await import('./merge-task.mjs')).runMergeTask([branch, taskId, ...mergeOpts], { cwd: mergeCwd })).status;
  }
  if (command === 'prepare-integration') {
    const parsed = parseOrFail({ 'worktree-root': 'value', hydrate: 'boolean', 'replace-hooks': 'boolean', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail('prepare-integration needs <change-dir>');
    const [{ changeDirOf, ensureIntegrationCheckout, logHydration }, { repoTopLevel }] = await Promise.all([wt(), git()]);
    const dir = changeDirOf(parsed.positional[0]);
    const root = repoTopLevel(dir);
    if (!root) fail('prepare-integration must run inside a git repository', 3);
    const out = ensureIntegrationCheckout({ dir, root, worktreeRoot: parsed.options['worktree-root'] || null, hydrate: Boolean(parsed.options.hydrate), replaceHooks: Boolean(parsed.options['replace-hooks']) });
    emitOut(parsed.options.json, out, () => { console.log(`prepared integration: branch=${out.branch} worktree=${out.worktree}`); logHydration(out.hydration); });
    return 0;
  }
  if (command === 'status') {
    const parsed = parseOrFail({ json: 'boolean' }, rest);
    if (parsed.positional.length > 1) fail('status accepts one <change-dir>');
    const [{ changeDirOf }, { repoTopLevel, resolveCommit }, { parseTasks }, { readTasksMarkdown, doneVerification }] = await Promise.all([wt(), git(), import('./lib/tasks.mjs'), import('./lib/tasks-source.mjs')]);
    const dir = changeDirOf(parsed.positional[0], { allowBranchOnly: true });
    const change = path.basename(dir);
    const root = repoTopLevel(fs.existsSync(dir) ? dir : process.cwd()) || process.cwd();
    let markdown; let tasksSource;
    try { ({ markdown, source: tasksSource } = readTasksMarkdown(dir, change)); } catch (e) { fail(`cannot read tasks.md: ${e.message}`, 3); }
    const { tasks, errors } = parseTasks(markdown);
    if (!tasks.length) errors.push({ code: 'EMPTY_TASKS', message: 'tasks.md parsed to zero tasks' });
    if (errors.length) fail(`invalid tasks.md (${tasksSource}):\n${errors.map((e) => `${e.code}${e.task ? ` ${e.task}` : ''}: ${e.message}`).join('\n')}`, 3);
    const done = tasks.filter((t) => t.done);
    const headSha = resolveCommit(root, `refs/heads/integration/${change}`);
    const attention = doneVerification(change, tasks, fs.existsSync(dir) ? dir : root, headSha);
    emitOut(parsed.options.json, { change, integrationHead: headSha, tasksSource, done: done.map((t) => t.id), open: tasks.filter((t) => !t.done).map((t) => t.id), attention }, () => {
      console.log(`${change}${headSha ? ` @ ${headSha.slice(0, 7)}` : ''} (tasks: ${tasksSource})\ndone ${done.length}/${tasks.length}: ${done.map((t) => t.id).join(', ') || 'none'}`);
      for (const t of tasks.filter((i) => !i.done)) console.log(`OPEN ${t.id}: ${t.title}`);
      for (const i of attention) console.log(`ATTENTION ${i.task}: ${i.kind} — ${i.reason}`);
    });
    return 0;
  }
  if (command === 'role-spec') {
    const parsed = parseOrFail({ cwd: 'value', config: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail('role-spec needs <role> [--cwd <dir>] [--config <file>] [--json]');
    const [{ ROLES, profileIdOf }, { loadProfiles, profilePair, profileMatchTokens }] = await Promise.all([import('./lib/roles.mjs'), import('./lib/paseo.mjs')]);
    const [query, key] = [parsed.positional[0].trim(), parsed.positional[0].trim().toLowerCase()];
    const mappedId = profileIdOf(key).toLowerCase();
    const profiles = loadProfiles({ configPath: parsed.options.config || null }).filter(profilePair);
    const matches = profiles.filter((p) => String(p.id || '').trim().toLowerCase() === mappedId || profileMatchTokens(p, { strict: false }).includes(key));
    const avail = profiles.map((p) => `${String(p.id || '').replace(/^agent_profile_/, '')}(${p.name || profilePair(p)})`).join(', ');
    if (matches.length !== 1) fail(matches.length > 1 ? `ambiguous role "${query}"; matching profiles: ${matches.map((p) => p.id).join(', ')}` : `unknown role "${query}"${avail ? `; available: ${avail}` : ''}`);
    const p = matches[0];
    const pid = String(p.id || '').trim().toLowerCase();
    const entry = Object.entries(ROLES).find(([r]) => r === key || profileIdOf(r).toLowerCase() === pid);
    const role = entry?.[0] ?? (pid.startsWith('agent_profile_') ? pid.slice(14) : query);
    const cmdParts = ['paseo', 'run', '--provider', p.provider, '--model', p.model, ...(p.modeId ? ['--mode', p.modeId] : []), ...(parsed.options.cwd ? ['--new-workspace', 'local', '--cwd', JSON.stringify(path.resolve(parsed.options.cwd))] : [])];
    const payload = { ok: true, role, profileId: p.id || null, name: p.name || null, provider: p.provider, model: p.model, pair: profilePair(p), modeId: p.modeId ?? null, thinkingOptionId: p.thinkingOptionId ?? null, isWriter: Boolean(entry?.[1]?.isWriter), paseoRunCmd: cmdParts.join(' ') };
    emitOut(parsed.options.json, payload, () => console.log(`${payload.role} (${payload.name || payload.profileId}): ${payload.pair}${payload.modeId ? ` mode=${payload.modeId}` : ''}${payload.thinkingOptionId ? ` thinking=${payload.thinkingOptionId}` : ''}\ncmd: ${payload.paseoRunCmd}`));
    return 0;
  }
  if (command === 'oracle-check') {
    const parsed = parseOrFail({ head: 'value', verify: 'repeat', mutate: 'boolean', 'max-mutants': 'value', strict: 'boolean', cwd: 'value', timeout: 'value', json: 'boolean' }, rest);
    const base = parsed.positional[0];
    if (!base || parsed.positional.length > 1) fail(`Usage: pipeline-run.mjs ${USAGE['oracle-check']}`);
    const [{ runRedProof, runMicroMutation, writeOracleProof }, { discoverPackageVerifyCommands }, { shaOf }] = await Promise.all([import('./lib/oracle-check.mjs'), import('./lib/verify-runner.mjs'), wt()]);
    const [checkCwd, head, timeout, maxMutants] = [path.resolve(parsed.options.cwd || process.cwd()), parsed.options.head || 'HEAD', Number(parsed.options.timeout ?? '120000'), Number(parsed.options['max-mutants'] ?? '6')];
    const cmds = parsed.options.verify?.length ? parsed.options.verify : discoverPackageVerifyCommands(checkCwd, base);
    const [redProof, mutation] = await Promise.all([runRedProof({ cwd: checkCwd, base, head, verifyCommands: cmds, timeout }), parsed.options.mutate ? runMicroMutation({ cwd: checkCwd, base, head, verifyCommands: cmds, maxMutants, timeout }) : null]);
    const tipSha = shaOf(checkCwd, head);
    if (tipSha) writeOracleProof(checkCwd, { tip: tipSha, base, redProof, mutation });
    const ok = !parsed.options.strict || !redProof?.tautological;
    emitOut(parsed.options.json, { ok, base, head: tipSha || head, commands: cmds, redProof, mutation }, () => { console.log(`[oracle-check] base=${base.slice(0, 7)} head=${(tipSha || head).slice(0, 7)} red=${redProof?.skipped ? `skipped(${redProof.reason})` : redProof?.verdict}`); if (mutation) console.log(`[oracle-check] mutation=${mutation.skipped ? `skipped(${mutation.reason})` : `${mutation.killed}/${mutation.total} (${mutation.scorePct}%)`}`); });
    return ok ? 0 : 39;
  }
  if (command === 'execute') {
    const parsed = parseOrFail({ mode: 'value', 'worker-cap': 'value', 'max-steers': 'value', 'strict-oracle': 'boolean', 'auto-final': 'boolean', 'dry-run': 'boolean', once: 'boolean', base: 'value', 'poll-timeout': 'value', timeout: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail(`Usage: pipeline-run.mjs ${USAGE.execute}`);
    const nOpt = (k, d) => (parsed.options[k] !== undefined ? Number(parsed.options[k]) : d);
    const out = await (await import('./lib/executor.mjs')).runExecute({ changeDir: parsed.positional[0], mode: parsed.options.mode || 'auto', workerCap: nOpt('worker-cap', 5), maxSteers: nOpt('max-steers', 1), dryRun: Boolean(parsed.options['dry-run']), once: Boolean(parsed.options.once), strictOracle: Boolean(parsed.options['strict-oracle']), autoFinal: Boolean(parsed.options['auto-final']), base: parsed.options.base || 'main', pollTimeoutSec: nOpt('poll-timeout', 600), timeoutMs: nOpt('timeout', 1_800_000) });
    emitOut(parsed.options.json, out, () => { console.log(`[execute] ${out.change || parsed.positional[0]} mode=${out.mode} route=${out.route || 'none'} ok=${out.ok}`); if (out.dryRun) console.log(`ready=[${(out.ready || []).join(', ')}] wouldDispatch=[${(out.wouldDispatch || []).join(', ')}]`); else for (const w of out.wavesExecuted || []) console.log(`wave ${w.wave}: dispatched=[${w.dispatched.join(', ')}] merged=[${w.merged.join(', ')}] failed=${w.failed.length}`); if (out.stalledReason) console.error(`[execute] STALLED: ${out.stalledReason}`); for (const b of out.blocking || []) console.error(`BLOCK ${b}`); });
    return out.ok ? 0 : 1;
  }
  if (command === 'repo-map') {
    const parsed = parseOrFail({ cwd: 'value', write: 'boolean', json: 'boolean' }, rest);
    if (parsed.positional.length) fail(`Usage: pipeline-run.mjs ${USAGE['repo-map']}`);
    const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
    const generated = (await import('./lib/code-context.mjs')).generateRepoMap(targetCwd);
    const outPath = parsed.options.write ? path.join(targetCwd, 'openspec', 'repo-map.md') : null;
    if (outPath) { fs.mkdirSync(path.dirname(outPath), { recursive: true }); fs.writeFileSync(outPath, generated.markdown, 'utf8'); }
    emitOut(parsed.options.json, { ok: true, outPath, ...generated }, () => console.log(outPath ? `[repo-map] wrote ${outPath} (${generated.markdown.length}B)` : generated.markdown));
    return 0;
  }
  if (command === 'fanout') {
    const parsed = parseOrFail({ eval: 'boolean', 'dry-run': 'boolean', force: 'boolean', 'worker-cap': 'value', 'max-steers': 'value', 'strict-oracle': 'boolean', base: 'value', cwd: 'value', 'poll-timeout': 'value', timeout: 'value', json: 'boolean' }, rest);
    const mp = parsed.positional[0];
    if (!mp || parsed.positional.length > 1) fail(`Usage: pipeline-run.mjs ${USAGE.fanout}`);
    if (!fs.existsSync(mp)) fail(`missing fanout manifest: ${mp}`, 3);
    const { parseFanoutManifest, evaluateFanout, runFanout } = await import('./lib/fanout.mjs');
    let manifest;
    try { manifest = parseFanoutManifest(fs.readFileSync(mp, 'utf8')); } catch (e) { fail(`invalid fanout manifest: ${e.message}`, 2); }
    const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
    if (parsed.options.eval) {
      const ev = evaluateFanout(manifest, { cwd: targetCwd });
      emitOut(parsed.options.json, ev, () => { console.log(`[fanout eval] ${ev.name}: recommendation=${ev.recommendation} reason=${ev.concurrency.reason} netSpeedup=${ev.concurrency.netSpeedup}x (raw=${ev.concurrency.rawSpeedup}x, overhead=${ev.concurrency.overheadMin}m, contextHygiene=${ev.concurrency.contextHygiene})`); for (const e of ev.errors) console.error(`ERROR ${e}`); for (const o of ev.worktreeOverlaps) console.log(`ADVISE worktree overlap with ${o.branch}: ${o.files.join(', ')}`); console.log(`NEXT: ${ev.nextAction}`); });
      return ev.ok ? 0 : 1;
    }
    const nOpt = (k, d) => (parsed.options[k] !== undefined ? Number(parsed.options[k]) : d);
    const out = await runFanout({ manifest, cwd: targetCwd, dryRun: Boolean(parsed.options['dry-run']), force: Boolean(parsed.options.force), workerCap: nOpt('worker-cap', 5), maxSteers: nOpt('max-steers', 1), strictOracle: Boolean(parsed.options['strict-oracle']), base: parsed.options.base || null, pollTimeoutSec: nOpt('poll-timeout', 600), timeoutMs: nOpt('timeout', 1_800_000) });
    emitOut(parsed.options.json, out, () => { console.log(`[fanout] ${manifest.name}: ok=${out.ok}${out.dryRun ? ' (dry-run)' : ''}${out.stage ? ` stage=${out.stage}` : ''}`); if (out.error) console.error(out.error); if (out.wouldDispatch) console.log(`wouldDispatch=[${out.wouldDispatch.join(', ')}]`); });
    return out.ok ? 0 : 1;
  }
  if (command === 'radar') {
    const parsed = parseOrFail({ base: 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length) fail(`Usage: pipeline-run.mjs ${USAGE.radar}`);
    const out = (await git()).detectWorktreeOverlaps({ cwd: path.resolve(parsed.options.cwd || process.cwd()), base: parsed.options.base || null });
    emitOut(parsed.options.json, out, () => { console.log(`[radar] worktree=${out.currentWorktree || 'none'} base=${out.base || 'none'} checked=${out.checkedWorktrees} overlaps=${out.overlaps.length}`); for (const o of out.overlaps) console.log(`OVERLAP ${o.branch} (${o.worktree}): ${o.files.join(', ')}`); });
    return 0;
  }
  if (command === 'dispatch-slice') {
    const parsed = parseOrFail({ goal: 'value', scope: 'repeat', role: 'value', base: 'value', verify: 'repeat', 'allow-overlap': 'boolean', 'prepare-only': 'boolean', 'dry-run': 'boolean', cli: 'boolean', 'worktree-root': 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail(`Usage: pipeline-run.mjs ${USAGE['dispatch-slice']}`);
    const [{ dispatchSlice }, { hydrateWorktree, installHooks }] = await Promise.all([import('./lib/slice-dispatch.mjs'), wt()]);
    const out = dispatchSlice({ slug: parsed.positional[0], goal: parsed.options.goal || '', scope: parsed.options.scope || [], role: parsed.options.role || 'gongbu', base: parsed.options.base || null, verify: parsed.options.verify || [], worktreeRoot: parsed.options['worktree-root'] || null, cwd: parsed.options.cwd || process.cwd(), allowOverlap: Boolean(parsed.options['allow-overlap']), prepareOnly: Boolean(parsed.options['prepare-only']), dryRun: Boolean(parsed.options['dry-run']), cli: Boolean(parsed.options.cli), hydrateFn: hydrateWorktree, installHooksFn: installHooks });
    emitOut(parsed.options.json, out, () => {
      if (!out.ok) { console.error(`[dispatch-slice] FAILED (${out.stage}): ${out.error}`); return; }
      const stateLabel = out.agentId ? ` agent=${out.agentId}` : (out.dryRun ? ' (dry-run)' : (out.workspaceId ? ` workspace=${out.workspaceId} (ready for mcp__paseo__create_agent)` : ' (prepared)'));
      console.log(`[dispatch-slice] ${out.slug}: branch=${out.branch} role=${out.role} worktree=${out.worktree}${stateLabel}`);
      if (out.verifyCommands?.length) console.log(`  verify: ${out.verifyCommands.join(' ; ')}`);
      if (out.cliWarning) console.log(`  warning: ${out.cliWarning}`);
      if (!out.agentId && !out.dryRun && out.workspaceId) {
        console.log('  next: call mcp__paseo__create_agent with the payload below (auto-registers finish callback):');
        console.log(`  payload: ${JSON.stringify(out.createAgentPayload)}`);
      }
    });
    return out.ok ? 0 : (out.code ?? 1);
  }
  if (command === 'land-slice') {
    const parsed = parseOrFail({ base: 'value', verify: 'repeat', 'auto-verify': 'boolean', 'auto-review': 'boolean', cleanup: 'boolean', 'no-archive': 'boolean', timeout: 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail(`Usage: pipeline-run.mjs ${USAGE['land-slice']}`);
    const out = await (await import('./lib/slice-dispatch.mjs')).landSlice({ branch: parsed.positional[0], base: parsed.options.base || null, verify: parsed.options.verify || [], autoVerify: parsed.options['auto-verify'] !== false, autoReview: Boolean(parsed.options['auto-review']), cleanup: Boolean(parsed.options.cleanup), noArchive: Boolean(parsed.options['no-archive']), timeout: parsed.options.timeout || null, cwd: parsed.options.cwd || process.cwd() });
    emitOut(parsed.options.json, out, () => { if (!out.ok) { console.error(`[land-slice] FAILED (${out.stage}): ${out.error}`); return; } console.log(`[land-slice] ok: ${out.branch} -> ${out.base} @ ${out.mergedSha?.slice(0, 7) || 'HEAD'}${out.archive?.attempted ? ` (archive=${out.archive.ok ? 'ok' : 'warn'})` : ''}${out.cleanup ? ` (cleanup wt=${out.cleanup.removedWorktree} branch=${out.cleanup.deletedBranch})` : ''}`); });
    return out.ok ? 0 : (out.code ?? 1);
  }
  fail(`usage: pipeline-run.mjs ${Object.keys(USAGE).join('|')} ...`, 2);
}

try { process.exitCode = await dispatch(); }
catch (err) {
  console.error(`[pipeline-run] ${err.message}`);
  process.exitCode = typeof err?.code === 'number' ? err.code : 1;
}
