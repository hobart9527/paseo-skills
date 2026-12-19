#!/usr/bin/env node
// Production JIT context compiler & brief renderer for Tier 2 and Tier 3 roles.
// Never selects or emits concrete model IDs: callers resolve profiles via `list_profiles`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTasks, isTestPath } from './lib/tasks.mjs';
import { gitMaybe, gitDirOf, worktreeForBranch, primaryWorktree } from './lib/git.mjs';
import { argValue, positionalArgs, isMain } from './lib/cli.mjs';
import { UNCOUNTED as isUncountedFile, walkFiles } from './lib/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const ROLES = ['recon', 'author', 'revise', 'r0', 'final', 'tester', 'worker', 'reviewer', 'tier2', 'tier2-review', 'repair'];
const TPL_FILE = { recon: 'templates/recon.md', author: 'templates/author.md', revise: 'templates/author.md', r0: 'templates/reviewer.md', final: 'templates/reviewer.md', reviewer: 'templates/reviewer.md', tester: 'templates/tester.md', worker: 'templates/worker.md', repair: 'templates/worker.md' };
const JIT_BUDGET = 14000;
const USAGE = `Usage: brief.mjs <${ROLES.join('|')}> --change <name> --repo <path> [--task <id>] [--base <sha>] [--goal <text>] [--inherit-facts <file>] [--findings <file>] [--json]`;
const MODEL_ID_RE = /(?<![/.\w-])(?:claude|gpt|codex|anthropic|openai|gemini|opus|sonnet|haiku)[-/](?![\w.-]*\.(?:md|mjs|cjs|js|ts|tsx|jsx|json|ya?ml|sh|txt)\b)[\w.-]+/i;
const RUNTIME_RE = /^(?:your-|agent-id$|reviewer-id$|reviewed-HEAD-sha(?:-7-chars)?$|reviewed-commit-sha$|tip$|new[-_]tip$|old[-_]tip$|child-full-uuid$|this file$|capability$|seconds$)/;

function appendBounded(sections, budget = JIT_BUDGET) {
  let out = '';
  for (const block of sections) {
    if (!block) continue;
    if (out.length + block.length + 1 <= budget) { out += `${block}\n`; continue; }
    const rem = budget - out.length - 20;
    if (rem > 60) out += `${block.slice(0, rem)}\n... [truncated]\n`;
    break;
  }
  return out;
}

