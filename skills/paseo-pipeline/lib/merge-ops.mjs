// Verified fast-forward merges (cp2-merge, tier2-merge, tier2-ship), OpenSpec archiving, and escalate-tier2.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseTimeout, emitOut } from './cli.mjs';
import { runGit, worktreeForBranch, primaryWorktree, gitDirOf, commonGitDir, repoTopLevel, resolveCommit, defaultBranchOf, diffNamesZ, porcelainRaw } from './git.mjs';
import { realOrResolved, existingAncestor, filterDirtyPorcelain } from './paths.mjs';
import { CliFail, fail, parseOrFail, relInside, shaOf, headBranchOf, hydrateWorktree } from './worktree-ops.mjs';

function resolveTargetBaseWt({ root, baseBranch, commandName }) {
  const raw = worktreeForBranch(root, baseBranch) || (runGit(root, ['symbolic-ref', '--short', 'HEAD']).stdout.trim() === baseBranch ? root : null);
  const target = raw ? realOrResolved(raw) : null;
  if (!target) fail(`checkout ${baseBranch} in a clean worktree before ${commandName}`, 3);
  if (filterDirtyPorcelain(porcelainRaw(target)).realDirtyLines.length > 0) fail(`${baseBranch} worktree ${target} has uncommitted changes; aborting merge`, 3);
  return target;
}
function readDriftMarker(p) {
  if (!p || !fs.existsSync(p)) return null;
  const raw = fs.readFileSync(p, 'utf8').trim();
  if (!raw) return {};
  try { const o = JSON.parse(raw); return o && typeof o === 'object' ? o : { baseSha: raw }; } catch { return { baseSha: raw }; }
}
function resolveDriftSignoff({ signoffCwd, root, relChangeDir, tipSha, tipRef, driftMarker, mode, findReviewSignoff, branchWt = null, branch = null }) {
  const lookup = (sha, ref) => findReviewSignoff({ cwd: signoffCwd, changeDir: relChangeDir, sha, ref, mode }) || (branchWt && branchWt !== root ? findReviewSignoff({ cwd: root, changeDir: relChangeDir, sha, ref: ref || branch, mode }) : null);
  const tipSignoff = lookup(tipSha, tipRef);
  let validSha = ['PASS', 'HUMAN_ACCEPT'].includes(tipSignoff?.verdict) ? tipSha : null;
  if (!validSha && driftMarker?.signedPreSyncSha && runGit(root, ['merge-base', '--is-ancestor', driftMarker.signedPreSyncSha, tipSha]).status === 0 && ['PASS', 'HUMAN_ACCEPT'].includes(lookup(driftMarker.signedPreSyncSha, driftMarker.signedPreSyncSha)?.verdict)) validSha = driftMarker.signedPreSyncSha;
  return { tipSignoff, validSha };
}
function tryArchiveOpenSpecChange(targetBaseWt, changeName, { skipArchive = false } = {}) {
  if (skipArchive || !changeName) return { attempted: false, skippedReason: skipArchive ? 'opt-out' : 'no-change' };
  const changeDir = path.join(targetBaseWt, 'openspec', 'changes', changeName);
  if (!fs.existsSync(changeDir)) return { attempted: false, skippedReason: 'not-present', change: changeName };
  const res = spawnSync('openspec', ['archive', changeName, '-y', ...(fs.existsSync(path.join(changeDir, 'specs')) ? [] : ['--skip-specs'])], { cwd: targetBaseWt, encoding: 'utf8', timeout: 60_000 });
  if (res.error || res.status !== 0) return { attempted: true, ok: false, change: changeName, error: (res.error?.message || res.stderr || res.stdout || `exit ${res.status}`).trim().slice(0, 240) };
  if (!porcelainRaw(targetBaseWt).trim()) return { attempted: true, ok: true, change: changeName, committed: false };
  const add = runGit(targetBaseWt, ['add', 'openspec']);
  if (add.status !== 0) return { attempted: true, ok: false, change: changeName, error: `git add openspec failed: ${add.stderr.trim()}` };
  const cm = runGit(targetBaseWt, ['commit', '-m', `chore(openspec): archive ${changeName}`]);
  return cm.status !== 0 ? { attempted: true, ok: false, change: changeName, error: `git commit archive failed: ${cm.stderr.trim()}` } : { attempted: true, ok: true, change: changeName, committed: true, archiveSha: shaOf(targetBaseWt, 'HEAD') };
}
async function runVerifiedFastForwardMerge({
  eventName, tier, branch, baseBranch, branchWt, targetBaseWt, baseShaBefore, pendingDriftMarker, driftMarker,
  skipDriftVerify, timeout, json, quiet, resolveVerifyCommands, buildMarkerPayload, onDriftVerified,
  emptyVerifyMessage, missingWtMessage, dirtyWtMessage, conflictHint = 'resolve manually and re-run Verify',
}) {
  const { recordEvent } = await import('./telemetry.mjs');
  const failMerge = (v, r, m, code = 3) => { recordEvent(eventName, { tier, ok: false, verdict: v, reasonCode: r }); fail(m, code); };
  let [driftedSynced, driftVerified, driftVerifyResults] = [Boolean(driftMarker), false, []];
  if (runGit(targetBaseWt, ['merge-base', '--is-ancestor', baseShaBefore, branch]).status !== 0) {
    if (!branchWt) fail(`${baseBranch} advanced past ${branch} base and ${branch} has no checked-out worktree to sync`, 3);
    if (filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) fail(`branch worktree ${branchWt} is dirty`, 3);
    if (runGit(branchWt, ['merge', '--no-ff', '--no-edit', baseBranch]).status !== 0) { runGit(branchWt, ['merge', '--abort']); failMerge('conflict', 'merge_conflict', `${baseBranch} drifted and conflicts with ${branch}; ${conflictHint}`, 10); }
    driftedSynced = true;
    if (pendingDriftMarker) fs.writeFileSync(pendingDriftMarker, `${JSON.stringify(buildMarkerPayload())}\n`);
  }
  if (driftedSynced) {
    if (skipDriftVerify) { if (pendingDriftMarker && fs.existsSync(pendingDriftMarker)) fs.unlinkSync(pendingDriftMarker); }
    else {
      if (!branchWt) failMerge('missing_wt', 'missing_wt', missingWtMessage);
      if (filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) failMerge('dirty_wt', 'dirty_wt', dirtyWtMessage);
      const [{ proveVerifyCommand }, { runVerifyCommand }] = await Promise.all([import('./verify-policy.mjs'), import('./verify-runner.mjs')]);
      const cmds = resolveVerifyCommands();
      const unprovable = cmds.map((c) => ({ c, ...proveVerifyCommand(c) })).filter((r) => !r.ok);
      if (!cmds.length || unprovable.length) failMerge('drift_unverified', 'verify_unprovable', `synced ${baseBranch} drift into ${branch}, but refusing to fast-forward ${baseBranch} unverified (${!cmds.length ? emptyVerifyMessage : `unprovable Verify command(s): ${unprovable.map((u) => u.c).join(', ')}`}); run Verify in ${branchWt} or re-run with --verify "<cmd>"`, 20);
      for (const cmd of cmds) {
        const res = await runVerifyCommand(cmd, { cwd: branchWt, timeout, streamToStdout: !quiet && !json });
        driftVerifyResults.push({ command: cmd, ok: res.ok, status: res.status, durationMs: res.durationMs });
        if (!res.ok) failMerge('drift_verify_failed', 'verify_failed', `synced ${baseBranch} drift into ${branch}, but post-sync Verify failed (command=${cmd}, status=${res.status}); ${baseBranch} was NOT updated — fix in ${branchWt} before merging`, 20);
      }
      onDriftVerified?.(shaOf(branchWt, 'HEAD'));
      if (pendingDriftMarker && fs.existsSync(pendingDriftMarker)) fs.unlinkSync(pendingDriftMarker);
      driftVerified = true;
    }
  }
  const ff = runGit(targetBaseWt, ['merge', '--ff-only', branch]);
  if (ff.status !== 0) failMerge('ff_failed', 'ff_failed', `fast-forward merge into ${baseBranch} failed: ${ff.stderr}`, 1);
  const mergedSha = shaOf(targetBaseWt, 'HEAD');
  recordEvent(eventName, { tier, ok: true, verdict: driftedSynced ? 'drift_synced' : 'clean', count: driftVerifyResults.length });
  return { rollbackSha: baseShaBefore, mergedSha, driftedSynced, driftVerified, driftVerifyResults };
}

