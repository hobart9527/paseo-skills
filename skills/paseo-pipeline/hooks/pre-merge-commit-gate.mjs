#!/usr/bin/env node
// Native Git outer gate for merges & pushes into <default> (cross-provider + human terminal).
// Supports:
//   prepare-commit-msg (blocks raw `git merge --no-ff` into <default>)
//   pre-push (blocks `--ff-only` / direct pushes into refs/heads/<default>)
// Runs live risk-scan so skipping risk-scan.mjs never bypasses the outer gate.
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from '../lib/cli.mjs';
import { runGit, gitDirOf, commonGitDir, defaultBranchOf, listWorktreesMaybe, diffNamesZ } from '../lib/git.mjs';
import { readChangeStateField } from '../lib/change-state.mjs';
import { isDocPath, isTestPath } from '../lib/paths.mjs';
import { scanRepo } from '../lib/risk-scan.mjs';
import { isNonBehavioralReviewDescendant, cleanDriftMergeCarry } from '../lib/review-record.mjs';

const ZERO_SHA_RE = /^0+$/;
const SCALE_ONLY_TRIGGERS = new Set(['blast-radius', 'cross-scope', 'risk-light-cluster']);

function readReviewSummary(commonDir, fallbackGitDir, mergeBranch) {
  const dirs = [...new Set([commonDir, fallbackGitDir].filter(Boolean))];
  const seen = new Set();
  const rows = [];
  for (const d of dirs) {
    const ledgerPath = path.join(d, 'paseo-reviews.jsonl');
    if (!fs.existsSync(ledgerPath)) continue;
    try {
      for (const line of fs.readFileSync(ledgerPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.mode !== 'tier2') continue;
        if (mergeBranch && rec.branch && rec.branch !== mergeBranch) continue;
        const key = `${rec.ts || 0}:${rec.verdict}:${rec.sha || ''}:${rec.reviewer || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(rec);
      }
    } catch {}
  }
  rows.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  let activeBlocked = 0;
  const signedShas = new Set();
  for (const rec of rows) {
    const v = String(rec.verdict || '').toUpperCase();
    if (v === 'PASS' || v === 'HUMAN_ACCEPT') {
      // Incremental Phase checkpoint PASS watermarks never satisfy final merge/push signoff or clear final blockers.
      if (rec.incremental === true) continue;
      activeBlocked = 0;
      if (rec.sha) signedShas.add(String(rec.sha).toLowerCase());
    } else if (v === 'BLOCKED') {
      activeBlocked += 1;
    }
  }
  return { activeBlocked, signedShas };
}

function isArchiveOnlyDescendant(cwd, recordedSha, targetSha) {
  if (!recordedSha || !targetSha || recordedSha.toLowerCase() === targetSha.toLowerCase()) return false;
  if (runGit(cwd, ['merge-base', '--is-ancestor', recordedSha, targetSha]).status !== 0) return false;
  const files = diffNamesZ(cwd, [recordedSha, targetSha]);
  if (!files.length) return false;
  return files.every((f) => {
    const norm = f.replace(/\\/g, '/');
    return norm.startsWith('openspec/') && !norm.endsWith('.ts') && !norm.endsWith('.js') && !norm.endsWith('.mjs');
  });
}

function matchesShaOrArchive(cwd, recordedSha, candidateShas) {
  if (!recordedSha) return false;
  const rec = String(recordedSha).toLowerCase();
  for (const cand of candidateShas) {
    const c = String(cand || '').toLowerCase();
    if (!c) continue;
    if (rec === c) return true;
    if (isArchiveOnlyDescendant(cwd, rec, c)) return true;
  }
  return false;
}

function inferBranchName(cwd, defBranch, sha, explicitMsg = '') {
  if (explicitMsg) {
    const m = explicitMsg.match(/^Merge branch '([^']+)'/);
    if (m) return m[1].trim();
  }
  const refs = runGit(cwd, ['for-each-ref', '--points-at', sha, '--format=%(refname:short)', 'refs/heads/']).stdout.trim().split(/\r?\n/).filter(Boolean);
  return refs.find((r) => r !== defBranch) || '';
}

function evaluateRangeGate({ cwd, defBranch, baseSha, targetSha, candidateShas, mergeBranch, contextLabel }) {
  const gDir = gitDirOf(cwd);
  if (!gDir) return 0;
  const wt = mergeBranch ? listWorktreesMaybe(cwd).find((w) => !w.prunable && w.branch === mergeBranch) : null;
  const branchGitDir = (wt?.path ? gitDirOf(wt.path) : null) || gDir;
  const binding = readChangeStateField(branchGitDir, 'binding');
  const riskState = readChangeStateField(branchGitDir, 'risk');
  const receipt = readChangeStateField(branchGitDir, 'verify');

  const changedFiles = diffNamesZ(cwd, [`${baseSha}...${targetSha}`]);
  const srcCount = changedFiles.filter((f) => f && !f.startsWith('openspec/') && !isDocPath(f) && !isTestPath(f)).length;

  let liveRisk = { reviewRequired: Boolean(riskState?.reviewRequired), classes: Array.isArray(riskState?.classes) ? riskState.classes : [], testMutations: [] };
  try {
    const scanned = scanRepo({ cwd, base: baseSha, head: targetSha, trackedOnly: true, binding });
    liveRisk = {
      reviewRequired: Boolean(scanned.reviewRequired),
      classes: scanned.reviewTriggers?.length ? scanned.reviewTriggers : (scanned.classes || []),
      testMutations: scanned.testMutations || [],
    };
  } catch {}

  const cDir = commonGitDir(cwd) || gDir;
  const { activeBlocked, signedShas } = readReviewSummary(cDir, branchGitDir, mergeBranch || null);
  const signedAtTip = [...signedShas].some((s) =>
    matchesShaOrArchive(cwd, s, candidateShas)
    || candidateShas.some((cand) => isNonBehavioralReviewDescendant(cwd, s, cand) || cleanDriftMergeCarry(cwd, s, cand, { baseRef: defBranch }))
  );

  const isPush = contextLabel === 'Push';
  const hardRiskClasses = liveRisk.classes.filter((c) => !SCALE_ONLY_TRIGGERS.has(c));
  const hasHardRisk = hardRiskClasses.length > 0 || liveRisk.testMutations.length > 0;
  const reviewNeeded = isPush ? (hasHardRisk || activeBlocked > 0) : (liveRisk.reviewRequired || activeBlocked > 0);
  const scaleOnly = !hasHardRisk && activeBlocked === 0 && binding?.mode !== 'openspec' && (liveRisk.reviewRequired || srcCount > 5);

  const receiptUsable = Boolean(receipt && receipt.allVerifyPassed === true && receipt.closureOk !== false && (binding?.mode !== 'openspec' || receipt.closureRequested === true));
  const verifyOk = Boolean(receiptUsable && matchesShaOrArchive(cwd, receipt.tip, candidateShas));
  // For pre-push after a verified tier2-ship archive commit, also accept matching receipt inside primary/branch gitDir
  const altReceipt = branchGitDir !== gDir ? readChangeStateField(gDir, 'verify') : null;
  const altBinding = binding?.mode === 'openspec' ? true : false;
  const altUsable = Boolean(altReceipt && altReceipt.allVerifyPassed === true && altReceipt.closureOk !== false && (!altBinding || altReceipt.closureRequested === true));
  const verifyOkFinal = verifyOk || Boolean(altUsable && matchesShaOrArchive(cwd, altReceipt.tip, candidateShas));

  const tipShort = targetSha.slice(0, 7);
  const riskNote = liveRisk.classes.length
    ? ` (risk: ${liveRisk.classes.join(',')}${liveRisk.testMutations.length && !liveRisk.classes.includes('oracle') ? '+oracle' : ''}, src=${srcCount})`
    : (srcCount > 5 ? ` (src=${srcCount})` : '');

  if (isPush) {
    // Deadlock 1: once independent review (or HUMAN_ACCEPT) is signed off with no active BLOCKED,
    // pre-push does not demand a separate tier2-verify JSON receipt file — EXCEPT when a matching receipt
    // at this tip explicitly records skipped/failed closure (closureOk:false or closureRequested !== true on OpenSpec).
    const receiptAtTip = Boolean(receipt && matchesShaOrArchive(cwd, receipt.tip, candidateShas));
    if (receiptAtTip && (receipt.closureOk === false || (binding?.mode === 'openspec' && receipt.closureRequested !== true))) {
      console.error(`[paseo-gate] ${contextLabel} of ${mergeBranch || tipShort} into ${defBranch}${riskNote} blocked: matching tier2-verify receipt at ${tipShort} lacks closure verification (requires closureRequested=true and closureOk=true). Run \`pipeline-run.mjs tier2-verify ${defBranch} --auto-verify --closure\` in the feature worktree.`);
      return 1;
    }
    if (signedAtTip && activeBlocked === 0) return 0;
    // Deadlock 2: pure scale/scope triggers (blast-radius, cross-scope, >5 files) without hard risk
    // warn instead of hard-blocking direct pushes to <default>.
    if (scaleOnly) {
      console.error(`[paseo-gate] WARN ${contextLabel} of ${mergeBranch || tipShort} into ${defBranch}${riskNote}: scale-only change with no hard risk surface; allowing push.`);
      return 0;
    }
    if (!reviewNeeded && binding?.mode !== 'openspec') return 0;
    if (verifyOkFinal && !reviewNeeded) return 0;
  } else {
    const needsGate = binding?.mode === 'openspec' || reviewNeeded || srcCount > 5;
    if (!needsGate) return 0;
    if (verifyOkFinal && (!reviewNeeded || signedAtTip)) {
      if (binding?.mode === 'openspec' && binding.change) {
        const changePath = `openspec/changes/${binding.change}`;
        const lsTree = runGit(cwd, ['ls-tree', '--name-only', targetSha, '--', changePath]);
        if (lsTree.status === 0 && lsTree.stdout.trim()) {
          console.error(`[paseo-gate] ${contextLabel} of ${mergeBranch || targetSha.slice(0, 7)} into ${defBranch} blocked: bound OpenSpec change "${binding.change}" is still unarchived at ${targetSha.slice(0, 7)} (${changePath}).`);
          console.error(`Ship:   pipeline-run.mjs tier2-ship ${defBranch}${mergeBranch ? ` --branch ${mergeBranch}` : ''} --auto-verify --closure --cleanup`);
          console.error('Emergency override: --no-verify (or PIPELINE_ALLOW_RAW_MAIN_MERGE=1).');
          return 1;
        }
      }
      return 0;
    }
  }

  const missing = [
    ...(!verifyOkFinal && !(isPush && reviewNeeded && signedAtTip) ? [`tier2-verify PASS receipt at ${tipShort}`] : []),
    ...(reviewNeeded && !signedAtTip ? [`valid anchasi PASS / HUMAN_ACCEPT signoff at ${tipShort}`] : []),
  ].join(' and ');

  console.error(`[paseo-gate] ${contextLabel} of ${mergeBranch || tipShort} into ${defBranch}${riskNote} blocked: missing ${missing}.`);
  if (reviewNeeded && !signedAtTip) {
    console.error(`Review: use plugin \`slice_review\` (or \`pipeline-run.mjs brief tier2-review\`).`);
  }
  console.error(`Ship:   pipeline-run.mjs tier2-ship ${defBranch}${mergeBranch ? ` --branch ${mergeBranch}` : ''} --auto-verify --closure --cleanup`);
  console.error('Emergency override: --no-verify (or PIPELINE_ALLOW_RAW_MAIN_MERGE=1).');
  return 1;
}