export async function runBrief(args = process.argv.slice(2), { cwd = process.cwd(), quiet = false } = {}) {
  const fail = (msg, code = 2) => { if (!quiet) console.error(msg); return { status: code, data: null, stderr: msg }; };
  const json = args.includes('--json');
  const role = positionalArgs(args, ['change', 'repo', 'task', 'base', 'goal', 'inherit-facts', 'findings'])[0];
  const [change, repoArg, taskId, baseArg, goalArg, inheritFactsArg, findingsArg] = ['change', 'repo', 'task', 'base', 'goal', 'inherit-facts', 'findings'].map((k) => argValue(args, k));
  if (!role || !repoArg || (!change && !['recon', 'tier2', 'tier2-review', 'repair'].includes(role))) return fail(USAGE);
  if (!ROLES.includes(role)) return fail(`[brief] unknown role "${role}"; expected one of ${ROLES.join(', ')}`);

  const repo = path.resolve(cwd, repoArg);
  const templatePath = TPL_FILE[role] ? path.join(HERE, TPL_FILE[role]) : path.join(REPO_ROOT, 'docs', role === 'tier2' ? 'tier2-handoff-brief.md' : 'tier2-reviewer-brief.md');
  let template;
  try { template = fs.readFileSync(templatePath, 'utf8'); } catch { return fail(`[brief] template not found: ${templatePath}`); }
  template = template.replace(/\n*<!-- CALLER-ONLY:START -->[\s\S]*?<!-- CALLER-ONLY:END -->\n*/g, '\n\n');
  if (role === 'r0' || role === 'final') {
    const head = template.slice(0, template.indexOf('## R0')).trimEnd();
    const body = (role === 'r0' ? template.slice(template.indexOf('## R0'), template.indexOf('## FINAL')) : template.slice(template.indexOf('## FINAL'))).trim();
    template = `${head}\n\n${body}\n`.replace('Mode: `R0 | FINAL`.', `Mode: \`${role.toUpperCase()}\`.`);
  } else if (role === 'author' || role === 'revise') {
    template = template.replace('Mode: `FULL | REVISE`.', `Mode: \`${role === 'author' ? 'FULL' : 'REVISE'}\`.`);
  }

  const git = (gitArgs, dir = repo) => gitMaybe(dir, gitArgs);
  const isGit = git(['rev-parse', '--is-inside-work-tree']) === 'true';
  const primaryRoot = isGit ? primaryWorktree(repo) : null;
  const effectiveChange = change || path.basename(repo);
  const changeDir = path.join(repo, 'openspec', 'changes', effectiveChange);
  const tasksFile = path.join(changeDir, 'tasks.md');
  let tasksMarkdown = null;
  try { tasksMarkdown = fs.readFileSync(tasksFile, 'utf8'); } catch {}
  const parsed = tasksMarkdown ? parseTasks(tasksMarkdown) : { tasks: [], errors: [] };
  const task = taskId ? parsed.tasks.find((i) => i.id === taskId) : null;
  if (taskId && !task) return fail(`[brief] unknown task ${taskId} in ${path.relative(repo, tasksFile)}`);

  const integrationBranch = `integration/${effectiveChange}`;
  const taskBranch = taskId && role !== 'tier2' ? `task/${effectiveChange}/${taskId}` : null;
  const currentBranch = isGit ? git(['branch', '--show-current']) : null;
  const integrationWorktree = (isGit ? worktreeForBranch(repo, integrationBranch) : null) || repo;
  const taskWorktree = isGit && taskBranch ? worktreeForBranch(repo, taskBranch) : null;

  const base = (() => {
    if (baseArg) return isGit ? git(['rev-parse', '--verify', '--quiet', `${baseArg}^{commit}`]) : null;
    if (!isGit) return null;
    const intSha = git(['rev-parse', '--verify', '--quiet', `refs/heads/${integrationBranch}^{commit}`]);
    if (intSha) {
      for (const ref of [taskBranch, 'HEAD'].filter(Boolean)) {
        const refSha = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
        const mb = refSha ? git(['merge-base', refSha, intSha]) : null;
        if (mb) return mb;
      }
    }
    return git(['log', '-1', '--format=%H', '--', path.relative(repo, changeDir)]) || git(['rev-parse', '--verify', '--quiet', 'HEAD']);
  })();

  const scopeList = task?.scope || [];
  const testPaths = scopeList.filter(isTestPath);
  const realEntrySummary = task ? ([task.entry, ...(task.interface || [])].filter(Boolean).join('; ') || scopeList.join(', ')) : '';
  const specTaskPaths = fs.existsSync(changeDir)
    ? walkFiles(changeDir).map((rel) => path.relative(repo, path.join(changeDir, rel))).sort().filter((f) => /(?:tasks|spec)\.md$/.test(f)).join(', ') : '';

  const isRepair = role === 'repair';
  const values = {
    change: effectiveChange, 'question / change-id': goalArg || effectiveChange, ...(taskId ? { task: taskId, 'T-id': taskId } : (isRepair ? { task: 'REPAIR', 'T-id': 'REPAIR' } : {})),
    id: taskId || effectiveChange, base: base || '', sha: base || '', 'change-dir': path.relative(repo, changeDir),
    'integration-worktree': integrationWorktree || repo, workspace: taskWorktree || integrationWorktree || repo, 'absolute path': taskWorktree || repo,
    'integration-branch': integrationBranch, branch: taskBranch || currentBranch || integrationBranch, 'full commit SHA': base || '',
    'exact frozen scope': scopeList.join(', ') || (isRepair ? 'cited finding files only' : ''), 'explicit test file paths within frozen Write scope': testPaths.join(', '),
    ...(realEntrySummary ? { 'path:symbol and baseline evidence': realEntrySummary } : {}),
    'tasks.md + spec paths': specTaskPaths || (isRepair ? path.relative(repo, path.join(changeDir, 'review.md')) : ''), 'spec/tasks paths': specTaskPaths, 'task + spec sections': specTaskPaths,
    ...(task?.verify ? { command: task.verify } : (isRepair ? { command: 'narrow reproducing test + repo Verify' } : {})),
    'provided role': 'the Pipeline-Role value you were dispatched with (gongbu, gaogong or jiangzuo)',
    scenarios: task ? (task.scenarios.join(', ') || 'none') : (isRepair ? 'cited review findings' : ''), SCENs: task ? (task.scenarios.join(', ') || 'none') : (isRepair ? 'cited review findings' : ''),
    'paths / base / tip': `contract: ${path.relative(repo, changeDir)}; base: ${base || '(resolved by the main session)'}; tip: the dispatch-time branch tip`,
  };

  let prompt = template.replace(/<([^<>\n]+)>/g, (m, k) => (values[k] ? values[k] : m));
  const appendSection = (lines) => {
    const body = Array.isArray(lines) ? lines.join('\n') : String(lines || '');
    if (body.trim()) prompt = `${prompt.trimEnd()}\n\n${body.replace(/^\n+|\n+$/g, '')}\n`;
  };

  let baselineFactsCache;
  const readBaselineFacts = () => {
    if (baselineFactsCache !== undefined) return baselineFactsCache;
    const candidates = [path.join(changeDir, 'baseline-facts.md'),
      primaryRoot && path.resolve(primaryRoot) !== path.resolve(repo) ? path.join(primaryRoot, 'openspec', 'changes', effectiveChange, 'baseline-facts.md') : null].filter(Boolean);
    for (const p of candidates) { try { if (fs.existsSync(p)) return (baselineFactsCache = fs.readFileSync(p, 'utf8')); } catch {} }
    return (baselineFactsCache = null);
  };

  async function compileTaskJitContext() {
    const { extractExportedSignatures, extractTestPreamble, summarizeScopeSymbols, summarizeImportedSignatures, walkRepoFiles } = await import('./lib/code-context.mjs');
    const upstreamLines = [];
    for (const depId of [...new Set([...(task.depends || []), ...(task.uses || [])])]) {
      const parent = parsed.tasks.find((i) => i.id === depId);
      if (!parent) continue;
      if (parent.interface?.length) upstreamLines.push(`- ${depId} Interface: ${parent.interface.join(', ')}`);
      if (!isGit || !parent.done?.source) continue;
      let added = false;
      const changed = git(['diff-tree', '--no-commit-id', '--name-only', '-r', parent.done.source]) || '';
      for (const rel of changed.split(/\r?\n/).map((f) => f.trim()).filter((f) => f && !isTestPath(f) && !isUncountedFile(f)).slice(0, 4)) {
        const sigs = extractExportedSignatures(git(['show', `${parent.done.source}:${rel}`]) || '', path.extname(rel), 12);
        if (!sigs) continue;
        if (!added) { upstreamLines.push(`- ${depId} (${parent.done.source.slice(0, 7)}) exported signatures:`); added = true; }
        upstreamLines.push(`  ### ${rel}\n  ${sigs.split('\n').join('\n  ')}`);
      }
      if (!added) {
        const stat = git(['show', '--stat', '--format=', parent.done.source]);
        if (stat) upstreamLines.push(`- ${depId} (${parent.done.source.slice(0, 7)}):\n${stat.split(/\r?\n/).slice(0, 8).join('\n')}`);
      }
    }
    const upstreamBlock = upstreamLines.length ? `## Upstream interfaces (Depends / Uses)\n${upstreamLines.join('\n')}\n` : '';
    const reserve = Math.min(3500, upstreamBlock.length + 320);
    let out = '';
    if (task.scenarios.length && fs.existsSync(changeDir)) {
      const { loadSpecTree, scanScenarios } = await import('./lib/spec-scan.mjs');
      const byId = new Map(loadSpecTree({ changeDir }).current.flatMap(({ text }) => scanScenarios(text).map((s) => [s.id.toUpperCase(), s])));
      const header = '## Claimed scenarios (inlined from specs/)\n';
      const scenBudget = Math.max(0, JIT_BUDGET - reserve);
      const omitted = [];
      let scenOut = '';
      for (const id of task.scenarios) {
        const e = byId.get(id.toUpperCase());
        if (!e) continue;
        const chunk = `#### Scenario: ${e.id}${e.title ? ` ${e.title}` : ''}${e.body ? `\n${e.body}` : ''}\n`;
        const prefix = scenOut ? '' : header;
        if (scenOut.length + prefix.length + chunk.length <= scenBudget) scenOut += `${prefix}${chunk}`;
        else if (!scenOut && scenBudget > header.length + 120) { scenOut = `${header}${chunk.slice(0, scenBudget - header.length - 20)}\n... [truncated]\n`; omitted.push(e.id); }
        else omitted.push(e.id);
      }
      if (omitted.length) scenOut += `\n[JIT truncated — read omitted claimed scenarios directly from specs/: ${omitted.join(', ')}]\n`;
      out += scenOut;
    }
    let left = Math.max(0, JIT_BUDGET - out.length);
    if (upstreamBlock) { out += appendBounded([upstreamBlock], Math.max(upstreamBlock.length, left)); left = Math.max(0, JIT_BUDGET - out.length); }
    if (left > 400 && scopeList.length) {
      const preWalked = walkRepoFiles(repo, 250);
      const outline = summarizeScopeSymbols(repo, scopeList, Math.min(1600, Math.floor(left * 0.45)), preWalked);
      if (outline) { out += appendBounded([`## Scope symbol outline\n${outline}`], left); left = Math.max(0, JIT_BUDGET - out.length); }
      if (left > 350) {
        const imported = summarizeImportedSignatures(repo, scopeList, Math.min(1400, Math.floor(left * 0.45)), preWalked);
        if (imported) { out += appendBounded([`## 1-Hop Imported Callee Signatures\n${imported}`], left); left = Math.max(0, JIT_BUDGET - out.length); }
      }
      if (left > 300) {
        const pre = extractTestPreamble(repo, scopeList, 18, preWalked);
        if (pre) out += appendBounded([`## Nearest test preamble (${pre.file})\n\`\`\`\n${pre.text}\n\`\`\``], left);
      }
    }
    return out;
  }

  const pushMeta = (lines, verifyFallback = '') => {
    if (task.reads.length) lines.push(`- Reads: ${task.reads.join(', ')}`);
    if (task.estExplicit) lines.push(`- Est: ${task.est}`);
    if (task.riskSurfaceRaw) lines.push(`- Risk-surface: ${task.riskSurfaceRaw}`);
    lines.push(`- Verify with: ${task.verify || verifyFallback}`, `- Scenarios: ${task.scenarios.join(', ') || 'none'}`);
  };
  const appendAdversarial = async (lines) => {
    if (!task.riskSurfaceRaw) return;
    const { checklistForSurfaces } = await import('./lib/adversarial.mjs');
    const items = checklistForSurfaces(task.riskSurfaceRaw);
    if (items.length) lines.push('', `## Adversarial cases (required, Risk-surface: ${task.riskSurfaceRaw})`, ...items.map((i) => `- [ ] ${i}`));
  };

  if (['recon', 'author', 'revise', 'tier2'].includes(role) && inheritFactsArg) {
    const absInherit = path.resolve(cwd, inheritFactsArg);
    if (!fs.existsSync(absInherit)) return fail(`[brief] --inherit-facts file not found: ${absInherit}`);
    let inherited = fs.readFileSync(absInherit, 'utf8').trim();
    if (inherited) {
      const MAX = 10 * 1024;
      if (Buffer.byteLength(inherited, 'utf8') > MAX) inherited = `${inherited.slice(0, MAX)}\n... [truncated at 10KB inherit-facts budget]`;
      appendSection(['## Inherited Audit Facts (do NOT re-scan already-verified files)', inherited]);
    }
  }
  if (['author', 'revise', 'tier2'].includes(role)) {
    let facts = readBaselineFacts();
    if (facts) {
      const MAX = 15 * 1024;
      if (Buffer.byteLength(facts, 'utf8') > MAX) {
        const marker = '\n... [truncated at 15KB budget]\n';
        const budget = MAX - Buffer.byteLength(marker, 'utf8');
        let n = Math.min(facts.length, budget);
        while (n > 0 && Buffer.byteLength(facts.slice(0, n), 'utf8') > budget) n -= Math.max(1, Math.floor((Buffer.byteLength(facts.slice(0, n), 'utf8') - budget) / 2));
        facts = `${facts.slice(0, n)}${marker}`;
      }
      appendSection(['## Baseline Facts (Stage 0/1 — JIT inlined)', facts.trimEnd()]);
    }
  }
  if (['recon', 'author', 'revise', 'tier2'].includes(role)) {
    const { loadRepoMap } = await import('./lib/code-context.mjs');
    const mapText = loadRepoMap(repo, 3200) || (primaryRoot ? loadRepoMap(primaryRoot, 3200) : '');
    if (mapText) appendSection(['## Living Repo Map (openspec/repo-map.md)', mapText]);
  }

  let sharedCoreFactsInlined = false;
  if (['worker', 'tester'].includes(role) && prompt.includes('<!-- SHARED-CONTEXT-SLOT -->')) {
    const { loadRepoMap, extractCoreBaselineInvariants } = await import('./lib/code-context.mjs');
    const parts = [];
    const mapText = loadRepoMap(repo, 2400) || (primaryRoot ? loadRepoMap(primaryRoot, 2400) : '');
    if (mapText) parts.push(`### Living Repo Map (openspec/repo-map.md)\n${mapText}`);
    if (role === 'worker') {
      const facts = readBaselineFacts();
      const sharedFacts = facts ? extractCoreBaselineInvariants(facts, 1600) : '';
      if (sharedFacts) { parts.push(`## Relevant baseline invariants & concept owners\n${sharedFacts}`); sharedCoreFactsInlined = true; }
    }
    const skels = parsed.tasks.filter((i) => i.kind === 'skeleton' && i.interface?.length).sort((a, b) => a.id.localeCompare(b.id));
    if (skels.length) parts.push(['### Shared Skeleton Interfaces', ...skels.map((i) => `- ${i.id}: ${i.interface.join(', ')}`)].join('\n'));
    prompt = prompt.replace(/\n*<!-- SHARED-CONTEXT-SLOT -->\n*/, parts.length ? `\n\n## Shared Change Context\n${parts.join('\n\n')}\n\n` : '\n\n');
  }

  if (task && ['worker', 'tester'].includes(role)) {
    const lines = [
      '## Frozen task contract (from tasks.md)', `- Task: ${task.id} — ${task.title}`,
      `- Branch: ${taskBranch} (integration: ${integrationBranch})`, `- Integration worktree: ${integrationWorktree}`, `- Base: ${base || '<base>'}`,
      `- Depends on: ${task.depends.join(', ') || 'none'}`, `- Write scope: ${scopeList.join(', ')}`,
      ...(task.uses.length ? [`- Uses: ${task.uses.join(', ')}`] : []), `- Review: ${task.review}`,
    ];
    pushMeta(lines);
    if (role === 'worker') await appendAdversarial(lines);
    const depStates = task.depends.map((dep) => {
      const p = parsed.tasks.find((i) => i.id === dep);
      return `- ${dep}: Done=${p?.done ? `yes (source=${p.done.source} review=${p.done.review})` : 'no'}`;
    });
    const own = new Set(scopeList);
    const other = [...new Set(parsed.tasks.filter((i) => i.id !== task.id).flatMap((i) => i.scope).filter((s) => !own.has(s)))].sort();
    if (fs.existsSync(changeDir)) other.unshift(`${path.relative(repo, changeDir)}/ (frozen contract: read-only for every child)`);
    lines.push('', '## Dependency state', ...(depStates.length ? depStates : ['- No dependencies.']),
      '', '## Files you must not touch', ...(other.length ? other.map((f) => `- ${f}`) : ['- None outside your Write scope.']), '', '## Toolchain',
      role === 'tester'
        ? '- Linked worktree / Red handoff: install dependencies per lockfile if baseline fails with a missing package. Do NOT run `worker-check` on failing Red tests. If a linked-worktree sandbox blocks `.git/worktrees` commit writes, leave Red files cleanly `git add`-staged and report paths, Red output, and `$PASEO_AGENT_ID`.'
        : `- Linked worktree: install dependencies per lockfile if Verify fails with a missing package. Run \`node "$PIPELINE_HOME/pipeline-run.mjs" worker-check ${path.relative(repo, changeDir)} ${task.id}\` before reporting.`,
      '- Do not spawn child agents or independent reviewers (`anchasi`); run `worker-check` and report to the orchestrator.');
    const jit = await compileTaskJitContext();
    if (jit) lines.push('', jit.trimEnd());
    if (role === 'worker') {
      const facts = readBaselineFacts();
      if (facts) {
        const { extractRelevantBaselineFacts } = await import('./lib/code-context.mjs');
        const scopedFacts = extractRelevantBaselineFacts(facts, scopeList, 2000);
        if (scopedFacts) {
          if (!sharedCoreFactsInlined) lines.push('', '## Relevant baseline invariants & concept owners', scopedFacts);
          else {
            const extra = scopedFacts.split(/\n(?=##\s+)/).filter((sec) => !/^##\s+(?:Concept Owners|Invariants|Hotspots|Architecture|Guardrails|Verify)/i.test(sec)).join('\n\n').trim();
            if (extra) lines.push('', '## Task-scoped baseline notes', extra);
          }
        }
      }
    }
    appendSection(lines);
  }

  if (['reviewer', 'final', 'tier2-review', 'r0'].includes(role) && !task) {
    const merged = parsed.tasks.filter((i) => i.done);
    if (merged.length && role !== 'r0') {
      appendSection(['## Merged tasks (each passed only the mechanical gate)',
        ...merged.map((i) => `- ${i.id} ${i.title}: source ${i.done.source}; scope ${i.scope.join(', ')}; Verify ${i.verify}; scenarios ${i.scenarios.join(', ') || 'none'}`)]);
    }
    if (isGit && base) {
      const stat = git(['diff', '--stat', `${base}...HEAD`]) ?? git(['diff', '--stat', base]);
      if (stat) {
        const statLines = stat.split(/\r?\n/).slice(0, 30).join('\n');
        appendSection([`## Diff summary (git diff --stat ${base.slice(0, 7)})`, statLines.length > 1500 ? `${statLines.slice(0, 1480)}\n... [truncated]` : statLines]);
      }
      try {
        const { scanRepo } = await import('./lib/risk-scan.mjs');
        const scan = scanRepo({ cwd: repo, base, workingTree: true });
        if (scan.reviewRequired) {
          appendSection(['## Deterministic risk-scan summary', ...(scan.classes.length ? [`- Classes: ${scan.classes.join(', ')}`] : []),
            ...scan.hits.slice(0, 20).map((h) => `- [${h.class}] ${h.file}: ${h.reason}`),
            ...scan.testMutations.slice(0, 20).map((m) => `- [test-oracle] ${m.file}: ${m.reason}`),
            ...(scan.caveatRemovals || []).slice(0, 20).map((c) => `- [doc-caveat] ${c.file}: ${c.reason}`)]);
        }
      } catch {}
      const tipSha = git(['rev-parse', 'HEAD']);
      const oracleProof = tipSha ? (await import('./lib/oracle-check.mjs')).readOracleProof(repo, tipSha) : null;
      if (oracleProof && (oracleProof.redProof || oracleProof.mutation)) {
        const [rp, mu] = [oracleProof.redProof, oracleProof.mutation];
        appendSection([`## Deterministic Oracle Proof (${tipSha.slice(0, 7)})`,
          ...(rp ? [`- Red-Proof: ${rp.skipped ? `skipped (${rp.reason})` : `${rp.verdict} (tests=${(rp.testedFiles || []).join(', ')})`}`] : []),
          ...(mu && !mu.skipped ? [`- Micro-Mutation: ${mu.killed}/${mu.total} killed (${mu.scorePct ?? 'n/a'}%), survived=${mu.survived}`] : [])]);
      }
      if (oracleProof?.scenHits?.length) appendSection(['## Scenario Execution Traceability', ...oracleProof.scenHits.slice(0, 20).map((h) => `- ${h.scen}: ${h.testName}`)]);
    }
  }

  if (role === 'tier2') {
    if (task) {
      const lines = ['## Active Tier 2 Slice (from tasks.md)', `- Slice Task: ${task.id} — ${task.title}`, `- Base: ${base || '<base>'}`, `- Write scope: ${scopeList.join(', ')}`,
        ...(task.entry ? [`- Entry: ${task.entry}`] : [])];
      pushMeta(lines, '(see spec **Verify:**)');
      await appendAdversarial(lines);
      const jit = await compileTaskJitContext();
      if (jit) lines.push('', jit.trimEnd());
      if (parsed.tasks.length) lines.push('', '## Slice Progress (from tasks.md)', ...parsed.tasks.map((i, idx) => `- [${i.checked ? 'x' : ' '}] S${idx + 1} (${i.id}): ${i.title}`));
      appendSection(lines);
    } else if (parsed.tasks.length) {
      appendSection(['## Derived Slices (from tasks.md)', ...parsed.tasks.map((i, idx) => `S${idx + 1} (${i.id}): ${i.scenarios.join(',') || 'R'} | ${i.scope.join(', ')} | ${i.verify}`)]);
    }
    const gDir = isGit ? gitDirOf(repo) : null;
    const progress = [path.join(repo, 'handoff-progress.md'), gDir ? path.join(gDir, 'handoff-progress.md') : null].filter(Boolean)
      .map((p) => { try { const st = fs.statSync(p); return st.isFile() && st.size > 0 ? { p, m: st.mtimeMs } : null; } catch { return null; } }).filter(Boolean)
      .sort((a, b) => b.m - a.m).map(({ p }) => { try { const t = fs.readFileSync(p, 'utf8').trim(); return t ? (Buffer.byteLength(t, 'utf8') > 4096 ? `${t.slice(0, 3800).trimEnd()}\n... [truncated at 4KB]` : t) : null; } catch { return null; } }).find(Boolean);
    if (progress) appendSection(['## Prior Progress (handoff-progress.md)', progress]);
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
    const repairLines = [
      '## Compiled Repair Packet (fix ONLY cited findings on current branch)',
      '- Stay strictly on this branch — do NOT create a new OpenSpec change or refactor unrelated code.',
      '- Start directly from the cited `file:line` windows below; iterate on the narrowest reproducing test first; target ≤40 tool calls.',
      ...(citedFiles.length ? [`- Cited files: ${citedFiles.join(', ')}`] : []),
      ...(findingsText ? ['', '### Review Findings', findingsText] : []),
      ...(snippets.length ? ['', '### Cited Code Windows (±15 lines)', ...snippets] : []),
      ...(symMap ? ['', '### Cited File Symbol Index', symMap] : []),
      ...(diffStat ? ['', `### Branch Diff Stat (${base.slice(0, 7)})`, diffStat.split(/\r?\n/).slice(0, 25).join('\n')] : []),
    ];
    appendSection(repairLines);
  }

  if (MODEL_ID_RE.test(prompt)) return fail('[brief] refusing to emit a concrete model id; resolve profiles with list_profiles', 1);
  const missing = [...new Set([...prompt.matchAll(/<([^<>\n]+)>/g)].map((m) => m[1]))].filter((k) => !RUNTIME_RE.test(k) && Object.hasOwn(values, k));
  const dispatchIdx = ['worker', 'tester'].includes(role) ? prompt.indexOf('## Task Dispatch') : -1;
  const cachePrefixBytes = dispatchIdx !== -1 ? Buffer.byteLength(prompt.slice(0, dispatchIdx), 'utf8') : undefined;
  const result = { prompt, missing, ...(cachePrefixBytes !== undefined ? { cachePrefixBytes } : {}) };
  if (!quiet) {
    if (json) console.log(JSON.stringify(result, null, 2));
    else process.stdout.write(prompt.endsWith('\n') ? prompt : `${prompt}\n`);
    if (missing.length) console.error(`[brief] unresolved placeholders: ${missing.join(', ')}`);
  }
  return { status: missing.length ? 1 : 0, data: result, stderr: missing.length ? `[brief] unresolved placeholders: ${missing.join(', ')}` : '' };
}

if (isMain(import.meta.url)) runBrief().then((r) => process.exit(r.status));
