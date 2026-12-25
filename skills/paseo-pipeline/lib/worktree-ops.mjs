// Shared worktree hydration and lean paseo-tier2 contract scaffold helpers.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseOptions, emitOut } from './cli.mjs';
import { runGit, primaryWorktree, commonGitDir, repoTopLevel, defaultBranchOf, porcelainRaw, ensureManagedGitHooks } from './git.mjs';
import { realOrResolved, existingAncestor, walkFiles } from './paths.mjs';
import { loadHarnessConfig } from './harness-config.mjs';
import { listExistingCapabilities, matchCapabilitiesForQuery, readProjectConstitution } from './openspec.mjs';

export const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export class CliFail extends Error { constructor(m, code = 2) { super(m); this.code = code; } }
export const fail = (m, code = 2) => { throw new CliFail(m, code); };
export const parseOrFail = (schema, argv) => { try { return parseOptions(argv, schema); } catch (e) { fail(e.message, 2); } };
export const relInside = (base, target) => { const r = path.relative(base, target).split(path.sep).join('/'); return !r || r.startsWith('..') || path.isAbsolute(r) ? null : r; };
export const shaOf = (cwd, ref) => runGit(cwd, ['rev-parse', ref]).stdout.trim();
export const headBranchOf = (cwd) => runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();

const CAPABILITY_SECTION_MAX_BYTES = 2400;

function truncateUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function renderExistingCapabilitiesSection(existingCapabilities, maxBytes = CAPABILITY_SECTION_MAX_BYTES, { matchedIds = new Set() } = {}) {
  const lines = ['## Existing Capabilities', ''];
  if (!existingCapabilities.length) return [...lines, '- None found under `openspec/specs/`.'];
  lines.push('Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.', '');
  const detailed = existingCapabilities.filter((c) => !matchedIds.size || matchedIds.has(c.id));
  const compactOnly = matchedIds.size ? existingCapabilities.filter((c) => !matchedIds.has(c.id)) : [];
  const compactLine = compactOnly.length ? `- All other IDs: ${compactOnly.map((c) => `\`${c.id}\``).join(', ')}` : '';
  const items = detailed.map((cap) => `- \`${cap.id}\` (${cap.relPath}): ${cap.purpose || '(no purpose summary)'}`);
  const reserveForCompact = compactLine ? Math.min(Buffer.byteLength(compactLine, 'utf8') + 1, Math.floor(maxBytes / 2)) : 0;
  let used = Buffer.byteLength(lines.join('\n'), 'utf8');
  for (let i = 0; i < items.length; i++) {
    const avail = maxBytes - reserveForCompact - used - 1;
    if (avail <= 0) break;
    const full = items[i];
    const fullBytes = Buffer.byteLength(full, 'utf8');
    if (fullBytes <= avail) {
      lines.push(full);
      used += 1 + fullBytes;
      continue;
    }
    const marker = i < items.length - 1 ? '... [truncated]' : '...';
    const textBudget = avail - Buffer.byteLength(marker, 'utf8');
    if (textBudget > 0) {
      const clipped = truncateUtf8Bytes(full, textBudget).replace(/\s+$/, '');
      const line = `${clipped}${marker}`;
      if (Buffer.byteLength(line, 'utf8') <= avail) lines.push(line);
    }
    break;
  }
  if (compactLine) {
    const avail = maxBytes - Buffer.byteLength(lines.join('\n'), 'utf8') - 1;
    if (avail > 8) {
      if (Buffer.byteLength(compactLine, 'utf8') <= avail) lines.push(compactLine);
      else lines.push(`${truncateUtf8Bytes(compactLine, avail - 3).replace(/[\s,`]+$/, '')}...`);
    }
  }
  if (Buffer.byteLength(lines.join('\n'), 'utf8') > maxBytes) {
    while (lines.length && Buffer.byteLength(lines.join('\n'), 'utf8') > maxBytes) {
      lines[lines.length - 1] = truncateUtf8Bytes(lines[lines.length - 1], Math.max(0, Buffer.byteLength(lines[lines.length - 1], 'utf8') - 1));
      if (!lines[lines.length - 1]) lines.pop();
    }
  }
  return lines;
}

function splitH2Sections(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const preamble = [];
  const sections = [];
  let fenceChar = null;
  let current = null;
  for (const line of lines) {
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) fenceChar = fenceChar ? (fence[1][0] === fenceChar ? null : fenceChar) : fence[1][0];
    const heading = !fenceChar && line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      current = { heading: heading[1], lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections };
}

function joinSections(preamble, sections) {
  const parts = [];
  const pre = preamble.join('\n').replace(/\s+$/, '');
  if (pre.trim()) parts.push(pre);
  for (const sec of sections) {
    const body = sec.lines.slice();
    while (body.length && body[body.length - 1].trim() === '') body.pop();
    parts.push(body.join('\n'));
  }
  return `${parts.join('\n\n')}\n`;
}

function upsertGeneratedBaselineSections(factsPath, { existingCapabilities, constitution, matchedIds }) {
  const { preamble, sections } = splitH2Sections(fs.readFileSync(factsPath, 'utf8'));
  const capLines = renderExistingCapabilitiesSection(existingCapabilities, CAPABILITY_SECTION_MAX_BYTES, { matchedIds });
  const capIdx = sections.findIndex((s) => s.heading === 'Existing Capabilities');
  if (capIdx >= 0) sections[capIdx] = { heading: 'Existing Capabilities', lines: capLines };
  else sections.unshift({ heading: 'Existing Capabilities', lines: capLines });
  const conIdx = sections.findIndex((s) => s.heading === 'Project Domain Constitution');
  if (constitution) {
    const conLines = ['## Project Domain Constitution', '', ...constitution.split('\n')];
    if (conIdx >= 0) sections[conIdx] = { heading: 'Project Domain Constitution', lines: conLines };
    else sections.push({ heading: 'Project Domain Constitution', lines: conLines });
  } else if (conIdx >= 0) {
    sections.splice(conIdx, 1);
  }
  fs.writeFileSync(factsPath, joinSections(preamble, sections));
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
          return { attempted: true, tool: 'symlink', ok: true, durationMs: Date.now() - t0, excludedInGitInfo };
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
  const repoArg = parsed.options.repo ? realOrResolved(path.resolve(parsed.options.repo)) : null;
  const resolvedDir = path.resolve(repoArg || process.cwd(), parsed.positional[0]);
  const [dir, change] = [realOrResolved(resolvedDir), path.basename(resolvedDir)];
  const root = repoTopLevel(repoArg || existingAncestor(dir));
  if (!root) fail('prepare-author must run inside a git repository', 3);

  fs.mkdirSync(dir, { recursive: true });
  const openspecYaml = path.join(dir, '.openspec.yaml');
  if (!fs.existsSync(openspecYaml)) fs.writeFileSync(openspecYaml, `schema: ${schema}\ncreated: ${new Date().toISOString().slice(0, 10)}\n`);

  const [head, branch, dirtyCount, baseCand] = [shaOf(root, 'HEAD'), headBranchOf(root) || 'DETACHED', porcelainRaw(root).split('\n').filter(Boolean).length, parsed.options.base || defaultBranchOf(root) || 'main'];
  const hydration = parsed.options.hydrate ? hydrateWorktree(root) : null;
  let repoMapPath = null;
  try {
    const rm = (await import('./code-context.mjs')).generateRepoMap(root);
    const cDir = commonGitDir(root);
    if (rm?.markdown && cDir) { repoMapPath = path.join(cDir, 'paseo-repo-map.md'); fs.mkdirSync(path.dirname(repoMapPath), { recursive: true }); fs.writeFileSync(repoMapPath, rm.markdown, 'utf8'); }
  } catch {}

  const existingCapabilities = listExistingCapabilities(root, { maxBytes: 0, query: change });
  const matchedCapabilities = matchCapabilitiesForQuery(existingCapabilities, change);
  const strongMatches = matchedCapabilities.filter((m) => m.score >= 6).map((m) => m.cap.id);
  const matchedIds = new Set(matchedCapabilities.slice(0, 6).map((m) => m.cap.id));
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
    const shouldSkipNewSpec = !parsed.options.capability && !specFiles.length && strongMatches.length > 0;
    if (!fs.existsSync(specTarget) && (parsed.options.capability || !specFiles.length) && !shouldSkipNewSpec) {
      writeTpl('spec.md', specTarget, [[/SCEN-<CAP>-01/g, s1], [/SCEN-<CAP>-02/g, s2]]);
      scaffolded.push(path.relative(dir, specTarget).split(path.sep).join('/'));
    }
    const tasksTarget = path.join(dir, 'tasks.md');
    if (!fs.existsSync(tasksTarget)) {
      writeTpl('tasks.md', tasksTarget, [[/SCEN-CAP-01/g, s1], [/SCEN-CAP-02/g, s2]]);
      scaffolded.push('tasks.md');
    }
  }

  const constitution = readProjectConstitution(root, 2000);
  const factsPath = path.join(dir, 'baseline-facts.md');
  if (!fs.existsSync(factsPath)) {
    const lines = [
      '# Baseline Facts',
      '',
      `- Generated: ${new Date().toISOString()} | Change: \`${change}\` | Branch: \`${branch}\` | HEAD: \`${head.slice(0, 12)}\` | Dirty: ${dirtyCount}`,
      '',
      ...renderExistingCapabilitiesSection(existingCapabilities, CAPABILITY_SECTION_MAX_BYTES, { matchedIds }),
      '',
      '## Verified Code Facts',
      '',
      '## Affected Existing Tests',
    ];
    if (constitution) lines.push('', '## Project Domain Constitution', '', constitution);
    fs.writeFileSync(factsPath, `${lines.join('\n')}\n`);
  } else {
    upsertGeneratedBaselineSections(factsPath, { existingCapabilities, constitution, matchedIds });
  }

  ensureManagedGitHooks(root);
  const payload = { change, changeDir: dir, schema, repo: root, head, branch, dirtyCount, base: baseCand, ...(hydration ? { hydration } : {}), baselineFactsPath: factsPath, existingCapabilities, ...(strongMatches.length ? { matchedCapabilities: strongMatches } : {}), hasConstitution: Boolean(constitution), ...(repoMapPath ? { repoMapPath } : {}), ...(scaffolded.length ? { scaffolded } : {}) };
  if (!quiet) emitOut(parsed.options.json, payload, () => {
    console.log(`[prepare-author] ${change} (${schema}) @ ${head.slice(0, 7)} (${branch}, dirty=${dirtyCount})\n- baseline-facts: ${factsPath}`);
    if (strongMatches.length && !parsed.options.capability) console.log(`- reuse hint: strong matching existing capability detected (${strongMatches.join(', ')}); skipped creating new specs/${change}/spec.md — evolve via MODIFIED/REMOVED instead.`);
    if (scaffolded.length) console.log(`- scaffolded: ${scaffolded.join(', ')}`);
  });
  return { status: 0, data: payload };
}