function handlePrepareCommitMsg(cwd, defBranch, positional) {
  const [msgFile = '', commitSource = ''] = positional;
  if (commitSource && commitSource !== 'merge') return 0;
  const curBranch = runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
  if (curBranch !== defBranch) return 0;
  const gDir = gitDirOf(cwd);
  if (!gDir) return 0;
  let mergeHead = '';
  try { mergeHead = fs.readFileSync(path.join(gDir, 'MERGE_HEAD'), 'utf8').trim().split(/\r?\n/)[0]?.trim() || ''; } catch { return 0; }
  if (!mergeHead) return 0;
  let msg = '';
  try {
    const msgPath = msgFile ? path.resolve(cwd, msgFile) : path.join(gDir, 'MERGE_MSG');
    msg = fs.readFileSync(msgPath, 'utf8');
  } catch {}
  const mergeBranch = inferBranchName(cwd, defBranch, mergeHead, msg);
  const headSha = runGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim();
  if (!headSha) return 0;
  return evaluateRangeGate({
    cwd,
    defBranch,
    baseSha: headSha,
    targetSha: mergeHead,
    candidateShas: [mergeHead],
    mergeBranch,
    contextLabel: 'Merge',
  });
}

export function buildCandidateShasForCommit(cwd, defBranch, commitSha) {
  const parents = runGit(cwd, ['rev-list', '--parents', '-n', '1', commitSha]).stdout.trim().split(/\s+/).slice(1);
  let candidateShas = [commitSha];
  let mergeBranch = inferBranchName(cwd, defBranch, commitSha);
  if (parents.length === 2) {
    candidateShas = [commitSha, parents[1]];
    const msg = runGit(cwd, ['log', '-1', '--format=%s', commitSha]).stdout.trim();
    mergeBranch = inferBranchName(cwd, defBranch, parents[1], msg) || mergeBranch;
  } else if (parents.length === 1 && isArchiveOnlyDescendant(cwd, parents[0], commitSha)) {
    const prevParents = runGit(cwd, ['rev-list', '--parents', '-n', '1', parents[0]]).stdout.trim().split(/\s+/).slice(1);
    if (prevParents.length === 2) {
      candidateShas = [commitSha, parents[0], prevParents[1]];
      const msg = runGit(cwd, ['log', '-1', '--format=%s', parents[0]]).stdout.trim();
      mergeBranch = inferBranchName(cwd, defBranch, prevParents[1], msg) || mergeBranch;
    } else {
      candidateShas = [commitSha, parents[0]];
    }
  }
  return { parents, candidateShas, mergeBranch };
}

