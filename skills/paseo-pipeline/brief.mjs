#!/usr/bin/env node
// Production JIT context compiler & brief renderer for Tier 2 and Tier 3 roles.
// Renders complete, copy-pasteable prompts from templates + frozen contracts without manual editing.
// Never selects or emits concrete model IDs: callers resolve profiles via `list_profiles`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTasks, parseTaskLine, isTestPath } from './lib/tasks.mjs';
import { gitMaybe, gitDirOf, worktreeForBranch, primaryWorktree } from './lib/git.mjs';
import { argValue, positionalArgs } from './lib/cli.mjs';
import { UNCOUNTED as isUncountedFile, walkFiles } from './lib/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const ROLES = ['recon', 'author', 'revise', 'r0', 'final', 'tester', 'worker', 'reviewer', 'tier2', 'tier2-review'];
const JIT_BUDGET = 14000;
const usage = `Usage: brief.mjs <${ROLES.join('|')}> --change <name> --repo <path> [--task <id>] [--base <sha>] [--goal <text>] [--json]`;

const args = process.argv.slice(2);
const json = args.includes('--json');
const positional = positionalArgs(args, ['change', 'repo', 'task', 'base', 'goal']);
const role = positional[0];
const change = argValue(args, 'change');
const repoArg = argValue(args, 'repo');
const taskId = argValue(args, 'task');
const baseArg = argValue(args, 'base');
const goalArg = argValue(args, 'goal');

if (!role || !repoArg || (!change && !['recon', 'tier2', 'tier2-review'].includes(role))) {
  console.error(usage);
  process.exit(2);
}
if (!ROLES.includes(role)) {
  console.error(`[brief] unknown role "${role}"; expected one of ${ROLES.join(', ')}`);
  process.exit(2);
}

const repo = path.resolve(repoArg);
const tplFile = {
  recon: 'templates/recon.md', author: 'templates/author.md', revise: 'templates/author.md',
  r0: 'templates/reviewer.md', final: 'templates/reviewer.md', reviewer: 'templates/reviewer.md',
  tester: 'templates/tester.md', worker: 'templates/worker.md',
};
const templatePath = tplFile[role]
  ? path.join(HERE, tplFile[role])
  : path.join(REPO_ROOT, 'docs', role === 'tier2' ? 'tier2-handoff-brief.md' : 'tier2-reviewer-brief.md');

let template;
try { template = fs.readFileSync(templatePath, 'utf8'); }
catch {
  console.error(`[brief] template not found: ${templatePath}`);
  process.exit(2);
}

// Slice combined reviewer/author templates to the exact active mode so subagents see zero irrelevant rules.
if (role === 'r0' || role === 'final') {
  const head = template.slice(0, template.indexOf('## R0')).trimEnd();
  const body = (role === 'r0' ? template.slice(template.indexOf('## R0'), template.indexOf('## FINAL')) : template.slice(template.indexOf('## FINAL'))).trim();
  template = `${head}\n\n${body}\n`.replace('Mode: `R0 | FINAL`.', `Mode: \`${role.toUpperCase()}\`.`);
} else if (role === 'author' || role === 'revise') {
  template = template.replace('Mode: `FULL | REVISE`.', `Mode: \`${role === 'author' ? 'FULL' : 'REVISE'}\`.`);
}

const git = (gitArgs, cwd = repo) => gitMaybe(cwd, gitArgs);
const isGit = git(['rev-parse', '--is-inside-work-tree']) === 'true';
const effectiveChange = change || path.basename(repo);
const changeDir = path.join(repo, 'openspec', 'changes', effectiveChange);
const tasksFile = path.join(changeDir, 'tasks.md');
let tasksMarkdown = null;
try { tasksMarkdown = fs.readFileSync(tasksFile, 'utf8'); } catch { tasksMarkdown = null; }

const integrationBranch = `integration/${effectiveChange}`;
const taskBranch = taskId && role !== 'tier2' ? `task/${effectiveChange}/${taskId}` : null;

