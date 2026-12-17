// Shared worktree, hook installation, hydration, and Stage 0 / task preparation helpers.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseOptions, emitOut } from './cli.mjs';
import {
  runGit, gitMaybe, listWorktreesMaybe, worktreeForBranch, primaryWorktree,
  gitDirOf, commonGitDir, repoTopLevel, resolveCommit, defaultBranchOf, porcelainRaw, commitFilesZ,
} from './git.mjs';
import { realOrResolved, existingAncestor, walkFiles, filterDirtyPorcelain } from './paths.mjs';
import { writeTaskGuard } from './hook-core.mjs';
import { loadHarnessConfig } from './harness-config.mjs';

export const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOOKS_DIR = path.join(HOME, 'hooks', 'git');

export class CliFail extends Error { constructor(m, code = 2) { super(m); this.code = code; } }
export const fail = (m, code = 2) => { throw new CliFail(m, code); };
export const parseOrFail = (schema, argv) => { try { return parseOptions(argv, schema); } catch (e) { fail(e.message, 2); } };
export const relInside = (base, target) => { const r = path.relative(base, target).split(path.sep).join('/'); return !r || r.startsWith('..') || path.isAbsolute(r) ? null : r; };
export const shaOf = (cwd, ref) => runGit(cwd, ['rev-parse', ref]).stdout.trim();
export const headBranchOf = (cwd) => runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
export const taskAttemptRefs = (cwd, change, taskId) => runGit(cwd, ['for-each-ref', '--format=%(refname:short)', `refs/heads/task/${change}/`]).stdout
  .split('\n').map((l) => l.trim()).filter((r) => r === `task/${change}/${taskId}` || r.startsWith(`task/${change}/${taskId}-a`))
  .sort((a, b) => Number(a.match(/-a(\d+)$/)?.[1] ?? 1) - Number(b.match(/-a(\d+)$/)?.[1] ?? 1));

export function changeDirOf(arg, { allowBranchOnly = false, cwd = process.cwd() } = {}) {
  const [raw, dir] = [arg || '.', path.resolve(cwd, arg || '.')];
  if (fs.existsSync(path.join(dir, 'tasks.md'))) return dir;
  const root = repoTopLevel(cwd);
  if (root) {
    const [changeName, primary, rel] = [path.basename(dir), primaryWorktree(root), relInside(root, dir)];
    const intWt = worktreeForBranch(root, `integration/${changeName}`);
    for (const c of [primary && !path.isAbsolute(raw) ? path.resolve(primary, raw) : null, primary && rel ? path.join(primary, rel) : null, intWt ? path.join(intWt, rel || path.join('openspec', 'changes', changeName)) : null].filter(Boolean)) {
      if (fs.existsSync(path.join(c, 'tasks.md'))) return realOrResolved(c);
    }
    if (allowBranchOnly && resolveCommit(root, `refs/heads/integration/${changeName}`) && runGit(root, ['cat-file', '-e', `integration/${changeName}:${(rel || `openspec/changes/${changeName}`).split(path.sep).join('/')}/tasks.md`]).status === 0) return dir;
  }
  fail(`no tasks.md in ${dir}`, 3);
}

const warnHydration = (h, quiet) => { if (!quiet && h?.attempted && !h.ok) console.error(`[pipeline-run] WARN hydration via ${h.tool} failed (exit=${h.status}): ${h.error || 'unknown error'}`); };
export const logHydration = (h) => { if (h) console.log(`hydration: attempted=${h.attempted}${h.tool ? ` tool=${h.tool} ok=${h.ok}` : ` reason=${h.skippedReason}`}`); };

function copyTsBuildInfoCaches(pRoot, wtReal) {
  let copied = 0;
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next']);
  const walk = (relDir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(relDir ? path.join(pRoot, relDir) : pRoot, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (skip.has(ent.name)) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(rel, depth + 1);
      else if (ent.isFile() && ent.name.endsWith('.tsbuildinfo')) {
        const dest = path.join(wtReal, rel);
        if (!fs.existsSync(dest)) {
          try { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(pRoot, rel), dest); copied += 1; } catch {}
        }
      }
    }
  };
  walk('', 0);
  return copied;
}