export async function runCp2Merge(argv, { quiet = false } = {}) {
  const parsed = parseOrFail({ base: 'value', verify: 'repeat', timeout: 'value', 'skip-drift-verify': 'boolean', 'no-archive': 'boolean', json: 'boolean' }, argv);
  if (parsed.positional.length !== 1) fail('cp2-merge needs <change-dir>');
  const timeout = parseTimeout(parsed.options.timeout);
  if (timeout === null) fail('--timeout must be a positive integer');
  const cur = existingAncestor(parsed.positional[0]);
  const relTail = path.relative(cur, path.resolve(parsed.positional[0] || '.'));
  const dir = relTail && !relTail.startsWith('..') && !path.isAbsolute(relTail) ? path.join(realOrResolved(cur), relTail) : realOrResolved(parsed.positional[0] || '.');
  const root = repoTopLevel(realOrResolved(cur));
  if (!root) fail('not a git repository', 3);
  const relChangeDir = relInside(root, dir);
  if (!relChangeDir) fail(`change directory ${dir} is outside repository ${root}`, 3);
  const [change, baseBranch] = [path.basename(dir), parsed.options.base || 'main'];
  const integrationBranch = `integration/${change}`;
  if (!resolveCommit(root, `refs/heads/${integrationBranch}`)) fail(`missing branch ${integrationBranch}`, 3);
  const intWt = worktreeForBranch(root, integrationBranch);
  const targetBaseWt = resolveTargetBaseWt({ root: primaryWorktree(root) || root, baseBranch, commandName: 'cp2-merge' });
  const intDirty = intWt ? filterDirtyPorcelain(porcelainRaw(intWt)).realDirtyLines : [];
  if (intDirty.length) fail(`working tree is not clean (${intDirty.length} entries); commit/stash integration work first`, 3);
  const [baseShaBefore, integrationTip] = [shaOf(targetBaseWt, baseBranch), shaOf(targetBaseWt, integrationBranch)];

  const [{ parseTasks }, { parseAcceptanceTable }, { findReviewSignoff }, { recordEvent }] = await Promise.all([import('./tasks.mjs'), import('./acceptance.mjs'), import('./review-record.mjs'), import('./telemetry.mjs')]);
  const failCp2 = (v, r, m) => { recordEvent('cp2_merge', { tier: '3', ok: false, verdict: v, reasonCode: r }); fail(m, 3); };
  const intTasksMd = intWt && fs.existsSync(path.join(intWt, relChangeDir, 'tasks.md')) ? fs.readFileSync(path.join(intWt, relChangeDir, 'tasks.md'), 'utf8')
    : (() => { const s = runGit(root, ['show', `${integrationBranch}:${relChangeDir}/tasks.md`]); return s.status === 0 ? s.stdout : null; })();
  if (!intTasksMd) failCp2('incomplete_tasks', 'missing_tasks', `missing tasks.md on ${integrationBranch}; cannot merge unverified change`);
  const parsedInt = parseTasks(intTasksMd);
  const incomplete = parsedInt.tasks.filter((t) => !t.checked || !t.done);
  if (parsedInt.errors.length || !parsedInt.tasks.length || incomplete.length) failCp2('incomplete_tasks', 'incomplete_tasks', `refusing cp2-merge: ${integrationBranch} has ${!parsedInt.tasks.length ? 'no tasks found' : parsedInt.errors.length ? `${parsedInt.errors.length} tasks.md error(s)` : `incomplete tasks: ${incomplete.map((t) => t.id).join(', ')}`} (every task must be checked Done before CP-2)`);

  const gitCommon = commonGitDir(root);
  const pendingDriftMarker = gitCommon ? path.join(gitCommon, `paseo-cp2-pending-${change.replace(/[^A-Za-z0-9._-]/g, '_')}`) : null;
  const driftMarker = readDriftMarker(pendingDriftMarker);
  const { tipSignoff, validSha: signedPreSyncSha } = resolveDriftSignoff({ signoffCwd: intWt || root, root, relChangeDir, tipSha: integrationTip, tipRef: intWt ? null : integrationBranch, driftMarker, mode: 'final', findReviewSignoff });
  if (tipSignoff?.verdict === 'BLOCKED') failCp2('final_blocked', 'final_blocked', `FINAL review is BLOCKED on ${integrationBranch} (${integrationTip.slice(0, 7)})`);
  if (!signedPreSyncSha) failCp2('missing_final_signoff', 'missing_final_signoff', `refusing cp2-merge: missing valid FINAL signoff (PASS or HUMAN_ACCEPT) for ${integrationBranch} @ ${integrationTip.slice(0, 7)}`);

  const mergeOut = await runVerifiedFastForwardMerge({
    eventName: 'cp2_merge', tier: '3', branch: integrationBranch, baseBranch, branchWt: intWt, targetBaseWt, baseShaBefore, pendingDriftMarker, driftMarker,
    skipDriftVerify: Boolean(parsed.options['skip-drift-verify']), timeout, json: parsed.options.json, quiet,
    buildMarkerPayload: () => ({ baseSha: baseShaBefore, signedPreSyncSha: driftMarker?.signedPreSyncSha || signedPreSyncSha || integrationTip }),
    resolveVerifyCommands: () => {
      const cmds = [...(parsed.options.verify ?? [])];
      const intChangeDir = intWt ? path.join(intWt, 'openspec', 'changes', change) : null;
      if (!cmds.length && intChangeDir && fs.existsSync(path.join(intChangeDir, 'acceptance.md'))) for (const row of parseAcceptanceTable(fs.readFileSync(path.join(intChangeDir, 'acceptance.md'), 'utf8')).rows) if (/^yes$/i.test(row.required) && row.verify && !cmds.includes(row.verify)) cmds.push(row.verify);
      if (!cmds.length && intChangeDir && fs.existsSync(path.join(intChangeDir, 'tasks.md'))) for (const t of parseTasks(fs.readFileSync(path.join(intChangeDir, 'tasks.md'), 'utf8')).tasks) { const v = String(t.verify || '').replace(/^`(.+)`$/, '$1').trim(); if (v && !cmds.includes(v)) cmds.push(v); }
      return cmds;
    },
    emptyVerifyMessage: 'no Verify commands found in --verify, acceptance.md, or tasks.md',
    missingWtMessage: `pending post-drift Verify requires a checked-out worktree for ${integrationBranch}; check it out, verify, and retry cp2-merge`,
    dirtyWtMessage: `integration worktree ${intWt} is dirty; commit or clean changes before retrying cp2-merge`,
    conflictHint: `resolve manually in ${intWt} and re-run Verify`,
  });
  const archive = tryArchiveOpenSpecChange(targetBaseWt, change, { skipArchive: Boolean(parsed.options['no-archive']) });
  const payload = { change, base: baseBranch, ...mergeOut, archive };
  if (!quiet) emitOut(parsed.options.json, payload, () => console.log(`cp2-merge ok: ${integrationBranch} -> ${baseBranch} @ ${mergeOut.mergedSha.slice(0, 7)} (rollback=${baseShaBefore.slice(0, 7)}${mergeOut.driftedSynced ? `, synced main drift & verified (${mergeOut.driftVerifyResults.length} cmd)` : ''}${archive.attempted ? `, archive=${archive.ok ? 'ok' : 'warn'}` : ''})`));
  return { status: 0, data: payload };
}