function extraFields(markdown) {
  const out = new Map();
  let current = null;
  const skip = new Set(['depends on', 'write scope', 'verify with', 'scen', 'scenarios', 'review', 'done', 'entry', 'required']);
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const parsedLine = parseTaskLine(line);
    if (parsedLine) {
      current = parsedLine.id;
      out.set(current, {});
      continue;
    }
    const field = line.match(/^\s+[-*]\s+([^:]+):\s*(.*)$/);
    if (!field) {
      if (current && /^\s*[^#\s]/.test(line)) current = null;
      continue;
    }
    if (!current) continue;
    const key = field[1].trim().toLowerCase();
    if (!skip.has(key)) out.get(current)[key] = field[2].trim();
  }
  return out;
}

const extras = extraFields(tasksMarkdown);
const parsed = tasksMarkdown ? parseTasks(tasksMarkdown) : { tasks: [], errors: [] };
const task = taskId ? parsed.tasks.find((item) => item.id === taskId) : null;
if (taskId && !task) {
  console.error(`[brief] unknown task ${taskId} in ${path.relative(repo, tasksFile)}`);
  process.exit(2);
}

const integrationWorktree = (isGit ? worktreeForBranch(repo, integrationBranch) : null)
  || (isGit && git(['branch', '--show-current']) === integrationBranch ? repo : repo);
const taskWorktree = isGit && taskBranch ? worktreeForBranch(repo, taskBranch) : null;

function resolveBase() {
  if (baseArg) return isGit ? git(['rev-parse', '--verify', '--quiet', `${baseArg}^{commit}`]) : null;
  if (!isGit) return null;
  const candidates = [taskBranch, 'HEAD'].filter(Boolean);
  for (const ref of candidates) {
    const refSha = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    const integrationSha = git(['rev-parse', '--verify', '--quiet', `refs/heads/${integrationBranch}^{commit}`]);
    if (refSha && integrationSha) {
      const mb = git(['merge-base', refSha, integrationSha]);
      if (mb) return mb;
    }
  }
  return git(['log', '-1', '--format=%H', '--', path.relative(repo, changeDir)]) || git(['rev-parse', '--verify', '--quiet', 'HEAD']);
}

const base = resolveBase();

function contractPaths() {
  if (!fs.existsSync(changeDir)) return null;
  return walkFiles(changeDir).map((rel) => path.relative(repo, path.join(changeDir, rel))).sort();
}

const testPaths = task ? task.scope.filter(isTestPath) : [];
const scopeList = task ? task.scope : [];
const realEntrySummary = task
  ? ([task.entry, ...(task.interface || [])].filter(Boolean).join('; ') || scopeList.join(', '))
  : '';
const dependencyStates = task
  ? task.depends.map((dep) => {
    const parent = parsed.tasks.find((item) => item.id === dep);
    return { id: dep, done: parent?.done ? `yes (source=${parent.done.source} review=${parent.done.review})` : 'no' };
  })
  : [];

function forbiddenPaths() {
  if (!task) return [];
  const own = new Set(scopeList);
  const other = new Set();
  for (const item of parsed.tasks) {
    if (item.id === task.id) continue;
    for (const scope of item.scope) if (!own.has(scope)) other.add(scope);
  }
  const out = [...other].sort();
  if (fs.existsSync(changeDir)) out.unshift(`${path.relative(repo, changeDir)}/ (frozen contract: read-only for every child)`);
  return out;
}

function appendBounded(sections, budget = JIT_BUDGET) {
  let out = '';
  for (const block of sections) {
    if (!block) continue;
    if (out.length + block.length + 1 <= budget) {
      out += `${block}\n`;
      continue;
    }
    const remaining = budget - out.length - 20;
    if (remaining > 60) out += `${block.slice(0, remaining)}\n... [truncated]\n`;
    break;
  }
  return out;
}

async function compileTaskJitContext() {
  const {
    extractExportedSignatures, extractTestPreamble, summarizeScopeSymbols,
    summarizeImportedSignatures, walkRepoFiles,
  } = await import('./lib/code-context.mjs');
  let out = '';
  let budgetLeft = JIT_BUDGET;
  const upstreamLines = [];
  for (const depId of [...new Set([...(task.depends || []), ...(task.uses || [])])]) {
    const parent = parsed.tasks.find((item) => item.id === depId);
    if (!parent) continue;
    if (parent.interface?.length) upstreamLines.push(`- ${depId} Interface: ${parent.interface.join(', ')}`);
    if (!isGit || !parent.done?.source) continue;
    let addedSigs = false;
    const changedList = git(['diff-tree', '--no-commit-id', '--name-only', '-r', parent.done.source]);
    for (const relFile of (changedList || '').split(/\r?\n/).map((f) => f.trim()).filter((f) => f && !isTestPath(f) && !isUncountedFile(f)).slice(0, 4)) {
      const sigs = extractExportedSignatures(git(['show', `${parent.done.source}:${relFile}`]) || '', path.extname(relFile), 12);
      if (!sigs) continue;
      if (!addedSigs) upstreamLines.push(`- ${depId} (${parent.done.source.slice(0, 7)}) exported signatures:`);
      addedSigs = true;
      upstreamLines.push(`  ### ${relFile}\n  ${sigs.split('\n').join('\n  ')}`);
    }
    if (!addedSigs) {
      const stat = git(['show', '--stat', '--format=', parent.done.source]);
      if (stat) upstreamLines.push(`- ${depId} (${parent.done.source.slice(0, 7)}):\n${stat.split(/\r?\n/).slice(0, 8).join('\n')}`);
    }
  }
  const upstreamBlock = upstreamLines.length ? `## Upstream interfaces (Depends / Uses)\n${upstreamLines.join('\n')}\n` : '';
  const reserveForFooterAndUpstream = Math.min(3500, upstreamBlock.length + 320);

  if (task.scenarios.length && fs.existsSync(changeDir)) {
    const { loadSpecTree, scanScenarios } = await import('./lib/spec-scan.mjs');
    const byId = new Map(loadSpecTree({ changeDir }).current.flatMap(({ text }) => scanScenarios(text).map((s) => [s.id.toUpperCase(), s])));
    const header = '## Claimed scenarios (inlined from specs/)\n';
    const scenBudget = Math.max(0, JIT_BUDGET - reserveForFooterAndUpstream);
    let scenOut = '';
    const omittedIds = [];
    for (const id of task.scenarios) {
      const entry = byId.get(id.toUpperCase());
      if (!entry) continue;
      const chunk = `#### Scenario: ${entry.id}${entry.title ? ` ${entry.title}` : ''}${entry.body ? `\n${entry.body}` : ''}\n`;
      const prefix = scenOut ? '' : header;
      if (scenOut.length + prefix.length + chunk.length <= scenBudget) scenOut += `${prefix}${chunk}`;
      else if (!scenOut && scenBudget > header.length + 120) {
        scenOut = `${header}${chunk.slice(0, scenBudget - header.length - 20)}\n... [truncated]\n`;
        omittedIds.push(entry.id);
      } else omittedIds.push(entry.id);
    }
    if (omittedIds.length) scenOut += `\n[JIT truncated — read omitted claimed scenarios directly from specs/: ${omittedIds.join(', ')}]\n`;
    out += scenOut;
    budgetLeft = Math.max(0, JIT_BUDGET - out.length);
  }

  if (upstreamBlock) {
    out += appendBounded([upstreamBlock], Math.max(upstreamBlock.length, budgetLeft));
    budgetLeft = Math.max(0, JIT_BUDGET - out.length);
  }
  if (budgetLeft > 400 && Array.isArray(task.scope) && task.scope.length > 0) {
    const preWalked = walkRepoFiles(repo, 250);
    const scopeOutline = summarizeScopeSymbols(repo, task.scope, Math.min(1600, Math.floor(budgetLeft * 0.45)), preWalked);
    if (scopeOutline) {
      out += appendBounded([`## Scope symbol outline\n${scopeOutline}`], budgetLeft);
      budgetLeft = Math.max(0, JIT_BUDGET - out.length);
    }
    if (budgetLeft > 350) {
      const importedSigs = summarizeImportedSignatures(repo, task.scope, Math.min(1400, Math.floor(budgetLeft * 0.45)), preWalked);
      if (importedSigs) {
        out += appendBounded([`## 1-Hop Imported Callee Signatures\n${importedSigs}`], budgetLeft);
        budgetLeft = Math.max(0, JIT_BUDGET - out.length);
      }
    }
    if (budgetLeft > 300) {
      const preamble = extractTestPreamble(repo, task.scope, 18, preWalked);
      if (preamble) out += appendBounded([`## Nearest test preamble (${preamble.file})\n\`\`\`\n${preamble.text}\n\`\`\``], budgetLeft);
    }
  }
  return out;
}

const specTaskPaths = contractPaths()?.filter((file) => /(?:tasks|spec)\.md$/.test(file)).join(', ') || '';
const values = {
  change: effectiveChange,
  'question / change-id': goalArg || effectiveChange,
  ...(taskId ? { task: taskId, 'T-id': taskId } : {}),
  id: taskId || effectiveChange,
  base: base || '',
  sha: base || '',
  'change-dir': path.relative(repo, changeDir),
  'integration-worktree': integrationWorktree || repo,
  workspace: taskWorktree || integrationWorktree || repo,
  'absolute path': taskWorktree || repo,
  'integration-branch': integrationBranch,
  branch: taskBranch || (isGit ? (git(['branch', '--show-current']) || integrationBranch) : integrationBranch),
  'full commit SHA': base || '',
  'exact frozen scope': scopeList.length ? scopeList.join(', ') : '',
  'explicit test file paths within frozen Write scope': testPaths.join(', '),
  ...(realEntrySummary ? { 'path:symbol and baseline evidence': realEntrySummary } : {}),
  'tasks.md + spec paths': specTaskPaths,
  'spec/tasks paths': specTaskPaths,
  'task + spec sections': specTaskPaths,
  ...(task?.verify ? { command: task.verify } : {}),
  'provided role': 'the Pipeline-Role value you were dispatched with (gongbu, gaogong or jiangzuo)',
  scenarios: task ? (task.scenarios.join(', ') || 'none') : '',
  SCENs: task ? (task.scenarios.join(', ') || 'none') : '',
  'paths / base / tip': `contract: ${path.relative(repo, changeDir)}; base: ${base || '(resolved by the main session)'}; tip: the dispatch-time branch tip`,
};

function substitute(text) {
  return text.replace(/<([^<>\n]+)>/g, (match, key) => (values[key] ? values[key] : match));
}
let prompt = substitute(template);
const appendSection = (bodyLines) => {
  const body = Array.isArray(bodyLines) ? bodyLines.join('\n') : String(bodyLines || '');
  if (body.trim()) prompt = `${prompt.trimEnd()}\n\n${body.replace(/^\n+|\n+$/g, '')}\n`;
};

function resolveBaselineFactsPath() {
  const primaryRoot = isGit ? primaryWorktree(repo) : null;
  const localFacts = path.join(changeDir, 'baseline-facts.md');
  if (fs.existsSync(localFacts)) return localFacts;
  const primaryFacts = primaryRoot && path.resolve(primaryRoot) !== path.resolve(repo)
    ? path.join(primaryRoot, 'openspec', 'changes', effectiveChange, 'baseline-facts.md')
    : null;
  return primaryFacts && fs.existsSync(primaryFacts) ? primaryFacts : null;
}

function readHandoffProgress(repoDir) {
  const gitDir = isGit ? gitDirOf(repoDir) : null;
  const candidates = [
    path.join(repoDir, 'handoff-progress.md'),
    gitDir ? path.join(gitDir, 'handoff-progress.md') : null,
  ].filter(Boolean);
  const existing = [];
  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 0) existing.push({ path: p, mtimeMs: st.mtimeMs });
    } catch {}
  }
  if (!existing.length) return null;
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of existing) {
    try {
      const text = fs.readFileSync(item.path, 'utf8').trim();
      if (!text) continue;
      return Buffer.byteLength(text, 'utf8') > 4096 ? `${text.slice(0, 3800).trimEnd()}\n... [truncated at 4KB]` : text;
    } catch {}
  }
  return null;
}