export function hydrateWorktree(wt, { allowSymlink = true } = {}) {
  const runCmd = (cmd, args, tool) => {
    const t0 = Date.now();
    const res = spawnSync(cmd, args, { cwd: wt, encoding: 'utf8', timeout: 120_000 });
    const ok = !res.error && res.status === 0;
    return { attempted: true, tool, ok, status: res.status ?? 1, durationMs: Date.now() - t0, ...(ok ? {} : { error: (res.error?.message || res.stderr || res.stdout || '').trim().slice(0, 240) }) };
  };
  const custom = loadHarnessConfig(wt)?.worktree?.hydrate;
  if (custom) return runCmd('/bin/bash', ['-c', custom], 'harness-hydrate');
  if (!fs.existsSync(path.join(wt, 'package.json'))) return { attempted: false, skippedReason: 'no-package-json' };
  if (fs.existsSync(path.join(wt, 'node_modules'))) return { attempted: false, skippedReason: 'already-present' };
  const lock = [['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile', '--prefer-offline']], ['package-lock.json', 'npm', ['ci', '--prefer-offline']], ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']], ['bun.lock', 'bun', ['install', '--frozen-lockfile']], ['bun.lockb', 'bun', ['install', '--frozen-lockfile']]].find(([f]) => fs.existsSync(path.join(wt, f)));
  if (allowSymlink && process.env.PIPELINE_HYDRATE_MODE !== 'install') {
    const [pRaw, wtReal] = [primaryWorktree(wt), realOrResolved(wt)];
    const pRoot = pRaw ? realOrResolved(pRaw) : null;
    if (pRoot && pRoot !== wtReal) {
      const pNm = path.join(pRoot, 'node_modules');
      let nmReady = false;
      try { nmReady = fs.statSync(pNm).isDirectory(); } catch {}
      const files = lock ? [lock[0], 'package.json'] : ['package.json'];
      if (nmReady && files.every((f) => { try { return fs.readFileSync(path.join(pRoot, f), 'utf8') === fs.readFileSync(path.join(wtReal, f), 'utf8'); } catch { return false; } })) {
        const t0 = Date.now();
        try {
          fs.symlinkSync(pNm, path.join(wtReal, 'node_modules'), 'dir');
          const gitCommon = commonGitDir(wtReal);
          let excludedInGitInfo = false;
          if (gitCommon) {
            const ex = path.join(gitCommon, 'info', 'exclude');
            try {
              let raw = ''; try { raw = fs.readFileSync(ex, 'utf8'); } catch {}
              if (!/^node_modules\r?$/m.test(raw)) { fs.mkdirSync(path.dirname(ex), { recursive: true }); fs.writeFileSync(ex, `${raw}${raw && !raw.endsWith('\n') ? '\n' : ''}node_modules\n`, 'utf8'); }
              excludedInGitInfo = true;
            } catch {}
          }
          const buildCachesCopied = copyTsBuildInfoCaches(pRoot, wtReal);
          return { attempted: true, tool: 'symlink', ok: true, durationMs: Date.now() - t0, excludedInGitInfo, ...(buildCachesCopied ? { buildCachesCopied } : {}) };
        } catch {}
      }
    }
  }
  return lock ? runCmd(lock[1], lock[2], lock[1]) : { attempted: false, skippedReason: 'no-lockfile' };
}