export function partitionPushSegments(cwd, defBranch, remoteSha, localSha, signedShas = new Set()) {
  const raw = runGit(cwd, ['rev-list', '--first-parent', '--reverse', `${remoteSha}..${localSha}`]).stdout.trim();
  const commits = raw ? raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  if (commits.length <= 1) {
    const info = buildCandidateShasForCommit(cwd, defBranch, localSha);
    return [{ baseSha: remoteSha, targetSha: localSha, candidateShas: info.candidateShas, mergeBranch: info.mergeBranch }];
  }
  const metas = commits.map((sha, i) => {
    const prev = i === 0 ? remoteSha : commits[i - 1];
    const info = buildCandidateShasForCommit(cwd, defBranch, sha);
    const isMerge = info.parents.length >= 2;
    const isArchive = info.parents.length === 1 && isArchiveOnlyDescendant(cwd, prev, sha);
    const isSigned = [...signedShas].some((s) =>
      matchesShaOrArchive(cwd, s, info.candidateShas)
      || info.candidateShas.some((cand) => isNonBehavioralReviewDescendant(cwd, s, cand) || cleanDriftMergeCarry(cwd, s, cand, { baseRef: defBranch }))
    );
    return { sha, prev, ...info, isMerge, isArchive, isSigned };
  });
  const closesOnArchive = (idx) => {
    const m = metas[idx];
    if (!m?.isArchive) return false;
    const p = idx > 0 ? metas[idx - 1] : null;
    return Boolean(p && (p.isSigned || p.isMerge));
  };
  const segments = [];
  let segBase = remoteSha;
  for (let i = 0; i < metas.length; i += 1) {
    const cur = metas[i];
    const isLast = i === metas.length - 1;
    const next = !isLast ? metas[i + 1] : null;
    const isClosingArchive = closesOnArchive(i);
    const nextIsClosingArchive = !isLast && closesOnArchive(i + 1);
    const nextIsMerge = Boolean(next?.isMerge);
    if (isLast || isClosingArchive || ((cur.isSigned || cur.isMerge) && !nextIsClosingArchive) || nextIsMerge) {
      segments.push({ baseSha: segBase, targetSha: cur.sha, candidateShas: cur.candidateShas, mergeBranch: cur.mergeBranch });
      segBase = cur.sha;
    }
  }
  return segments;
}