if (['author', 'revise', 'tier2'].includes(role)) {
  const factsPath = resolveBaselineFactsPath();
  if (factsPath) {
    try {
      let facts = fs.readFileSync(factsPath, 'utf8');
      const MAX_FACTS_BYTES = 15 * 1024;
      if (Buffer.byteLength(facts, 'utf8') > MAX_FACTS_BYTES) {
        const marker = '\n... [truncated at 15KB budget]\n';
        const budget = MAX_FACTS_BYTES - Buffer.byteLength(marker, 'utf8');
        let sliceLen = Math.min(facts.length, budget);
        while (sliceLen > 0 && Buffer.byteLength(facts.slice(0, sliceLen), 'utf8') > budget) {
          sliceLen -= Math.max(1, Math.floor((Buffer.byteLength(facts.slice(0, sliceLen), 'utf8') - budget) / 2));
        }
        facts = `${facts.slice(0, sliceLen)}${marker}`;
      }
      appendSection(['## Baseline Facts (Stage 0/1 — JIT inlined)', facts.trimEnd()]);
    } catch {}
  }
}

if (['recon', 'author', 'revise', 'tier2'].includes(role)) {
  const { loadRepoMap } = await import('./lib/code-context.mjs');
  const primaryRoot = isGit ? primaryWorktree(repo) : null;
  const repoMapText = loadRepoMap(repo, 3200) || (primaryRoot ? loadRepoMap(primaryRoot, 3200) : '');
  if (repoMapText) appendSection(['## Living Repo Map (openspec/repo-map.md)', repoMapText]);
}