export function installHooks(targets, replaceHooks, { quiet = false } = {}) {
  let failed = false;
  const errors = [];
  const reportErr = (m) => { if (quiet) errors.push(m); else console.error(m); failed = true; };
  const resolvedHooks = path.resolve(HOOKS_DIR);
  for (const target of targets) {
    const failTarget = (m) => (quiet ? { ok: false, error: m, code: 3 } : fail(m, 3));
    if (!fs.existsSync(target)) return failTarget(`no worktree at ${target}`);
    if (runGit(target, ['rev-parse', '--is-inside-work-tree']).status !== 0) return failTarget(`not a git worktree: ${target}`);
    const displaced = [];
    const current = gitMaybe(target, ['config', '--get', 'core.hooksPath']) || '';
    if (current && path.resolve(target, current) !== resolvedHooks) displaced.push(`core.hooksPath=${current}`);
    const cDir = gitMaybe(target, ['rev-parse', '--git-common-dir']);
    if (cDir) {
      const dir = path.resolve(target, cDir, 'hooks');
      for (const name of (fs.existsSync(dir) ? fs.readdirSync(dir) : []).sort()) {
        if (name.endsWith('.sample')) continue;
        const file = path.join(dir, name);
        try { const st = fs.statSync(file); if (st.isFile() && (st.mode & 0o111)) displaced.push(file); } catch {}
      }
    }
    if (displaced.length && !replaceHooks) {
      reportErr(`${displaced.map((i) => `displaced: ${i}`).join('\n')}\n[pipeline-run] ${target} already has hooks this install would displace: ${displaced.join(', ')}; re-run with --replace-hooks after confirming replacing them is intended`);
      continue;
    }
    const steps = [
      ...(gitMaybe(target, ['config', '--get', 'extensions.worktreeConfig']) === 'true' ? [] : [[['config', 'extensions.worktreeConfig', 'true'], 'enable worktreeConfig']]),
      ...(current && path.resolve(target, current) === resolvedHooks ? [] : [[['config', '--worktree', 'core.hooksPath', HOOKS_DIR], 'set core.hooksPath']]),
    ];
    let targetFailed = false;
    for (const [gitArgs, label] of steps) {
      const r = runGit(target, gitArgs);
      if (r.status !== 0) { reportErr(`[pipeline-run] cannot ${label} in ${target}: ${r.stderr.trim()}`); targetFailed = true; break; }
    }
    if (!targetFailed && !quiet) { for (const i of displaced) console.log(`replaced: ${i}`); console.log(`hook installed: ${target}`); }
  }
  return { ok: !failed, error: errors.join('\n') };
}

export function hookWarnings(change, cwd = undefined) {
  return listWorktreesMaybe(cwd).flatMap((t) => {
    if (!t.branch || (t.branch !== `integration/${change}` && !t.branch.startsWith(`task/${change}/`))) return [];
    const val = gitMaybe(cwd, ['-C', t.path, 'config', '--get', 'core.hooksPath']) || '';
    return val && path.resolve(val) === path.resolve(HOOKS_DIR) ? [] : [`WARN ${t.branch} (${t.path}) has no author hook: run \`node ${path.join(HOME, 'pipeline-run.mjs')} install-hook ${t.path}\`, or its worker commits will exit 31`];
  });
}

const ensureBranch = (root, branch, base = 'HEAD') => { const r = runGit(root, ['branch', branch, base]); if (r.status !== 0) fail(`cannot create branch ${branch}: ${r.stderr.trim()}`, 1); };
const ensureBranchWorktree = (root, branch, wtRootArg, dirName, label) => {
  let wt = worktreeForBranch(root, branch);
  let created = false;
  if (!wt) {
    const wtRoot = wtRootArg ? path.resolve(wtRootArg) : path.join(primaryWorktree(root) || root, '.claude', 'worktrees');
    fs.mkdirSync(wtRoot, { recursive: true });
    wt = path.join(wtRoot, dirName);
    const add = runGit(root, ['worktree', 'add', wt, branch]);
    if (add.status !== 0) fail(`cannot create ${label} ${wt}: ${add.stderr.trim()}`, 1);
    created = true;
  }
  return { worktreePath: fs.realpathSync(wt), created };
};
const applyHooksAndHydrate = (wt, { replaceHooks, hydrate, errPrefix = 'install-hook failed', quiet = false }) => {
  const hr = installHooks([wt], replaceHooks, { quiet: true });
  if (!hr.ok) fail(`${errPrefix}:\n${hr.error}`, hr.code ?? 1);
  const h = hydrate ? hydrateWorktree(wt) : null;
  warnHydration(h, quiet);
  return h;
};

