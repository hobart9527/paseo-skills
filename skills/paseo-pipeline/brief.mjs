#!/usr/bin/env node
// JIT context compiler & brief renderer for Tier 2 micro-slices, independent review, and compiled repair.
// Never selects or emits concrete model IDs: callers resolve profiles via `list_profiles`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitMaybe, gitDirOf, primaryWorktree } from './lib/git.mjs';
import { argValue, positionalArgs, isMain } from './lib/cli.mjs';
import { findOpenSpecChange, parseTier2Tasks, readOpenSpecContract, readProjectConstitution, readProposalAmendments, readChangeBinding } from './lib/openspec.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const ROLES = ['tier2', 'tier2-review', 'repair'];
const USAGE = `Usage: brief.mjs <${ROLES.join('|')}> --repo <path> [--change <name>] [--base <sha>] [--since <sha>] [--prev-sha <sha>] [--incremental] [--goal <text>] [--inherit-facts <file>] [--findings <file>] [--json]`;
const MODEL_ID_RE = /(?<![/.\w-])(?:claude|gpt|codex|anthropic|openai|gemini|opus|sonnet|haiku)[-/](?![\w.-]*\.(?:md|mjs|cjs|js|ts|tsx|jsx|json|ya?ml|sh|txt)\b)[\w.-]+/i;

function loadTemplate(role) {
  if (role === 'repair') {
    return '# Repair Worker Brief\n\n- Workspace: `<workspace>`\n- Branch: `<branch>` (base: `<base>`)\n- Verify: `<command>`\n';
  }
  const docFile = path.join(REPO_ROOT, 'docs', role === 'tier2' ? 'tier2-handoff-brief.md' : 'tier2-reviewer-brief.md');
  return fs.existsSync(docFile) ? fs.readFileSync(docFile, 'utf8') : null;
}

