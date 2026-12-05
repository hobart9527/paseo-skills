#!/usr/bin/env node
// Read-only namespace snapshot: SCEN prefixes in use across baseline/other changes and delta overlaps.
import fs from 'node:fs';
import path from 'node:path';
import { repoTopLevel } from './lib/git.mjs';
import { existingAncestor } from './lib/paths.mjs';
import { loadSpecTree, scanScenarios, scanRequirements, capabilityOf } from './lib/spec-scan.mjs';

const args = process.argv.slice(2);
const json = args.includes('--json');
const positional = args.filter((arg) => !arg.startsWith('--'));
const changeArg = positional[0];
if (!changeArg || positional.length > 1 || args.some((a) => a.startsWith('--') && a !== '--json')) {
  console.error('Usage: namespace.mjs <change-dir> [--json]');
  process.exit(2);
}
const changeDir = path.resolve(changeArg);
const changeName = path.basename(changeDir);
const repoRoot = repoTopLevel(existingAncestor(changeDir));
if (!repoRoot) {
  console.error(`namespace: ${changeArg} is not inside a git repository`);
  process.exit(2);
}

const excludeName = fs.existsSync(changeDir) ? null : changeName;
const { baseline, others, problems } = loadSpecTree({ repoRoot, changeDir, excludeName });
const sources = [
  ...baseline.map((s) => ({ kind: 'baseline', name: 'baseline', file: s.file, text: s.text })),
  ...others.map((s) => ({ kind: 'change', name: s.change, file: s.file, text: s.text })),
];

const ID = /^SCEN-(.*)-(\d+)$/;
const prefixes = new Map();
const unparsed = [];
for (const { kind, name, file, text } of sources) {
  const relative = path.relative(repoRoot, file).split(path.sep).join('/');
  for (const found of scanScenarios(text)) {
    const match = ID.exec(found.id);
    if (!match?.[1]) {
      unparsed.push({ id: found.id, file: relative });
      continue;
    }
    const [, prefix, numStr] = match;
    const number = Number.parseInt(numStr, 10);
    const entry = prefixes.get(prefix) || { prefix, max: 0, occurrences: 0, sources: new Map(), scens: new Set() };
    prefixes.set(prefix, entry);
    entry.max = Math.max(entry.max, number);
    entry.occurrences += 1;
    entry.scens.add(found.id);
    const key = `${kind}:${name}`;
    const src = entry.sources.get(key) || { kind, name, ids: new Set() };
    entry.sources.set(key, src);
    src.ids.add(found.id);
  }
}
const scenarios = [...prefixes.values()].map((e) => ({
  prefix: e.prefix, max: e.max, next: e.max + 1, occurrences: e.occurrences,
  sources: [...e.sources.values()].map((s) => ({ kind: s.kind, name: s.name, ids: [...s.ids].sort() }))
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'baseline' ? -1 : 1)),
  ids: [...e.scens].sort(),
})).sort((a, b) => a.prefix.localeCompare(b.prefix));

const ACTIVE_SECTIONS = new Set(['ADDED', 'MODIFIED', 'REMOVED', 'RENAMED']);
const requirements = [];
for (const { change, file, text } of others) {
  const relative = path.relative(repoRoot, file).split(path.sep).join('/');
  const capability = capabilityOf(path.join(repoRoot, 'openspec', 'changes', change, 'specs'), file);
  for (const f of scanRequirements(text)) if (ACTIVE_SECTIONS.has(f.section)) requirements.push({ change, capability, section: f.section, name: f.name, file: relative });
}
const byCap = new Map();
for (const e of requirements) (byCap.get(e.capability) || byCap.set(e.capability, []).get(e.capability)).push(e);
const capabilities = [...byCap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([capability, entries]) => {
  const changes = new Map();
  for (const e of entries.sort((a, b) => a.change.localeCompare(b.change) || a.section.localeCompare(b.section) || a.name.localeCompare(b.name))) {
    const ch = changes.get(e.change) || { change: e.change, sections: { ADDED: [], MODIFIED: [], REMOVED: [], RENAMED: [] } };
    changes.set(e.change, ch);
    ch.sections[e.section].push(e.name);
  }
  return { capability, changes: [...changes.values()] };
});

if (json) {
  console.log(JSON.stringify({
    change: changeName, changeDir, scenarios, unparsed,
    unreadable: problems.map((p) => ({ file: p.path, reason: p.reason })), capabilities,
  }, null, 2));
} else {
  const lines = [`[namespace] ${changeName}`, `repo=${repoRoot}`, `sources=${sources.length} spec files (baseline + other unarchived changes)`, '', `SCEN prefixes in use (${scenarios.length}):`];
  for (const e of scenarios) lines.push(`  SCEN-${e.prefix}  max=${e.max} next=${e.next} ids=${e.occurrences}  ${e.sources.map((s) => `${s.name}(${s.ids.length})`).join(', ')}`);
  if (problems.length) {
    lines.push('', `Unreadable spec files or directories (${problems.length}, NOT scanned; free-range numbers may be incomplete):`);
    for (const e of [...problems].sort((a, b) => a.path.localeCompare(b.path))) lines.push(`  ${e.path}: ${e.reason}`);
  }
  if (unparsed.length) {
    const byFile = new Map();
    for (const e of unparsed) (byFile.get(e.file) || byFile.set(e.file, []).get(e.file)).push(e.id);
    lines.push('', `Unparsed scenario ids (${unparsed.length}, not SCEN-<PREFIX>-<number>; listed only, never counted as a free-range source):`);
    for (const [f, ids] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) lines.push(`  ${f}: ${ids.join(', ')}`);
  }
  lines.push('', `Requirement headings other changes add/modify/remove (${requirements.length}):`);
  for (const e of capabilities) {
    const parts = e.changes.map((c) => `${c.change} [${Object.entries(c.sections).filter(([, n]) => n.length).map(([s, n]) => `${s}: ${n.join('; ')}`).join(' | ')}]`);
    lines.push(`  ${e.capability}: ${parts.join(' | ')}`);
  }
  console.log(lines.join('\n'));
}
if (problems.length) process.exitCode = 1;