export function ensureIntegrationCheckout({ dir, root, worktreeRoot = null, hydrate = false, replaceHooks = false, quiet = false }) {
  const [change, branch] = [path.basename(dir), `integration/${path.basename(dir)}`];
  const createdBranch = !resolveCommit(root, `refs/heads/${branch}`);
  if (createdBranch) ensureBranch(root, branch, 'HEAD');
  const { worktreePath, created: createdWorktree } = ensureBranchWorktree(root, branch, worktreeRoot, `integration-${change}`, 'integration worktree');
  const hydration = applyHooksAndHydrate(worktreePath, { replaceHooks, hydrate, errPrefix: `install-hook failed on ${worktreePath}`, quiet });
  return { ok: true, change, branch, worktree: worktreePath, createdBranch, createdWorktree, ...(hydration ? { hydration } : {}) };
}

export async function prepareAuthor(argv, { quiet = false } = {}) {
  const parsed = parseOrFail({ repo: 'value', schema: 'value', scaffold: 'boolean', capability: 'value', hydrate: 'boolean', base: 'value', json: 'boolean' }, argv);
  if (parsed.positional.length !== 1) fail('prepare-author needs <change-dir>');
  const schema = parsed.options.schema || 'paseo-pipeline';
  if (!['paseo-pipeline', 'paseo-tier2', 'paseo-pipeline-v2'].includes(schema)) fail(`prepare-author --schema must be paseo-pipeline, paseo-tier2 or paseo-pipeline-v2, got "${schema}"`);
  const [dir, change] = [path.resolve(parsed.positional[0]), path.basename(path.resolve(parsed.positional[0]))];
  const root = repoTopLevel(parsed.options.repo ? path.resolve(parsed.options.repo) : existingAncestor(dir));
  if (!root) fail('prepare-author must run inside a git repository', 3);

  fs.mkdirSync(dir, { recursive: true });
  const openspecYaml = path.join(dir, '.openspec.yaml');
  if (!fs.existsSync(openspecYaml)) fs.writeFileSync(openspecYaml, `schema: ${schema}\ncreated: ${new Date().toISOString().slice(0, 10)}\n`);

  const [head, branch, dirtyCount, baseCand] = [shaOf(root, 'HEAD'), headBranchOf(root) || 'DETACHED', porcelainRaw(root).split('\n').filter(Boolean).length, parsed.options.base || defaultBranchOf(root) || null];
  const revCounts = (l, r) => {
    const res = runGit(root, ['rev-list', '--left-right', '--count', `${l}...${r}`]);
    if (res.status !== 0) return null;
    const [behind, ahead] = res.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10));
    return Number.isInteger(behind) && Number.isInteger(ahead) ? { behind, ahead } : null;
  };
  const drift = { base: baseCand, headVsBase: baseCand ? revCounts(baseCand, 'HEAD') : null, originVsBase: baseCand && resolveCommit(root, `refs/remotes/origin/${baseCand}`) ? revCounts(baseCand, `origin/${baseCand}`) : null };
  const hydration = parsed.options.hydrate ? hydrateWorktree(root) : null;
  warnHydration(hydration, quiet);

  let repoMapPath = null;
  try {
    const rm = (await import('./code-context.mjs')).generateRepoMap(root);
    if (rm?.markdown) { repoMapPath = path.join(root, 'openspec', 'repo-map.md'); fs.mkdirSync(path.dirname(repoMapPath), { recursive: true }); fs.writeFileSync(repoMapPath, rm.markdown, 'utf8'); }
  } catch {}

  const [{ runPreflight }, { runNamespace }, { findStaleChanges, scanScenarios }] = await Promise.all([import('../preflight.mjs'), import('../namespace.mjs'), import('./spec-scan.mjs')]);
  const [preflightRes, namespaceRes] = [runPreflight([root, '--json'], { quiet: true }), runNamespace([dir, '--json'], { quiet: true })];
  const proposalText = fs.existsSync(path.join(dir, 'proposal.md')) ? fs.readFileSync(path.join(dir, 'proposal.md'), 'utf8') : '';
  const secCount = (h, p) => (proposalText.split(h)[1]?.split(/^##\s+/m)[0]?.match(p) || []).length;
  const ruleCount = secCount(/^##\s+What Changes\s*$/m, /^\s*[-*]\s+R\d+\b/gm);
  const [specsDir, specFiles] = [path.join(dir, 'specs'), walkFiles(path.join(dir, 'specs'), { match: (n) => n === 'spec.md' })];
  const capabilityCount = Math.max(secCount(/^##\s+Capabilities\s*$/m, /^\s*[-*]\s+`/gm), new Set(specFiles.filter((f) => f !== 'spec.md').map((f) => f.split('/')[0])).size);
  const stale = findStaleChanges(root, change);
  const splitReasons = [...(ruleCount > 10 ? [`rules=${ruleCount}>10`] : []), ...(capabilityCount > 2 ? [`capabilities=${capabilityCount}>2`] : [])];
  const splitRecommended = splitReasons.length > 0;
  const driftLine = [drift.headVsBase && `HEAD vs ${drift.base}: ahead=${drift.headVsBase.ahead}, behind=${drift.headVsBase.behind}`, drift.originVsBase && `${drift.base} vs origin/${drift.base}: local_only=${drift.originVsBase.behind}, origin_ahead=${drift.originVsBase.ahead}`].filter(Boolean).join('; ') || 'none';
  const preflightSummary = preflightRes.data ? `ok=${preflightRes.status === 0} findings=${preflightRes.data.findings?.length ?? 0}` : `exit=${preflightRes.status}`;
  const nsSummary = namespaceRes.data?.scenarios?.length ? namespaceRes.data.scenarios.slice(0, 12).map((s) => `SCEN-${s.prefix}(next=${s.next})`).join(', ') : 'none';

  const scaffolded = [];
  let suggestedScenarios = [];
  const capSlug = String(parsed.options.capability || change).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'core';
  if (parsed.options.scaffold && schema === 'paseo-tier2') {
    const aw = capSlug.split('-').map((w) => w.replace(/[^a-z]/g, '')).filter(Boolean);
    let prefix = aw.length >= 3 ? aw.slice(0, 4).map((w) => w[0]).join('').toUpperCase() : aw.length === 2 ? `${aw[0].slice(0, 2)}${aw[1].slice(0, 2)}`.toUpperCase() : (aw[0] || capSlug.replace(/[^a-z]/g, '') || 'CAP').slice(0, 4).toUpperCase();
    if (prefix.length < 2) prefix = `${prefix}X`.slice(0, 3);
    const existing = (namespaceRes.data?.scenarios || []).find((i) => i.prefix === prefix);
    const nsNext = existing ? Math.max(1, Number(existing.next) || (Number(existing.max) + 1)) : 1;
    let localMax = 0;
    const scanT = (t) => { for (const f of scanScenarios(t)) { const m = /^SCEN-(.*)-(\d+)$/.exec(f.id); if (m && m[1] === prefix) localMax = Math.max(localMax, Number.parseInt(m[2], 10)); } for (const m of String(t || '').matchAll(/\bSCEN-([A-Z0-9-]+)-(\d+)\b/g)) if (m[1] === prefix) localMax = Math.max(localMax, Number.parseInt(m[2], 10)); };
    for (const rel of specFiles) try { scanT(fs.readFileSync(path.join(specsDir, rel), 'utf8')); } catch {}
    try { if (fs.existsSync(path.join(dir, 'tasks.md'))) scanT(fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8')); } catch {}
    const [s1, s2] = [Math.max(nsNext, localMax + 1), Math.max(nsNext, localMax + 1) + 1].map((n) => `SCEN-${prefix}-${String(n).padStart(2, '0')}`);
    suggestedScenarios = [s1, s2];
    const writeTpl = (tpl, dest, pairs) => { let t = fs.readFileSync(path.join(HOME, 'openspec-schema-tier2', 'templates', tpl), 'utf8'); for (const [p, r] of pairs) t = t.replace(p, r); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, t); };
    const specTarget = path.join(specsDir, capSlug, 'spec.md');
    if (!fs.existsSync(specTarget) && (parsed.options.capability || !specFiles.length)) { writeTpl('spec.md', specTarget, [[/SCEN-<CAP>-01/g, s1], [/SCEN-<CAP>-02/g, s2]]); scaffolded.push(path.relative(dir, specTarget).split(path.sep).join('/')); }
    const tasksTarget = path.join(dir, 'tasks.md');
    if (!fs.existsSync(tasksTarget)) { writeTpl('tasks.md', tasksTarget, [[/SCEN-CAP-01/g, s1], [/SCEN-CAP-02/g, s2]]); scaffolded.push('tasks.md'); }
  }

  const stage0Block = [
    '<!-- STAGE0:START -->', `- Generated: ${new Date().toISOString()} | Change: \`${change}\` | Branch: \`${branch}\` | HEAD: \`${head.slice(0, 12)}\` | Dirty: ${dirtyCount}`,
    `- Drift: ${driftLine}`, `- Preflight: ${preflightSummary}${hydration ? ` | Hydration: ${hydration.ok ? 'ok' : hydration.skippedReason || `exit=${hydration.status}`}` : ''}`,
    `- Namespace prefixes: ${nsSummary}`, `- Entropy check: rules=${ruleCount}/10, capabilities=${capabilityCount}/2 (${splitRecommended ? `SPLIT_RECOMMENDED: ${splitReasons.join(', ')}` : 'ok'})`,
    ...(stale.count > 0 ? [`- Workspace changes: ${stale.count} other unarchived directory(s)${stale.advisory ? ' (ARCHIVE_RECOMMENDED)' : ''}`] : []), '<!-- STAGE0:END -->',
  ].join('\n');
  const factsPath = path.join(dir, 'baseline-facts.md');
  let body = '## Verified Code Facts (Stage 1 — chanpin)\n\n<!-- Append objective path:line facts, real shapes/constraints, and capability gaps only. Keep total file <= 15KB. -->\n\n## Affected Existing Tests\n\n## Capability Gaps & Open Decisions';
  if (fs.existsSync(factsPath)) {
    const ex = fs.readFileSync(factsPath, 'utf8');
    const idx = ex.indexOf('<!-- STAGE0:END -->');
    const tail = idx !== -1 ? ex.slice(idx + 19).trim() : ex.replace(/^#\s+Baseline Facts\s*\r?\n+/i, '').trim();
    if (tail) body = tail;
  }
  fs.writeFileSync(factsPath, `# Baseline Facts\n\n${stage0Block}\n\n${body}\n`);

  const nextCommands = schema === 'paseo-tier2' ? [`openspec validate ${change} --strict`, `node "$PIPELINE_HOME/pipeline-run.mjs" tier2-verify ${baseCand || 'main'} --change-dir openspec/changes/${change}`, `node "$PIPELINE_HOME/pipeline-run.mjs" brief tier2 --change ${change} --repo . --task T-01`] : [];
  const payload = {
    change, changeDir: dir, schema, repo: root, head, branch, dirtyCount, drift, ...(hydration ? { hydration } : {}),
    preflight: { exit: preflightRes.status, ...(preflightRes.data ? { findings: preflightRes.data.findings?.length ?? 0 } : {}) },
    namespace: { exit: namespaceRes.status, prefixes: namespaceRes.data?.scenarios?.length ?? 0 }, baselineFactsPath: factsPath,
    ...(repoMapPath ? { repoMapPath } : {}), ...(scaffolded.length ? { scaffolded } : {}), ...(suggestedScenarios.length ? { suggestedScenarios } : {}),
    ...(nextCommands.length ? { nextCommands } : {}), splitRecommended, splitReasons, staleChanges: stale.names, ...(stale.advisory ? { staleAdvisory: stale.advisory } : {}),
    ...(schema === 'paseo-pipeline' && !branch.startsWith('author/') ? { worktreeNote: 'If dispatching hanlin in a separate branch-off worktree, pass/sync baseline-facts.md and remove untracked Stage 0 seeds from the default branch before CP-1 --ff-only merge.' } : {}),
  };
  if (!quiet) emitOut(parsed.options.json, payload, () => {
    console.log(`[prepare-author] ${change} (${schema}) @ ${head.slice(0, 7)} (${branch}, dirty=${dirtyCount})\n- baseline-facts: ${factsPath}`);
    if (scaffolded.length) console.log(`- scaffolded: ${scaffolded.join(', ')} (suggested: ${suggestedScenarios.join(', ')})`);
    console.log(`- drift: ${driftLine}\n- preflight: ${preflightSummary} | namespace prefixes: ${nsSummary}`);
    if (stale.advisory) console.log(`ADVISE ${stale.advisory}`);
    if (splitRecommended) console.log(`SPLIT_RECOMMENDED: ${splitReasons.join(', ')}`);
    if (nextCommands.length) console.log(`Next commands:\n${nextCommands.map((l) => `  ${l}`).join('\n')}`);
    if (payload.worktreeNote) console.log(`- note: ${payload.worktreeNote}`);
  });
  return { status: 0, data: payload };
}

export async function prepareTask(argv, { cwd = process.cwd(), quiet = false } = {}) {
  const parsed = parseOrFail({ 'worktree-root': 'value', 'workspace-dir': 'value', hydrate: 'boolean', 'ensure-integration': 'boolean', json: 'boolean', 'replace-hooks': 'boolean', 'new-attempt': 'boolean', 'allow-attempt-over': 'boolean' }, argv);
  if (parsed.positional.length !== 2) fail('prepare-task needs <change-dir> <task-id>');
  const [dir, taskId] = [changeDirOf(parsed.positional[0], { cwd }), parsed.positional[1]];
  const change = path.basename(dir);
  const [{ parseTasks, isTestPath }, { readTasksMarkdown }, { recommendedWorkerRole }, { runBrief }] = await Promise.all([import('./tasks.mjs'), import('./tasks-source.mjs'), import('./roles.mjs'), import('../brief.mjs')]);
  const task = parseTasks(readTasksMarkdown(dir, change).markdown).tasks.find((i) => i.id === taskId);
  if (!task) fail(`unknown task ${taskId} in ${dir}`, 3);
  const root = repoTopLevel(dir);
  if (!root) fail('prepare-task must run inside a git repository', 3);
  if (parsed.options['ensure-integration']) ensureIntegrationCheckout({ dir, root, worktreeRoot: parsed.options['worktree-root'] || null, hydrate: Boolean(parsed.options.hydrate), replaceHooks: Boolean(parsed.options['replace-hooks']), quiet });

  const baseBranch = resolveCommit(root, `refs/heads/integration/${change}`) ? `integration/${change}` : 'HEAD';
  const refs = taskAttemptRefs(root, change, taskId);
  let branch = refs.at(-1) ?? `task/${change}/${taskId}`;
  if (parsed.options['new-attempt'] && refs.length) {
    const nextAttempt = Math.max(...refs.map((r) => Number(r.match(/-a(\d+)$/)?.[1] ?? 1))) + 1;
    if (nextAttempt > 3 && !parsed.options['allow-attempt-over']) fail(`${taskId} attempt -a${nextAttempt} exceeds retry cap 3; record human approval and pass --allow-attempt-over`, 37);
    branch = `task/${change}/${taskId}-a${nextAttempt}`;
    ensureBranch(root, branch, baseBranch);
  } else if (!refs.length) ensureBranch(root, branch, baseBranch);

  let worktreePath;
  if (parsed.options['workspace-dir']) {
    worktreePath = path.resolve(cwd, parsed.options['workspace-dir']);
    if (!fs.existsSync(worktreePath)) fail(`no workspace directory at ${worktreePath}`, 3);
    if (runGit(worktreePath, ['rev-parse', '--is-inside-work-tree']).status !== 0) fail(`workspace is not a git worktree: ${worktreePath}`, 3);
    if (commonGitDir(worktreePath) !== commonGitDir(root)) fail(`workspace ${worktreePath} belongs to a different git repository`, 2);
    worktreePath = fs.realpathSync(worktreePath);
    if (headBranchOf(worktreePath) !== branch) {
      if (filterDirtyPorcelain(porcelainRaw(worktreePath)).realDirtyLines.length > 0) fail(`workspace ${worktreePath} has uncommitted changes on ${headBranchOf(worktreePath) || 'HEAD'}`, 3);
      const sw = runGit(worktreePath, ['checkout', branch]);
      if (sw.status !== 0) fail(`cannot attach ${worktreePath} to ${branch}: ${sw.stderr.trim()}`, 1);
    }
  } else worktreePath = ensureBranchWorktree(root, branch, parsed.options['worktree-root'] || null, `task-${change}-${taskId}${branch.match(/-a\d+$/)?.[0] ?? ''}`, 'worktree').worktreePath;

  const hydration = applyHooksAndHydrate(worktreePath, { replaceHooks: Boolean(parsed.options['replace-hooks']), hydrate: Boolean(parsed.options.hydrate), quiet });
  const commits = runGit(worktreePath, ['log', '--format=%H%x00%(trailers:key=Pipeline-Role,valueonly,separator=%x1d)%x00%(trailers:key=Pipeline-Author,valueonly,separator=%x1d)', '--no-merges', `${baseBranch}..${branch}`]);
  const immutableSet = new Set();
  const ceshiAuthorSet = new Set();
  let hasCeshi = false;
  if (commits.status === 0) {
    for (const line of commits.stdout.split(/\r?\n/).filter(Boolean)) {
      const [sha, cRoleRaw, cAuthorRaw] = line.split('\0');
      const cRole = String(cRoleRaw || '').split('\x1d')[0]?.trim().toLowerCase();
      if (cRole === 'ceshi') {
        hasCeshi = true;
        for (const a of String(cAuthorRaw || '').split('\x1d').map((s) => s.trim()).filter(Boolean)) ceshiAuthorSet.add(a);
        for (const f of commitFilesZ(worktreePath, sha) || []) immutableSet.add(f.replace(/\\/g, '/'));
      }
    }
  }
  const briefKind = task.review === 'strict' && !hasCeshi ? 'tester' : 'worker';
  const role = briefKind === 'tester' ? 'ceshi' : recommendedWorkerRole(task);
  const testScopes = task.scope.filter(isTestPath);
  const guardPath = writeTaskGuard(gitDirOf(worktreePath), {
    change, taskId, role, readOnly: false,
    scopes: briefKind === 'tester' && testScopes.length ? testScopes : task.scope,
    immutablePaths: briefKind === 'tester' ? [] : [...immutableSet].sort(),
    ...(ceshiAuthorSet.size ? { ceshiAuthors: [...ceshiAuthorSet].sort() } : {}),
  });
  const briefRes = await runBrief([briefKind, '--change', change, '--repo', root, '--task', taskId, '--json'], { cwd: root, quiet: true });
  if (briefRes.status !== 0) fail(`brief failed:\n${briefRes.stderr}`, briefRes.status);
  const suffix = branch.slice(`task/${change}/`.length);
  const titleFull = `[Pipeline] ${role} ${suffix} ${change}`;
  const out = { change, task: taskId, branch, base: baseBranch, worktree: worktreePath, role, briefKind, title: titleFull.length <= 60 ? titleFull : `[Pipeline] ${role} ${suffix}`, labels: { 'pipeline.change': change }, prompt: briefRes.data.prompt, ...(guardPath ? { guardPath } : {}), ...(hydration ? { hydration } : {}) };
  if (!quiet) emitOut(parsed.options.json, out, () => { console.log(`prepared ${taskId}: branch=${branch} worktree=${worktreePath} role=${role} briefKind=${briefKind}`); logHydration(hydration); console.log(`title="${out.title}" label=pipeline.change=${change}`); });
  return { status: 0, data: out };
}
