// Shared worktree hydration and lean paseo-tier2 contract scaffold helpers.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseOptions, emitOut } from './cli.mjs';
import { runGit, primaryWorktree, commonGitDir, repoTopLevel, defaultBranchOf, porcelainRaw } from './git.mjs';
import { realOrResolved, existingAncestor, walkFiles } from './paths.mjs';
import { loadHarnessConfig } from './harness-config.mjs';

export const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export class CliFail extends Error { constructor(m, code = 2) { super(m); this.code = code; } }
export const fail = (m, code = 2) => { throw new CliFail(m, code); };
export const parseOrFail = (schema, argv) => { try { return parseOptions(argv, schema); } catch (e) { fail(e.message, 2); } };
export const relInside = (base, target) => { const r = path.relative(base, target).split(path.sep).join('/'); return !r || r.startsWith('..') || path.isAbsolute(r) ? null : r; };
export const shaOf = (cwd, ref) => runGit(cwd, ['rev-parse', ref]).stdout.trim();
export const headBranchOf = (cwd) => runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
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

export async function prepareAuthor(argv, { quiet = false } = {}) {
  const parsed = parseOrFail({ repo: 'value', schema: 'value', scaffold: 'boolean', capability: 'value', hydrate: 'boolean', base: 'value', json: 'boolean' }, argv);
  if (parsed.positional.length !== 1) fail('prepare-author needs <change-dir>');
  const schema = parsed.options.schema || 'paseo-tier2';
  if (schema !== 'paseo-tier2') fail(`prepare-author only supports lean schema "paseo-tier2", got "${schema}"`);
  const [dir, change] = [path.resolve(parsed.positional[0]), path.basename(path.resolve(parsed.positional[0]))];
  const root = repoTopLevel(parsed.options.repo ? path.resolve(parsed.options.repo) : existingAncestor(dir));
  if (!root) fail('prepare-author must run inside a git repository', 3);

  fs.mkdirSync(dir, { recursive: true });
  const openspecYaml = path.join(dir, '.openspec.yaml');
  if (!fs.existsSync(openspecYaml)) fs.writeFileSync(openspecYaml, `schema: ${schema}\ncreated: ${new Date().toISOString().slice(0, 10)}\n`);

  const [head, branch, dirtyCount, baseCand] = [shaOf(root, 'HEAD'), headBranchOf(root) || 'DETACHED', porcelainRaw(root).split('\n').filter(Boolean).length, parsed.options.base || defaultBranchOf(root) || 'main'];
  const hydration = parsed.options.hydrate ? hydrateWorktree(root) : null;
  let repoMapPath = null;
  try {
    const rm = (await import('./code-context.mjs')).generateRepoMap(root);
    if (rm?.markdown) { repoMapPath = path.join(root, 'openspec', 'repo-map.md'); fs.mkdirSync(path.dirname(repoMapPath), { recursive: true }); fs.writeFileSync(repoMapPath, rm.markdown, 'utf8'); }
  } catch {}

  const scaffolded = [];
  if (parsed.options.scaffold) {
    const capSlug = String(parsed.options.capability || change).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'core';
    const aw = capSlug.split('-').map((w) => w.replace(/[^a-z]/g, '')).filter(Boolean);
    const prefix = (aw.length >= 2 ? aw.slice(0, 4).map((w) => w[0]).join('') : (aw[0] || 'CAP').slice(0, 4)).toUpperCase().padEnd(2, 'X');
    const [s1, s2] = [`SCEN-${prefix}-01`, `SCEN-${prefix}-02`];
    const writeTpl = (tpl, dest, pairs) => {
      let t = fs.readFileSync(path.join(HOME, 'openspec-schema-tier2', 'templates', tpl), 'utf8');
      for (const [p, r] of pairs) t = t.replace(p, r);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, t);
    };
    const specsDir = path.join(dir, 'specs');
    const specFiles = walkFiles(specsDir, { match: (n) => n === 'spec.md' });
    const specTarget = path.join(specsDir, capSlug, 'spec.md');
    if (!fs.existsSync(specTarget) && (parsed.options.capability || !specFiles.length)) {
      writeTpl('spec.md', specTarget, [[/SCEN-<CAP>-01/g, s1], [/SCEN-<CAP>-02/g, s2]]);
      scaffolded.push(path.relative(dir, specTarget).split(path.sep).join('/'));
    }
    const tasksTarget = path.join(dir, 'tasks.md');
    if (!fs.existsSync(tasksTarget)) {
      writeTpl('tasks.md', tasksTarget, [[/SCEN-CAP-01/g, s1], [/SCEN-CAP-02/g, s2]]);
      scaffolded.push('tasks.md');
    }
  }

  const factsPath = path.join(dir, 'baseline-facts.md');
  if (!fs.existsSync(factsPath)) {
    fs.writeFileSync(factsPath, `# Baseline Facts\n\n- Generated: ${new Date().toISOString()} | Change: \`${change}\` | Branch: \`${branch}\` | HEAD: \`${head.slice(0, 12)}\` | Dirty: ${dirtyCount}\n\n## Verified Code Facts\n\n## Affected Existing Tests\n`);
  }

  const payload = { change, changeDir: dir, schema, repo: root, head, branch, dirtyCount, base: baseCand, ...(hydration ? { hydration } : {}), baselineFactsPath: factsPath, ...(repoMapPath ? { repoMapPath } : {}), ...(scaffolded.length ? { scaffolded } : {}) };
  if (!quiet) emitOut(parsed.options.json, payload, () => {
    console.log(`[prepare-author] ${change} (${schema}) @ ${head.slice(0, 7)} (${branch}, dirty=${dirtyCount})\n- baseline-facts: ${factsPath}`);
    if (scaffolded.length) console.log(`- scaffolded: ${scaffolded.join(', ')}`);
  });
  return { status: 0, data: payload };
}