function handlePrePush(cwd, defBranch) {
  let stdinText = '';
  try { stdinText = fs.readFileSync(0, 'utf8'); } catch { return 0; }
  const targetRef = `refs/heads/${defBranch}`;
  const gDir = gitDirOf(cwd);
  const allSignedShas = gDir ? readReviewSummary(commonGitDir(cwd) || gDir, gDir, null).signedShas : new Set();
  for (const line of stdinText.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [, localSha, remoteRef, remoteSha] = parts;
    if (remoteRef !== targetRef) continue;
    if (!localSha || ZERO_SHA_RE.test(localSha)) continue;
    if (!remoteSha || ZERO_SHA_RE.test(remoteSha)) continue;
    if (localSha === remoteSha) continue;

    // Partition multi-Change pushes into contiguous zero-gap segments and evaluate every segment independently.
    const segments = partitionPushSegments(cwd, defBranch, remoteSha, localSha, allSignedShas);
    for (const seg of segments) {
      const rc = evaluateRangeGate({
        cwd,
        defBranch,
        baseSha: seg.baseSha,
        targetSha: seg.targetSha,
        candidateShas: seg.candidateShas,
        mergeBranch: seg.mergeBranch,
        contextLabel: 'Push',
      });
      if (rc !== 0) return rc;
    }
  }
  return 0;
}

function main() {
  if (String(process.env.PIPELINE_ALLOW_RAW_MAIN_MERGE ?? '').trim() === '1') return 0;
  const rawArgs = process.argv.slice(2);
  let hook = 'prepare-commit-msg';
  const positional = [];
  for (const a of rawArgs) {
    if (a.startsWith('--hook=')) hook = a.slice('--hook='.length).trim();
    else positional.push(a);
  }
  const cwd = process.cwd();
  const defBranch = defaultBranchOf(cwd) || 'main';
  if (hook === 'pre-push') return handlePrePush(cwd, defBranch);
  return handlePrepareCommitMsg(cwd, defBranch, positional);
}

if (isMain(import.meta.url)) process.exit(main());