export async function runTier2Merge(argv, { cwd: defaultCwd = process.cwd(), quiet = false, precomputedRisk = null } = {}) {
  const parsed = parseOrFail({ base: 'value', 'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', 'no-archive': 'boolean', cwd: 'value', timeout: 'value', 'skip-drift-verify': 'boolean', json: 'boolean' }, argv);
  if (parsed.positional.length !== 1) fail('tier2-merge needs <branch>');
  const branch = parsed.positional[0];
  const timeout = parseTimeout(parsed.options.timeout);
  if (timeout === null) fail('--timeout must be a positive integer');
  const cwd = path.resolve(defaultCwd, parsed.options.cwd || '.');
  const root = repoTopLevel(cwd);
  if (!root) fail(`not a git repository: ${cwd}`, 3);
  const baseBranch = parsed.options.base || 'main';
  if (branch === baseBranch) fail(`branch and --base cannot both be ${baseBranch}`);
  if (!resolveCommit(root, `refs/heads/${branch}`)) fail(`missing branch ${branch}`, 3);
  const branchWt = (() => { const r = worktreeForBranch(root, branch); return r ? fs.realpathSync(r) : null; })();
  if (branchWt && filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) fail(`branch worktree ${branchWt} has uncommitted changes; commit/clean and re-run tier2-verify`, 3);
  const targetBaseWt = resolveTargetBaseWt({ root, baseBranch, commandName: 'tier2-merge' });
  const [branchTip, baseShaBefore, checkCwd] = [shaOf(root, branch), shaOf(targetBaseWt, baseBranch), branchWt || root];
  const absChange = parsed.options['change-dir'] ? path.resolve(checkCwd, parsed.options['change-dir']) : null;
  const relChangeDir = absChange ? relInside(checkCwd, absChange) : null;
  if (absChange && !relChangeDir) fail(`change directory ${absChange} is outside repository ${checkCwd}`, 3);
  const changeName = absChange ? path.basename(absChange) : null;

  const [{ findReviewSignoff, isSignoffOnlyDescendant }, { scanRepo }, { recordEvent }, { discoverPackageVerifyCommands }] = await Promise.all([import('./review-record.mjs'), import('./risk-scan.mjs'), import('./telemetry.mjs'), import('./verify-runner.mjs')]);
  const failT2 = (v, r, m) => { recordEvent('tier2_merge', { tier: '2', ok: false, verdict: v, reasonCode: r, repo: root }, { cwd: root }); fail(m, 3); };
  const gitCommon = commonGitDir(root);
  const pendingDriftMarker = gitCommon ? path.join(gitCommon, `paseo-tier2-pending-${branch.replace(/[^A-Za-z0-9._-]/g, '_')}`) : null;
  const driftMarker = readDriftMarker(pendingDriftMarker);
  const rFile = branchWt && gitDirOf(branchWt) ? path.join(gitDirOf(branchWt), 'paseo-tier2-verify.json') : null;
  let receipt = null;
  if (rFile && fs.existsSync(rFile)) try { receipt = JSON.parse(fs.readFileSync(rFile, 'utf8')); } catch {}
  const shaOk = (s, sha) => Boolean(s && s.allVerifyPassed === true && s.tip && (s.tip === sha || isSignoffOnlyDescendant(checkCwd, s.tip, sha, changeName)));
  let validVerify = shaOk(receipt, branchTip);
  let verifiedPreSyncSha = validVerify ? receipt.tip : null;
  if (!validVerify && driftMarker?.verifiedPreSyncSha && runGit(root, ['merge-base', '--is-ancestor', driftMarker.verifiedPreSyncSha, branchTip]).status === 0 && shaOk(receipt, driftMarker.verifiedPreSyncSha)) { validVerify = true; verifiedPreSyncSha = driftMarker.verifiedPreSyncSha; }
  if (!validVerify) failT2('missing_verify_receipt', 'missing_verify_receipt', `refusing tier2-merge: missing or stale tier2-verify PASS receipt for ${branch} @ ${branchTip.slice(0, 7)}; run \`pipeline-run.mjs tier2-verify ${baseBranch}\` in its worktree first`);

  const { tipSignoff, validSha: validReviewSha } = resolveDriftSignoff({ signoffCwd: checkCwd, root, relChangeDir, tipSha: branchTip, tipRef: branchWt ? null : branch, driftMarker, mode: 'tier2', findReviewSignoff, branchWt, branch });
  if (tipSignoff?.verdict === 'BLOCKED') failT2('review_blocked', 'review_blocked', `Tier 2 review is BLOCKED on ${branch} (${branchTip.slice(0, 7)})`);
  const risk = precomputedRisk || scanRepo({ cwd: checkCwd, base: baseBranch, head: branchTip });
  if (risk.reviewRequired && !validReviewSha) failT2('missing_review_signoff', 'missing_review_signoff', `refusing tier2-merge: missing valid Tier 2 review signoff (PASS or HUMAN_ACCEPT) for risky diff on ${branch} @ ${branchTip.slice(0, 7)}`);

  const mergeOut = await runVerifiedFastForwardMerge({
    eventName: 'tier2_merge', tier: '2', branch, baseBranch, branchWt, targetBaseWt, baseShaBefore, pendingDriftMarker, driftMarker,
    skipDriftVerify: Boolean(parsed.options['skip-drift-verify']), timeout, json: parsed.options.json, quiet,
    buildMarkerPayload: () => ({ baseSha: baseShaBefore, verifiedPreSyncSha: driftMarker?.verifiedPreSyncSha || verifiedPreSyncSha || branchTip, signedPreSyncSha: driftMarker?.signedPreSyncSha || validReviewSha || branchTip, verifyCommands: receipt?.commands || [] }),
    resolveVerifyCommands: () => {
      let cmds = [...(parsed.options.verify ?? [])];
      if (!cmds.length && receipt?.commands?.length) cmds = [...receipt.commands];
      if (!cmds.length && driftMarker?.verifyCommands?.length) cmds = [...driftMarker.verifyCommands];
      if (!cmds.length && parsed.options['auto-verify']) cmds = discoverPackageVerifyCommands(branchWt, baseBranch);
      return cmds;
    },
    onDriftVerified: (syncedHead) => { if (rFile && receipt) try { fs.writeFileSync(rFile, JSON.stringify({ ...receipt, tip: syncedHead, at: Date.now() })); } catch {} },
    emptyVerifyMessage: 'no Verify commands found in receipt, --verify, or --auto-verify',
    missingWtMessage: `pending post-drift Verify requires a checked-out worktree for ${branch}`,
    dirtyWtMessage: `branch worktree ${branchWt} is dirty; commit or clean changes before retrying tier2-merge`,
    conflictHint: `resolve manually in ${branchWt} and re-run tier2-verify`,
  });
  const archiveTarget = changeName || (() => { const names = new Set(); for (const rel of diffNamesZ(targetBaseWt, [`${baseShaBefore}..${mergeOut.mergedSha}`])) { const m = rel.replace(/\\/g, '/').match(/^openspec\/changes\/([^/]+)\//); if (m && m[1] !== 'archive') names.add(m[1]); } return names.size === 1 ? [...names][0] : null; })();
  const archive = tryArchiveOpenSpecChange(targetBaseWt, archiveTarget, { skipArchive: Boolean(parsed.options['no-archive']) });
  const payload = { ok: true, branch, base: baseBranch, ...mergeOut, archive };
  if (!quiet) emitOut(parsed.options.json, payload, () => console.log(`tier2-merge ok: ${branch} -> ${baseBranch} @ ${mergeOut.mergedSha.slice(0, 7)} (rollback=${baseShaBefore.slice(0, 7)}${mergeOut.driftedSynced ? `, synced drift & verified (${mergeOut.driftVerifyResults.length} cmd)` : ''}${archive.attempted ? `, archive=${archive.ok ? 'ok' : 'warn'}` : ''})`));
  return { status: 0, data: payload };
}

export async function runTier2Ship(argv, { cwd: defaultCwd = process.cwd(), quiet = false } = {}) {
  const parsed = parseOrFail({ base: 'value', branch: 'value', 'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', 'strict-scope': 'boolean', 'no-fail-fast': 'boolean', 'red-proof': 'boolean', 'no-red-proof': 'boolean', 'strict-oracle': 'boolean', mutate: 'boolean', 'no-mutate': 'boolean', 'auto-review': 'boolean', 'no-archive': 'boolean', cwd: 'value', timeout: 'value', 'skip-drift-verify': 'boolean', 'no-cache': 'boolean', json: 'boolean' }, argv);
  if (parsed.positional.length > 1) fail('Usage: pipeline-run.mjs tier2-ship [<base>] [options]');
  const root = repoTopLevel(path.resolve(defaultCwd, parsed.options.cwd || '.'));
  if (!root) fail(`not a git repository: ${parsed.options.cwd || defaultCwd}`, 3);
  const branch = parsed.options.branch || headBranchOf(root);
  const wtCwd = realOrResolved((parsed.options.branch ? worktreeForBranch(root, branch) : root) || root);
  const baseBranch = parsed.positional[0] || parsed.options.base || defaultBranchOf(wtCwd) || 'main';
  if (!branch || branch === baseBranch) fail(`tier2-ship must target a feature branch distinct from ${baseBranch}`, 3);

  const shared = [...(parsed.options['change-dir'] ? ['--change-dir', parsed.options['change-dir']] : []), ...((parsed.options.verify ?? []).flatMap((v) => ['--verify', v])), ...(parsed.options['auto-verify'] ? ['--auto-verify'] : []), ...(parsed.options.timeout !== undefined ? ['--timeout', String(parsed.options.timeout)] : [])];
  const autoRed = !parsed.options['no-red-proof'] && process.env.PIPELINE_RED_PROOF !== 'off';
  const verifyArgs = [baseBranch, ...shared, ...['strict-scope', 'no-fail-fast', 'no-red-proof', 'strict-oracle', 'mutate', 'no-mutate', 'auto-review', 'no-cache'].filter((f) => parsed.options[f]).map((f) => `--${f}`), ...((parsed.options['red-proof'] || autoRed) ? ['--red-proof'] : []), '--cwd', wtCwd, '--json'];
  const verifyRes = await (await import('../tier2-verify.mjs')).runTier2Verify(verifyArgs, { cwd: wtCwd, quiet: true });
  const verifyData = verifyRes.data;
  if (verifyRes.status !== 0 || verifyData?.verdict !== 'PASS') {
    const out = { ok: false, stage: 'tier2-verify', branch, base: baseBranch, verdict: verifyData?.verdict || 'FAIL', verify: verifyData, ...(verifyRes.stderr ? { error: verifyRes.stderr } : {}) };
    if (!quiet) emitOut(parsed.options.json, out, () => { console.error(`[tier2-ship] stopped at tier2-verify: verdict=${out.verdict}`); if (verifyRes.stderr) console.error(verifyRes.stderr); for (const a of verifyData?.nextActions || []) if (a.briefCmd) console.error(`NEXT: ${a.briefCmd} -> ${a.recordCmd}`); });
    return { status: verifyRes.status || 1, data: out };
  }
  try {
    const mergeRes = await runTier2Merge([branch, '--base', baseBranch, ...shared, ...(parsed.options['skip-drift-verify'] ? ['--skip-drift-verify'] : []), ...(parsed.options['no-archive'] ? ['--no-archive'] : []), '--cwd', wtCwd, '--json'], { cwd: wtCwd, quiet: true, precomputedRisk: verifyData.risk || null });
    const out = { ok: true, stage: 'shipped', branch, base: baseBranch, verify: verifyData, merge: mergeRes.data };
    if (!quiet) emitOut(parsed.options.json, out, () => console.log(`tier2-ship ok: ${branch} -> ${baseBranch} @ ${mergeRes.data.mergedSha?.slice(0, 7) || 'HEAD'} (verify=${verifyData.verdict})`));
    return { status: 0, data: out };
  } catch (err) {
    const msg = err instanceof CliFail ? `[pipeline-run] ${err.message}` : (err.message || 'tier2-merge failed');
    const out = { ok: false, stage: 'tier2-merge', branch, base: baseBranch, verify: verifyData, merge: null, error: msg };
    if (!quiet) emitOut(parsed.options.json, out, () => console.error(`[tier2-ship] tier2-merge failed: ${out.error}`));
    return { status: err instanceof CliFail ? err.code : 1, data: out };
  }
}

export async function runEscalateTier2(argv, { quiet = false } = {}) {
  const parsed = parseOrFail({ into: 'value', branch: 'value', path: 'value', cwd: 'value', hydrate: 'boolean', json: 'boolean' }, argv);
  const { repoContext } = await import('./tier-gate.mjs');
  const cwd = path.resolve(parsed.options.cwd || process.cwd());
  let [primaryRoot, wtPath, slug, branch, isInto] = [null, null, null, null, Boolean(parsed.options.into)];
  if (isInto) {
    if (parsed.options.branch || parsed.options.path) fail('--into cannot be combined with --branch or --path');
    if (parsed.positional.length > 1) fail('Usage: pipeline-run.mjs escalate-tier2 [<slug>] --into <existing-worktree> [--cwd <dir>] [--hydrate] [--json]');
    const cand = path.resolve(cwd, parsed.options.into);
    if (!fs.existsSync(cand)) fail(`target worktree does not exist: ${cand}`);
    const wtCtx = repoContext(cand);
    if (!wtCtx) fail(`not a git repository: ${cand}`);
    if (wtCtx.isPrimary) fail(`--into target must be a linked worktree, got primary checkout (${wtCtx.root})`);
    if (filterDirtyPorcelain(porcelainRaw(wtCtx.root)).realDirtyLines.length > 0) fail(`target linked worktree ${wtCtx.root} must be clean before pulling primary changes`, 3);
    const rawPrimary = primaryWorktree(wtCtx.root);
    if (!rawPrimary) fail(`cannot locate primary checkout for ${wtCtx.root}`);
    [primaryRoot, wtPath, slug, branch] = [fs.realpathSync(rawPrimary), wtCtx.root, parsed.positional[0] || wtCtx.branch || path.basename(wtCtx.root), wtCtx.branch || null];
  } else {
    [slug] = parsed.positional;
    if (!slug || parsed.positional.length > 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) fail('Usage: pipeline-run.mjs escalate-tier2 <slug> [--branch <name>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]');
    const ctx = repoContext(cwd);
    if (!ctx) fail(`not a git repository: ${cwd}`);
    if (!ctx.isPrimary) fail(`already in linked worktree (${ctx.root})`);
    primaryRoot = ctx.root;
    branch = parsed.options.branch || `feat/${slug}`;
    if (resolveCommit(ctx.root, `refs/heads/${branch}`)) fail(`branch already exists: ${branch}`);
    wtPath = path.resolve(parsed.options.path || path.join(path.dirname(ctx.root), `${path.basename(ctx.root)}-wt-${slug}`));
    if (fs.existsSync(wtPath)) fail(`worktree path already exists: ${wtPath}`);
  }
  const baseSha = shaOf(primaryRoot, 'HEAD');
  if (!baseSha) fail(`cannot resolve HEAD in ${primaryRoot}`);
  const stRes = runGit(primaryRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (stRes.status !== 0) fail(`git status failed: ${stRes.stderr}`);
  const [migratedSet, deletedSet, untrackedFiles] = [new Set(), new Set(), []];
  let hasTracked = false;
  const parts = (stRes.stdout || '').split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const [code, fp] = [parts[i].slice(0, 2), parts[i].slice(3)];
    if (code === '??') { migratedSet.add(fp); untrackedFiles.push(fp); continue; }
    hasTracked = true;
    if (code[0] === 'R' || code[0] === 'C') { const from = parts[++i]; if (code[0] === 'R' && from) deletedSet.add(from); }
    let exists = false; try { fs.lstatSync(path.join(primaryRoot, fp)); exists = true; } catch {}
    if (exists) { migratedSet.add(fp); deletedSet.delete(fp); } else { deletedSet.add(fp); migratedSet.delete(fp); }
  }
  const [migratedFiles, deletedFiles] = [[...migratedSet].sort(), [...deletedSet].sort()];
  if (isInto) {
    const wtHead = shaOf(wtPath, 'HEAD');
    if (!wtHead) fail(`cannot resolve HEAD in ${wtPath}`);
    if (wtHead !== baseSha) {
      const wtChanged = new Set(diffNamesZ(wtPath, [`${baseSha}..${wtHead}`]));
      const conflicts = [...migratedFiles, ...deletedFiles].filter((r) => wtChanged.has(r));
      if (conflicts.length) fail(`refusing --into migration: target worktree ${branch || wtPath} already modified overlapping file(s): ${conflicts.join(', ')}`);
    }
  } else {
    const wtAdd = runGit(primaryRoot, ['worktree', 'add', '-q', '-b', branch, wtPath, 'HEAD']);
    if (wtAdd.status !== 0) fail(`git worktree add failed: ${wtAdd.stderr || wtAdd.stdout}`, 1);
    wtPath = fs.realpathSync(wtPath);
  }
  for (const rel of migratedFiles) {
    const [src, dst] = [path.join(primaryRoot, rel), path.join(wtPath, rel)];
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) { const t = fs.readlinkSync(src); try { fs.unlinkSync(dst); } catch {} fs.symlinkSync(t, dst); if (fs.readlinkSync(dst) !== t) fail(`symlink verification failed for ${rel}`, 1); }
    else { fs.copyFileSync(src, dst); fs.chmodSync(dst, st.mode & 0o777); if (fs.lstatSync(dst).size !== st.size) fail(`size verification failed for ${rel}`, 1); }
  }
  for (const rel of deletedFiles) { const dst = path.join(wtPath, rel); fs.rmSync(dst, { force: true }); try { fs.lstatSync(dst); fail(`deletion verification failed for ${rel}`, 1); } catch (e) { if (e instanceof CliFail) throw e; } }
  for (const rel of untrackedFiles) {
    const src = path.join(primaryRoot, rel);
    fs.rmSync(src, { force: true });
    for (let dir = path.dirname(src); dir.startsWith(`${primaryRoot}${path.sep}`); dir = path.dirname(dir)) { try { if (fs.readdirSync(dir).length) break; fs.rmdirSync(dir); } catch { break; } }
  }
  if (hasTracked) { const r = runGit(primaryRoot, ['reset', '--hard', '-q', 'HEAD']); if (r.status !== 0) fail(`git reset --hard HEAD failed in primary ${primaryRoot}: ${r.stderr}`, 1); }
  const chk = runGit(primaryRoot, ['status', '--porcelain=v1']);
  if (chk.status !== 0 || chk.stdout.trim() !== '') fail(`primary checkout ${primaryRoot} is not clean after migration`, 1);
  const hydrated = parsed.options.hydrate ? hydrateWorktree(wtPath) : null;
  const result = { ok: true, ...(isInto ? { mode: 'into' } : {}), slug, branch, worktree: wtPath, primary: primaryRoot, baseSha, migratedFiles, deletedFiles, hydrated };
  if (!quiet) emitOut(parsed.options.json, result, () => console.log(`escalate-tier2${isInto ? ' --into' : ''} ok: ${isInto ? `${branch || wtPath} <- ${primaryRoot}` : `${branch} -> ${result.worktree}`} (base=${baseSha.slice(0, 7)}, migrated=${migratedFiles.length}, deleted=${deletedFiles.length})`));
  return { status: 0, data: result };
}