export async function runBrief(args = process.argv.slice(2), { cwd = process.cwd(), quiet = false, sourceBinding = undefined } = {}) {
  const fail = (msg, code = 2) => { if (!quiet) console.error(msg); return { status: code, data: null, stderr: msg }; };
  const json = args.includes('--json');
  const role = positionalArgs(args, ['change', 'repo', 'base', 'since', 'prev-sha', 'sha', 'goal', 'inherit-facts', 'findings'])[0];
  const [change, repoArg, baseArg, sinceArg, prevShaArg, goalArg, inheritFactsArg, findingsArg] = ['change', 'repo', 'base', 'since', 'prev-sha', 'goal', 'inherit-facts', 'findings'].map((k) => argValue(args, k));
  const incremental = args.includes('--incremental');
  if (!role || !repoArg) return fail(USAGE);
  if (!ROLES.includes(role)) return fail(`[brief] unknown role "${role}"; expected one of ${ROLES.join(', ')}`);

  const repo = path.resolve(cwd, repoArg);
  if (role === 'tier2-review' && args.includes('--snapshot')) {
    const { prepareReviewSnapshot, releaseReviewSnapshot } = await import('./lib/review-record.mjs');
    const { resolveCommit } = await import('./lib/git.mjs');
    const tip = resolveCommit(repo, argValue(args, 'sha') || 'HEAD');
    const base = baseArg && resolveCommit(repo, baseArg);
    const since = sinceArg ? resolveCommit(repo, sinceArg) : null;
    const prevSha = prevShaArg ? resolveCommit(repo, prevShaArg) : null;
    if (!tip || !base) return fail('Snapshot requires resolvable --base and tip');
    if (sinceArg && !since) return fail(`Snapshot requires resolvable --since ref (got "${sinceArg}")`);
    let reviewWorktree;
    try {
      const srcGitDir = gitMaybe(repo, ['rev-parse', '--is-inside-work-tree']) === 'true' ? gitDirOf(repo) : null;
      const srcBinding = srcGitDir ? readChangeBinding(srcGitDir) : null;
      reviewWorktree = prepareReviewSnapshot(repo, tip, { extraRound: args.includes('--extra-round') });
      const effectiveSince = since && since !== base && since !== tip ? since : null;
      const result = await runBrief(['tier2-review', '--repo', reviewWorktree, '--base', base,
        ...(effectiveSince ? ['--since', effectiveSince] : []),
        ...(prevSha && prevSha !== tip ? ['--prev-sha', prevSha] : []),
        ...(findingsArg ? ['--findings', findingsArg] : []),
        ...(incremental ? ['--incremental'] : []),
        ...(change ? ['--change', change] : [])], { quiet: true, sourceBinding: srcBinding });
      if (result.status !== 0) throw new Error(result.stderr);
      const patchedPrompt = result.data.prompt.replace(new RegExp(base, 'g'), (m, offset, str) => {
        const before = str.slice(Math.max(0, offset - 20), offset);
        return /sha|head|tip/i.test(before) ? tip : m;
      });
      const scopeLine = prevSha && prevSha !== tip
        ? `DELTA RECHECK ONLY (${prevSha.slice(0, 7)}..${tip.slice(0, 7)}): verify ONLY prior P0/P1 findings and regressions introduced by this fix diff. Do NOT re-audit unrelated unchanged code.`
        : incremental
          ? effectiveSince
            ? `Phase incremental review (watermark ${effectiveSince.slice(0, 7)}): focus on ${effectiveSince}...${tip} (branch base ${base.slice(0, 7)}). Do not flag unfinished later Phases.`
            : `Phase incremental review: focus on ${base}...${tip}. Do not flag unfinished later Phases.`
          : effectiveSince
            ? `Final integration review (prior PASS watermark ${effectiveSince.slice(0, 7)}): audit new delta ${effectiveSince}...${tip} in full plus cross-phase integration against ${base}...${tip}; avoid re-auditing unchanged code already PASSed at ${effectiveSince.slice(0, 7)}.`
            : `Review only ${base}...${tip}.`;
      const prompt = `Read-only detached snapshot: ${reviewWorktree}\n${scopeLine} Confirm HEAD and report full SHA. Do not switch refs or edit files.\n\n${patchedPrompt}`;
      const data = { ...result.data, prompt, reviewWorktree, tip, base, ...(effectiveSince ? { since: effectiveSince } : {}), ...(prevSha && prevSha !== tip ? { prevSha } : {}), ...(incremental ? { incremental: true } : {}) };
      if (!quiet) console.log(json ? JSON.stringify(data, null, 2) : prompt);
      return { status: 0, data, stderr: '' };
    } catch (err) {
      if (reviewWorktree) releaseReviewSnapshot(reviewWorktree);
      return fail(err.message, 1);
    }
  }
  let template = loadTemplate(role);
  if (!template) return fail(`[brief] template not found for role "${role}"`);
  template = template.replace(/\n*<!-- CALLER-ONLY:START -->[\s\S]*?<!-- CALLER-ONLY:END -->\n*/g, '\n\n');

  const git = (gitArgs, dir = repo) => gitMaybe(dir, gitArgs);
  const isGit = git(['rev-parse', '--is-inside-work-tree']) === 'true';
  const primaryRoot = isGit ? primaryWorktree(repo) : null;
  const effectiveChange = change || path.basename(repo);
  const changeDir = path.join(repo, 'openspec', 'changes', effectiveChange);
  const currentBranch = isGit ? git(['branch', '--show-current']) : null;
  const base = isGit ? (baseArg ? git(['rev-parse', '--verify', '--quiet', `${baseArg}^{commit}`]) : git(['rev-parse', '--verify', '--quiet', 'HEAD'])) : null;

  const headSha = isGit ? git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) : null;
  const gDir = isGit ? gitDirOf(repo) : null;
  const binding = sourceBinding !== undefined ? sourceBinding : (gDir ? readChangeBinding(gDir) : null);
  const values = {
    change: effectiveChange, id: effectiveChange, base: base || '', sha: headSha || base || '',
    'change-dir': path.relative(repo, changeDir), workspace: repo, 'absolute path': repo,
    branch: currentBranch || 'HEAD', 'full commit SHA': headSha || base || '',
    command: 'narrow reproducing test + repo Verify',
  };

  if (role === 'tier2-review' && isGit && base) {
    const commitSubjects = (git(['log', '--format=%s', `${base}...HEAD`]) || '')
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 5);
    const statFiles = (git(['diff', '--name-only', `${base}...HEAD`]) || '')
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 12);
    const bindingReason = binding?.mode === 'none' && binding.reason ? String(binding.reason).trim() : '';
    const reqs = [];
    if (bindingReason) reqs.push(`R1: ${bindingReason}`);
    for (const s of commitSubjects) {
      if (reqs.length >= 5) break;
      if (!reqs.some((r) => r.includes(s))) reqs.push(`R${reqs.length + 1}: ${s}`);
    }
    const targetDesc = `${base.slice(0, 7)}...${(headSha || base).slice(0, 7)} (${statFiles.length} changed file(s))`;
    const entryDesc = statFiles.length ? statFiles.slice(0, 8).join(', ') : '(see diff stat below)';
    const evidenceDesc = binding?.mode === 'none'
      ? `Tier 2-Lite (mode=none${bindingReason ? `: ${bindingReason}` : ''}); see diff stat & deterministic risk-scan below.`
      : 'See spec contract, diff stat & deterministic risk-scan below.';
    values["R1..R5, user's own words; at most 5"] = reqs.length ? reqs.join('; ') : `Verify committed changes on ${currentBranch || 'HEAD'} against ${base.slice(0, 7)}`;
    values['base + tip SHA, or plain diff + untracked list'] = targetDesc;
    values['evidence per R; risk-scan output; test command/output; known gaps'] = evidenceDesc;
    values['files / functions'] = entryDesc;
    values['Risk: class + path:line, or risk-scan hits / test-oracle mutation'] = 'See deterministic risk-scan summary below';
    values['actual target contributors + reviewer profile ids / declared families'] = 'External heterogeneous anchasi reviewer (no self-review)';
    values['owner tests | independent Red packet'] = binding?.strictTdd ? 'independent Red packet (strict-tdd)' : 'owner tests';
  }

  let prompt = template.replace(/<([^<>\n]+)>/g, (m, k) => (values[k] ? values[k] : m));
  const appendSection = (lines) => {
    const body = Array.isArray(lines) ? lines.join('\n') : String(lines || '');
    if (body.trim()) prompt = `${prompt.trimEnd()}\n\n${body.replace(/^\n+|\n+$/g, '')}\n`;
  };

  if (role === 'tier2') {
    if (inheritFactsArg) {
      const absInherit = path.resolve(cwd, inheritFactsArg);
      if (!fs.existsSync(absInherit)) return fail(`[brief] --inherit-facts file not found: ${absInherit}`);
      let inherited = fs.readFileSync(absInherit, 'utf8').trim();
      if (inherited) {
        if (Buffer.byteLength(inherited, 'utf8') > 10 * 1024) inherited = `${inherited.slice(0, 10 * 1024)}\n... [truncated at 10KB]`;
        appendSection(['## Inherited Audit Facts (do NOT re-scan already-verified files)', inherited]);
      }
    }
    const factPaths = [path.join(changeDir, 'baseline-facts.md'), primaryRoot && path.resolve(primaryRoot) !== path.resolve(repo) ? path.join(primaryRoot, 'openspec', 'changes', effectiveChange, 'baseline-facts.md') : null].filter(Boolean);
    const factsFile = factPaths.find((p) => fs.existsSync(p));
    if (factsFile) {
      let facts = fs.readFileSync(factsFile, 'utf8').trimEnd();
      if (Buffer.byteLength(facts, 'utf8') > 15 * 1024) facts = `${facts.slice(0, 14800)}\n... [truncated at 15KB]`;
      appendSection(['## Baseline Facts (JIT inlined)', facts]);
    }
    const { loadRepoMap } = await import('./lib/code-context.mjs');
    const mapText = loadRepoMap(repo, 3200) || (primaryRoot ? loadRepoMap(primaryRoot, 3200) : '');
    if (mapText) appendSection(['## Living Repo Map (.git/paseo-repo-map.md)', mapText]);

    const progress = [path.join(repo, 'handoff-progress.md'), gDir ? path.join(gDir, 'handoff-progress.md') : null].filter(Boolean)
      .map((p) => { try { const st = fs.statSync(p); return st.isFile() && st.size > 0 ? { p, m: st.mtimeMs } : null; } catch { return null; } }).filter(Boolean)
      .sort((a, b) => b.m - a.m).map(({ p }) => { try { const t = fs.readFileSync(p, 'utf8').trim(); return t ? (Buffer.byteLength(t, 'utf8') > 4096 ? `${t.slice(0, 3800).trimEnd()}\n... [truncated at 4KB]` : t) : null; } catch { return null; } }).find(Boolean);
    if (progress) appendSection(['## Prior Progress (handoff-progress.md)', progress]);
  }

  if (role === 'tier2-review' && isGit && base) {
    const prevSha = prevShaArg ? git(['rev-parse', '--verify', '--quiet', `${prevShaArg}^{commit}`]) : null;
    if (prevSha && headSha && prevSha !== headSha) {
      const fixDiffRaw = git(['diff', '--unified=3', `${prevSha}..${headSha}`]) || '';
      const fixStat = git(['diff', '--stat', `${prevSha}..${headSha}`]) || '';
      const findingsText = findingsArg && fs.existsSync(path.resolve(cwd, findingsArg))
        ? fs.readFileSync(path.resolve(cwd, findingsArg), 'utf8').trim()
        : (goalArg || '').trim();
      appendSection([
        `## Recheck Delta Scope (${prevSha.slice(0, 7)}..${headSha.slice(0, 7)})`,
        '- **MANDATORY:** Verify ONLY prior P0/P1 blockers and regressions introduced by this fix diff. Do NOT re-audit unrelated unchanged code.',
        ...(findingsText ? ['', '### Prior P0/P1 Findings', findingsText.slice(0, 4000)] : []),
        ...(fixStat ? ['', '### Fix Diff Stat', fixStat.split(/\r?\n/).slice(0, 30).join('\n')] : []),
        ...(fixDiffRaw ? ['', '### Fix Diff (prevSha..HEAD)', '```diff', fixDiffRaw.slice(0, 12000), '```'] : []),
      ]);
    }
    const since = sinceArg ? git(['rev-parse', '--verify', '--quiet', `${sinceArg}^{commit}`]) : null;
    const effectiveSince = since && since !== base ? since : null;
    if (effectiveSince) {
      const deltaStat = git(['diff', '--stat', `${effectiveSince}...HEAD`]) ?? git(['diff', '--stat', effectiveSince]);
      if (deltaStat) {
        const deltaLines = deltaStat.split(/\r?\n/).slice(0, 30).join('\n');
        appendSection([
          `## Incremental Delta Since Prior PASS Watermark (git diff --stat ${effectiveSince.slice(0, 7)}...HEAD)`,
          incremental
            ? 'Mode: Phase checkpoint incremental review (audit this delta; do not block on unfinished later Phases).'
            : 'Mode: Final integration review (audit this delta in full plus cross-phase seams against base).',
          deltaLines.length > 1500 ? `${deltaLines.slice(0, 1480)}\n... [truncated]` : deltaLines,
        ]);
      }
    }
    const stat = git(['diff', '--stat', `${base}...HEAD`]) ?? git(['diff', '--stat', base]);
    if (stat) {
      const statLines = stat.split(/\r?\n/).slice(0, 30).join('\n');
      appendSection([`## Diff summary (git diff --stat ${base.slice(0, 7)})`, statLines.length > 1500 ? `${statLines.slice(0, 1480)}\n... [truncated]` : statLines]);
    }
    try {
      const { scanRepo } = await import('./lib/risk-scan.mjs');
      const scanBase = incremental && effectiveSince ? effectiveSince : base;
      const scan = scanRepo({ cwd: repo, base: scanBase, workingTree: true });
      if (scan.reviewRequired) {
        appendSection(['## Deterministic risk-scan summary', ...(scan.classes.length ? [`- Classes: ${scan.classes.join(', ')}`] : []),
          ...scan.hits.slice(0, 20).map((h) => `- [${h.class}] ${h.file}: ${h.reason}`),
          ...scan.testMutations.slice(0, 20).map((m) => `- [test-oracle] ${m.file}: ${m.reason}`),
          ...(scan.caveatRemovals || []).slice(0, 20).map((c) => `- [doc-caveat] ${c.file}: ${c.reason}`)]);
      }
    } catch {}
    try {
      const found = findOpenSpecChange({ cwd: repo, base, change });
      if (found?.dir && found.mode !== 'none') {
        const contract = readOpenSpecContract({ dir: found.dir, maxBytes: Infinity });
        const amendments = readProposalAmendments(found.dir, 2400);
        let tasks = [];
        try { tasks = parseTier2Tasks(fs.readFileSync(path.join(found.dir, 'tasks.md'), 'utf8')); } catch {}
        const allScenarios = contract.allScenarios?.length ? contract.allScenarios : contract.scenarios || [];
        const lines = [
          '## Spec Contract & Scenarios',
          `- OpenSpec change: \`${found.name}\` (source: ${found.source || 'auto'})`,
          '- **Stage 1 check:** map every Requirement & declared `SCEN-*` above (`MET|NOT_MET|UNVERIFIABLE`) plus Oracle/Contract fidelity before Stage 2 (4 Safety Baselines).',
        ];
        if (binding?.mode === 'openspec' && binding.change === found.name && binding.adoptedMidflight) {
          lines.push(`- **ADOPTED MID-FLIGHT:** Audit reverse spec conformance closely — code existed before spec binding${binding.adoptedReason ? ` (${binding.adoptedReason})` : ''}.`);
        }
        if (amendments) lines.push('', '### Contract Amendments (audit together with spec)', amendments);
        if (contract.specs?.trim()) lines.push('', '### Purpose, Invariants & Declared Scenarios', contract.specs.trim());
        if (allScenarios.length) lines.push('', `- Declared SCEN IDs: ${allScenarios.join(', ')}`);
        if (tasks.length) lines.push('', '### Tasks Checklist', ...tasks.map((t) => `- [${t.checked ? 'x' : ' '}] ${t.id}: ${t.title}`));
        appendSection(lines);
      }
    } catch {}
  }

  if (role === 'repair') {
    const findingsPath = findingsArg
      ? path.resolve(cwd, findingsArg)
      : [path.join(changeDir, 'review.md'), primaryRoot ? path.join(primaryRoot, 'openspec', 'changes', effectiveChange, 'review.md') : null].find((p) => p && fs.existsSync(p));
    if (findingsArg && !fs.existsSync(findingsPath)) return fail(`[brief] --findings file not found: ${findingsPath}`);
    const findingsRaw = findingsPath ? fs.readFileSync(findingsPath, 'utf8').trim() : (goalArg || '');
    const findingsText = Buffer.byteLength(findingsRaw, 'utf8') > 6000 ? `${findingsRaw.slice(0, 5950)}\n... [truncated]` : findingsRaw;
    const refs = [];
    const seenRef = new Set();
    for (const m of findingsRaw.matchAll(/(?:^|[\s(`'"])([A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs|json|ya?ml)):(\d+)(?:[-,:](\d+))?/g)) {
      const rel = m[1].replace(/^\.\//, '');
      const lineNo = Number.parseInt(m[2], 10);
      if (!Number.isInteger(lineNo) || lineNo < 1) continue;
      const key = `${rel}:${lineNo}`;
      if (seenRef.has(key)) continue;
      const abs = path.resolve(repo, rel);
      if (!abs.startsWith(`${repo}${path.sep}`) || !fs.existsSync(abs)) continue;
      seenRef.add(key);
      refs.push({ rel, abs, lineNo });
      if (refs.length >= 12) break;
    }
    const snippets = [];
    let snipBudget = 6000;
    for (const { rel, abs, lineNo } of refs) {
      let lines;
      try { lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/); } catch { continue; }
      const from = Math.max(1, lineNo - 15);
      const to = Math.min(lines.length, lineNo + 15);
      const body = lines.slice(from - 1, to).map((l, idx) => `${String(from + idx).padStart(4)} | ${l}`).join('\n');
      const chunk = `### ${rel}:${lineNo} (lines ${from}-${to})\n\`\`\`\n${body}\n\`\`\``;
      if (chunk.length > snipBudget) break;
      snippets.push(chunk);
      snipBudget -= chunk.length + 2;
    }
    const citedFiles = [...new Set(refs.map((r) => r.rel))];
    const { summarizeScopeSymbols } = await import('./lib/code-context.mjs');
    const symMap = citedFiles.length ? summarizeScopeSymbols(repo, citedFiles, 2200) : '';
    const diffStat = isGit && base ? (git(['diff', '--stat', `${base}...HEAD`]) ?? git(['diff', '--stat', base])) : '';
    appendSection([
      '## Compiled Repair Packet (fix ONLY cited findings on current branch)',
      '- Stay strictly on this branch — do NOT create a new OpenSpec change or refactor unrelated code.',
      '- Start directly from the cited `file:line` windows below; iterate on the narrowest reproducing test first; target <=40 tool calls.',
      ...(citedFiles.length ? [`- Cited files: ${citedFiles.join(', ')}`] : []),
      ...(findingsText ? ['', '### Review Findings', findingsText] : []),
      ...(snippets.length ? ['', '### Cited Code Windows (±15 lines)', ...snippets] : []),
      ...(symMap ? ['', '### Cited File Symbol Index', symMap] : []),
      ...(diffStat ? ['', `### Branch Diff Stat (${base.slice(0, 7)})`, diffStat.split(/\r?\n/).slice(0, 25).join('\n')] : []),
    ]);
  }

  if (role === 'tier2' || role === 'tier2-review') {
    const constitution = readProjectConstitution(repo, 2000);
    if (constitution) appendSection(['## Project Domain Constitution', constitution]);
  }

  if (MODEL_ID_RE.test(prompt)) return fail('[brief] refusing to emit a concrete model id; resolve profiles with list_profiles', 1);
  const result = { prompt, missing: [] };
  if (!quiet) {
    if (json) console.log(JSON.stringify(result, null, 2));
    else process.stdout.write(prompt.endsWith('\n') ? prompt : `${prompt}\n`);
  }
  return { status: 0, data: result, stderr: '' };
}

if (isMain(import.meta.url)) runBrief().then((r) => process.exit(r.status));