async function appendAdversarialSection(lines, surfaceRaw) {
  const { checklistForSurfaces } = await import('./lib/adversarial.mjs');
  const adversarial = checklistForSurfaces(surfaceRaw);
  if (adversarial.length) {
    lines.push('', `## Adversarial cases (required, Risk-surface: ${surfaceRaw})`);
    for (const item of adversarial) lines.push(`- [ ] ${item}`);
  }
}

function pushCommonTaskMeta(lines, extrasForTask, verifyFallback = '') {
  if (extrasForTask.reads) lines.push(`- Reads: ${extrasForTask.reads}`);
  if (extrasForTask.est) lines.push(`- Est: ${extrasForTask.est}`);
  if (extrasForTask['risk-surface']) lines.push(`- Risk-surface: ${extrasForTask['risk-surface']}`);
  lines.push(`- Verify with: ${task.verify || verifyFallback}`);
  lines.push(`- Scenarios: ${task.scenarios.join(', ') || 'none'}`);
}

async function buildSharedChangeLayer() {
  const { loadRepoMap, extractCoreBaselineInvariants } = await import('./lib/code-context.mjs');
  const primaryRoot = isGit ? primaryWorktree(repo) : null;
  const parts = [];
  const repoMapText = loadRepoMap(repo, 2400) || (primaryRoot ? loadRepoMap(primaryRoot, 2400) : '');
  if (repoMapText) parts.push(`### Living Repo Map (openspec/repo-map.md)\n${repoMapText}`);
  let sharedFacts = '';
  if (role === 'worker') {
    const factsPath = resolveBaselineFactsPath();
    if (factsPath) {
      try {
        sharedFacts = extractCoreBaselineInvariants(fs.readFileSync(factsPath, 'utf8'), 1600);
        if (sharedFacts) parts.push(`## Relevant baseline invariants & concept owners\n${sharedFacts}`);
      } catch {}
    }
  }
  const skeletons = parsed.tasks
    .filter((item) => item.kind === 'skeleton' && item.interface?.length)
    .sort((a, b) => a.id.localeCompare(b.id));
  if (skeletons.length) {
    parts.push(['### Shared Skeleton Interfaces', ...skeletons.map((item) => `- ${item.id}: ${item.interface.join(', ')}`)].join('\n'));
  }
  return {
    layerText: parts.length ? `## Shared Change Context\n${parts.join('\n\n')}` : '',
    hasSharedCoreFacts: Boolean(sharedFacts),
  };
}

