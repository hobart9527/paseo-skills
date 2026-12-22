#!/usr/bin/env node
// Native Git prepare-commit-msg outer gate for merges (cross-provider + human terminal).
// Enforces tier2-verify PASS receipt and anchasi PASS/HUMAN_ACCEPT signoff for risky/Tier 2-Spec merges into <default>.
import fs from 'node:fs';
import path from 'node:path';
import { runGit, gitDirOf, commonGitDir, defaultBranchOf, listWorktreesMaybe, diffNamesZ } from '../lib/git.mjs';
import { readJsonObject } from '../lib/hook-core.mjs';
import { isDocPath, isTestPath } from '../lib/paths.mjs';

function main() {
  const [msgFile = '', commitSource = ''] = process.argv.slice(2);
  if (commitSource && commitSource !== 'merge') return 0;
  if (String(process.env.PIPELINE_ALLOW_RAW_MAIN_MERGE ?? '').trim() === '1') return 0;
  const cwd = process.cwd();
  const defBranch = defaultBranchOf(cwd) || 'main';
  const curBranch = runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
  if (curBranch !== defBranch) return 0;

  const gDir = gitDirOf(cwd);
  if (!gDir) return 0;
  let mergeHead = '';
  try { mergeHead = fs.readFileSync(path.join(gDir, 'MERGE_HEAD'), 'utf8').trim().split(/\r?\n/)[0]?.trim() || ''; } catch { return 0; }
  if (!mergeHead) return 0;

  let mergeBranch = '';
  try {
    const msgPath = msgFile ? path.resolve(cwd, msgFile) : path.join(gDir, 'MERGE_MSG');
    const msg = fs.readFileSync(msgPath, 'utf8');
    const m = msg.match(/^Merge branch '([^']+)'/);
    if (m) mergeBranch = m[1].trim();
  } catch {}
  if (!mergeBranch) {
    const refs = runGit(cwd, ['for-each-ref', '--points-at', mergeHead, '--format=%(refname:short)', 'refs/heads/']).stdout.trim().split(/\r?\n/).filter(Boolean);
    mergeBranch = refs.find((r) => r !== defBranch) || '';
  }

  const wt = mergeBranch ? listWorktreesMaybe(cwd).find((w) => !w.prunable && w.branch === mergeBranch) : null;
  const branchGitDir = (wt?.path ? gitDirOf(wt.path) : null) || gDir;
  const binding = readJsonObject(path.join(branchGitDir, 'paseo-change-binding.json'));
  const riskState = readJsonObject(path.join(branchGitDir, 'paseo-risk-state.json'));
  const receipt = readJsonObject(path.join(branchGitDir, 'paseo-tier2-verify.json'));

  const changedFiles = diffNamesZ(cwd, [`HEAD...${mergeHead}`]);
  const srcCount = changedFiles.filter((f) => f && !f.startsWith('openspec/') && !isDocPath(f) && !isTestPath(f)).length;

  let activeBlocked = 0;
  let signedAtTip = false;
  const cDir = commonGitDir(cwd) || gDir;
  const ledgerPath = path.join(cDir, 'paseo-reviews.jsonl');
  if (fs.existsSync(ledgerPath)) {
    try {
      for (const line of fs.readFileSync(ledgerPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.mode !== 'tier2') continue;
        if (mergeBranch && rec.branch && rec.branch !== mergeBranch) continue;
        const v = String(rec.verdict || '').toUpperCase();
        if (v === 'PASS' || v === 'HUMAN_ACCEPT') {
          activeBlocked = 0;
          if (rec.sha && String(rec.sha).toLowerCase() === mergeHead.toLowerCase()) signedAtTip = true;
        } else if (v === 'BLOCKED') {
          activeBlocked += 1;
        }
      }
    } catch {}
  }

  const needsGate = binding?.mode === 'openspec' || riskState?.reviewRequired === true || activeBlocked > 0 || srcCount > 5;
  if (!needsGate) return 0;

  const verifyOk = Boolean(receipt && receipt.allVerifyPassed === true && receipt.tip === mergeHead);
  const reviewNeeded = riskState?.reviewRequired === true || activeBlocked > 0;
  if (verifyOk && (!reviewNeeded || signedAtTip)) return 0;

  const missing = [
    ...(!verifyOk ? [`tier2-verify PASS receipt at ${mergeHead.slice(0, 7)}`] : []),
    ...(reviewNeeded && !signedAtTip ? [`valid anchasi PASS / HUMAN_ACCEPT signoff at ${mergeHead.slice(0, 7)}`] : []),
  ].join(' and ');
  console.error(`[paseo-gate] Merge of ${mergeBranch || mergeHead.slice(0, 7)} into ${defBranch} blocked: missing ${missing}.`);
  console.error(`Run: pipeline-run.mjs tier2-ship ${defBranch}${mergeBranch ? ` --branch ${mergeBranch}` : ''} --auto-verify --closure`);
  console.error('Emergency override: git merge --no-verify (or PIPELINE_ALLOW_RAW_MAIN_MERGE=1).');
  return 1;
}

process.exit(main());
