#!/usr/bin/env node
// Read-only namespace snapshot: SCEN prefixes in use across baseline/other changes and delta overlaps.
import fs from 'node:fs';
import path from 'node:path';
import { isMain, emitOut } from './lib/cli.mjs';
import { repoTopLevel } from './lib/git.mjs';
import { existingAncestor } from './lib/paths.mjs';
import { loadSpecTree, scanScenarios, scanRequirements, capabilityOf } from './lib/spec-scan.mjs';

const ID_RE = /^SCEN-(.*)-(\d+)$/;
const ACTIVE_SECTIONS = new Set(['ADDED', 'MODIFIED', 'REMOVED', 'RENAMED']);

export function runNamespace(args = process.argv.slice(2), { quiet = false } = {}) {
  const json = args.includes('--json');
  const positional = args.filter((a) => !a.startsWith('--'));
  const fail = (msg, code = 2) => { if (!quiet) console.error(msg); return { status: code, data: null, stderr: msg }; };
  if (positional.length !== 1 || args.some((a) => a.startsWith('--') && a !== '--json')) return fail('Usage: namespace.mjs <change-dir> [--json]');

  const changeDir = path.resolve(positional[0]);
  const changeName = path.basename(changeDir);
  const repoRoot = repoTopLevel(existingAncestor(changeDir));
  if (!repoRoot) return fail(`namespace: ${positional[0]} is not inside a git repository`);

  const { baseline, others, problems } = loadSpecTree({ repoRoot, changeDir, excludeName: fs.existsSync(changeDir) ? null : changeName });
  const sources = [
    ...baseline.map((s) => ({ kind: 'baseline', name: 'baseline', file: s.file, text: s.text })),
    ...others.map((s) => ({ kind: 'change', name: s.change, file: s.file, text: s.text })),
  ];
  const [prefixes, unparsed] = [new Map(), []];
  for (const { kind, name, file, text } of sources) {
    const rel = path.relative(repoRoot, file).split(path.sep).join('/');
    for (const found of scanScenarios(text)) {
      const m = ID_RE.exec(found.id);
      if (!m?.[1]) { unparsed.push({ id: found.id, file: rel }); continue; }
      const [, prefix, numStr] = m;
      const entry = prefixes.get(prefix) ?? prefixes.set(prefix, { prefix, max: 0, occurrences: 0, sources: new Map(), scens: new Set() }).get(prefix);
      entry.max = Math.max(entry.max, Number.parseInt(numStr, 10));
      entry.occurrences += 1;
      entry.scens.add(found.id);
      const key = `${kind}:${name}`;
      (entry.sources.get(key) ?? entry.sources.set(key, { kind, name, ids: new Set() }).get(key)).ids.add(found.id);
    }
  }
  const scenarios = [...prefixes.values()].map((e) => ({
    prefix: e.prefix, max: e.max, next: e.max + 1, occurrences: e.occurrences,
    sources: [...e.sources.values()].map((s) => ({ kind: s.kind, name: s.name, ids: [...s.ids].sort() }))
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'baseline' ? -1 : 1)),
    ids: [...e.scens].sort(),
  })).sort((a, b) => a.prefix.localeCompare(b.prefix));

  const requirements = [];
  for (const { change, file, text } of others) {
    const rel = path.relative(repoRoot, file).split(path.sep).join('/');
    const capability = capabilityOf(path.join(repoRoot, 'openspec', 'changes', change, 'specs'), file);
    for (const f of scanRequirements(text)) if (ACTIVE_SECTIONS.has(f.section)) requirements.push({ change, capability, section: f.section, name: f.name, file: rel });
  }
  const byCap = new Map();
  for (const e of requirements) (byCap.get(e.capability) ?? byCap.set(e.capability, []).get(e.capability)).push(e);
  const capabilities = [...byCap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([capability, entries]) => {
    const changes = new Map();
    for (const e of entries.sort((a, b) => a.change.localeCompare(b.change) || a.section.localeCompare(b.section) || a.name.localeCompare(b.name))) {
      const ch = changes.get(e.change) ?? changes.set(e.change, { change: e.change, sections: { ADDED: [], MODIFIED: [], REMOVED: [], RENAMED: [] } }).get(e.change);
      ch.sections[e.section].push(e.name);
    }
    return { capability, changes: [...changes.values()] };
  });

  const data = { change: changeName, changeDir, scenarios, unparsed, unreadable: problems.map((p) => ({ file: p.path, reason: p.reason })), capabilities };
  if (!quiet) {
    emitOut(json, data, () => {
      const lines = [`[namespace] ${changeName}`, `repo=${repoRoot}`, `sources=${sources.length} spec files (baseline + other unarchived changes)`, '', `SCEN prefixes in use (${scenarios.length}):`,
        ...scenarios.map((e) => `  SCEN-${e.prefix}  max=${e.max} next=${e.next} ids=${e.occurrences}  ${e.sources.map((s) => `${s.name}(${s.ids.length})`).join(', ')}`)];
      if (problems.length) lines.push('', `Unreadable spec files or directories (${problems.length}, NOT scanned; free-range numbers may be incomplete):`, ...[...problems].sort((a, b) => a.path.localeCompare(b.path)).map((e) => `  ${e.path}: ${e.reason}`));
      if (unparsed.length) {
        const byFile = new Map();
        for (const e of unparsed) (byFile.get(e.file) ?? byFile.set(e.file, []).get(e.file)).push(e.id);
        lines.push('', `Unparsed scenario ids (${unparsed.length}, not SCEN-<PREFIX>-<number>; listed only, never counted as a free-range source):`,
          ...[...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([f, ids]) => `  ${f}: ${ids.join(', ')}`));
      }
      lines.push('', `Requirement headings other changes add/modify/remove (${requirements.length}):`,
        ...capabilities.map((e) => `  ${e.capability}: ${e.changes.map((c) => `${c.change} [${Object.entries(c.sections).filter(([, n]) => n.length).map(([s, n]) => `${s}: ${n.join('; ')}`).join(' | ')}]`).join(' | ')}`));
      console.log(lines.join('\n'));
    });
  }
  return { status: problems.length ? 1 : 0, data, stderr: '' };
}

if (isMain(import.meta.url)) process.exit(runNamespace().status);