let sharedCoreFactsInlined = false;
if (['worker', 'tester'].includes(role) && prompt.includes('<!-- SHARED-CONTEXT-SLOT -->')) {
  const { layerText, hasSharedCoreFacts } = await buildSharedChangeLayer();
  sharedCoreFactsInlined = hasSharedCoreFacts;
  prompt = prompt.replace(/\n*<!-- SHARED-CONTEXT-SLOT -->\n*/, layerText ? `\n\n${layerText}\n\n` : '\n\n');
}

if (task && ['worker', 'tester'].includes(role)) {
  const extrasForTask = extras.get(task.id) || {};
  const lines = [
    '## Frozen task contract (from tasks.md)',
    `- Task: ${task.id} — ${task.title}`,
    `- Branch: ${taskBranch} (integration: ${integrationBranch})`,
    `- Integration worktree: ${integrationWorktree}`,
    `- Base: ${base || '<base>'}`,
    `- Depends on: ${task.depends.join(', ') || 'none'}`,
    `- Write scope: ${task.scope.join(', ')}`,
    ...(extrasForTask.uses ? [`- Uses: ${extrasForTask.uses}`] : []),
    `- Review: ${task.review}`,
  ];
  pushCommonTaskMeta(lines, extrasForTask);
  if (role === 'worker') await appendAdversarialSection(lines, extrasForTask['risk-surface']);
  lines.push(
    '', '## Dependency state',
    ...(dependencyStates.length ? dependencyStates.map((s) => `- ${s.id}: Done=${s.done}`) : ['- No dependencies.']),
    '', '## Files you must not touch',
  );
  const forbidden = forbiddenPaths();
  lines.push(...(forbidden.length ? forbidden.map((f) => `- ${f}`) : ['- None outside your Write scope.']), '', '## Toolchain');
  lines.push(role === 'tester'
    ? '- Linked worktree / Red handoff: install dependencies per lockfile if baseline fails with a missing package. Do NOT run `worker-check` on failing Red tests. If a linked-worktree sandbox blocks `.git/worktrees` commit writes, leave Red files cleanly `git add`-staged and report paths, Red output, and `$PASEO_AGENT_ID`.'
    : `- Linked worktree: install dependencies per lockfile if Verify fails with a missing package. Run \`node "\${PIPELINE_HOME:-\$HOME/.claude/skills/paseo-pipeline}/pipeline-run.mjs" worker-check ${path.relative(repo, changeDir)} ${task.id}\` before reporting.`);
  lines.push('- Do not spawn child agents or independent reviewers (`anchasi`); run `worker-check` and report to the orchestrator.');
  const jit = await compileTaskJitContext();
  if (jit) lines.push('', jit.trimEnd());
  if (role === 'worker') {
    const factsPath = resolveBaselineFactsPath();
    if (factsPath) {
      try {
        const { extractRelevantBaselineFacts } = await import('./lib/code-context.mjs');
        const scopedFacts = extractRelevantBaselineFacts(fs.readFileSync(factsPath, 'utf8'), task.scope, 2000);
        if (scopedFacts) {
          if (!sharedCoreFactsInlined) lines.push('', '## Relevant baseline invariants & concept owners', scopedFacts);
          else {
            const extraLines = scopedFacts.split(/\n(?=##\s+)/)
              .filter((sec) => !/^##\s+(?:Concept Owners|Invariants|Hotspots|Architecture|Guardrails|Verify)/i.test(sec))
              .join('\n\n').trim();
            if (extraLines) lines.push('', '## Task-scoped baseline notes', extraLines);
          }
        }
      } catch {}
    }
  }
  appendSection(lines);
}

if (['reviewer', 'final', 'tier2-review', 'r0'].includes(role) && !task) {
  const merged = parsed.tasks.filter((item) => item.done);
  if (merged.length && role !== 'r0') {
    appendSection([
      '## Merged tasks (each passed only the mechanical gate)',
      ...merged.map((item) => `- ${item.id} ${item.title}: source ${item.done.source}; scope ${item.scope.join(', ')}; Verify ${item.verify}; scenarios ${item.scenarios.join(', ') || 'none'}`),
    ]);
  }
  if (isGit && base) {
    const stat = git(['diff', '--stat', `${base}...HEAD`]) ?? git(['diff', '--stat', base]);
    if (stat) {
      const statLines = stat.split(/\r?\n/).slice(0, 30).join('\n');
      const capped = statLines.length > 1500 ? `${statLines.slice(0, 1480)}\n... [truncated]` : statLines;
      appendSection([`## Diff summary (git diff --stat ${base.slice(0, 7)})`, capped]);
    }
    try {
      const { scanRepo } = await import('./lib/risk-scan.mjs');
      const scan = scanRepo({ cwd: repo, base, workingTree: true });
      if (scan.reviewRequired) {
        appendSection([
          '## Deterministic risk-scan summary',
          ...(scan.classes.length ? [`- Classes: ${scan.classes.join(', ')}`] : []),
          ...scan.hits.slice(0, 20).map((hit) => `- [${hit.class}] ${hit.file}: ${hit.reason}`),
          ...scan.testMutations.slice(0, 20).map((mut) => `- [test-oracle] ${mut.file}: ${mut.reason}`),
          ...(scan.caveatRemovals || []).slice(0, 20).map((cav) => `- [doc-caveat] ${cav.file}: ${cav.reason}`),
        ]);
      }
    } catch {}
    const tipSha = git(['rev-parse', 'HEAD']);
    const { readOracleProof } = tipSha ? await import('./lib/oracle-check.mjs') : { readOracleProof: null };
    const oracleProof = tipSha ? readOracleProof(repo, tipSha) : null;
    if (oracleProof && (oracleProof.redProof || oracleProof.mutation)) {
      const rp = oracleProof.redProof;
      const mu = oracleProof.mutation;
      appendSection([
        `## Deterministic Oracle Proof (${tipSha.slice(0, 7)})`,
        ...(rp ? [`- Red-Proof: ${rp.skipped ? `skipped (${rp.reason})` : `${rp.verdict} (tests=${(rp.testedFiles || []).join(', ')})`}`] : []),
        ...(mu && !mu.skipped ? [`- Micro-Mutation: ${mu.killed}/${mu.total} killed (${mu.scorePct ?? 'n/a'}%), survived=${mu.survived}`] : []),
      ]);
    }
    if (oracleProof?.scenHits?.length) {
      appendSection([
        '## Scenario Execution Traceability',
        ...oracleProof.scenHits.slice(0, 20).map((h) => `- ${h.scen}: ${h.testName}`),
      ]);
    }
  }
}

if (role === 'tier2') {
  if (task) {
    const extrasForTask = extras.get(task.id) || {};
    const lines = [
      '## Active Tier 2 Slice (from tasks.md)',
      `- Slice Task: ${task.id} — ${task.title}`,
      `- Base: ${base || '<base>'}`,
      `- Write scope: ${task.scope.join(', ')}`,
    ];
    if (extrasForTask.entry || task.entry) lines.push(`- Entry: ${task.entry || extrasForTask.entry}`);
    pushCommonTaskMeta(lines, extrasForTask, '(see spec **Verify:**)');
    await appendAdversarialSection(lines, extrasForTask['risk-surface']);
    const jit = await compileTaskJitContext();
    if (jit) lines.push('', jit.trimEnd());
    if (parsed.tasks.length) {
      lines.push('', '## Slice Progress (from tasks.md)');
      parsed.tasks.forEach((item, idx) => lines.push(`- [${item.checked ? 'x' : ' '}] S${idx + 1} (${item.id}): ${item.title}`));
    }
    appendSection(lines);
  } else if (parsed.tasks.length) {
    appendSection([
      '## Derived Slices (from tasks.md)',
      ...parsed.tasks.map((item, idx) => `S${idx + 1} (${item.id}): ${item.scenarios.join(',') || 'R'} | ${item.scope.join(', ')} | ${item.verify}`),
    ]);
  }
  const progress = readHandoffProgress(repo);
  if (progress) appendSection(['## Prior Progress (handoff-progress.md)', progress]);
}

if (/(?<![/.\w-])(?:claude|gpt|codex|anthropic|openai|gemini|opus|sonnet|haiku)[-/](?![\w.-]*\.(?:md|mjs|cjs|js|ts|tsx|jsx|json|ya?ml|sh|txt)\b)[\w.-]+/i.test(prompt)) {
  console.error('[brief] refusing to emit a concrete model id; resolve profiles with list_profiles');
  process.exit(1);
}

const RUNTIME = /^(?:your-|agent-id$|reviewer-id$|reviewed-HEAD-sha(?:-7-chars)?$|reviewed-commit-sha$|tip$|new[-_]tip$|old[-_]tip$|child-full-uuid$|this file$|capability$|seconds$)/;
const missing = [...new Set([...prompt.matchAll(/<([^<>\n]+)>/g)].map((match) => match[1]))]
  .filter((key) => !RUNTIME.test(key))
  .filter((key) => Object.prototype.hasOwnProperty.call(values, key));

const dispatchIdx = ['worker', 'tester'].includes(role) ? prompt.indexOf('## Task Dispatch') : -1;
const cachePrefixBytes = dispatchIdx !== -1 ? Buffer.byteLength(prompt.slice(0, dispatchIdx), 'utf8') : undefined;
const result = { prompt, missing, ...(cachePrefixBytes !== undefined ? { cachePrefixBytes } : {}) };
if (json) console.log(JSON.stringify(result, null, 2));
else process.stdout.write(prompt.endsWith('\n') ? prompt : `${prompt}\n`);

if (missing.length) {
  console.error(`[brief] unresolved placeholders: ${missing.join(', ')}`);
  process.exit(1);
}
