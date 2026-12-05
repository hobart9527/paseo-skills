#!/usr/bin/env node
// CLI half of the read-only `scenarios` helper; derivation lives in lib/scenarios-report.mjs.
import path from 'node:path';
import { buildScenariosReport } from './lib/scenarios-report.mjs';

const args = process.argv.slice(2);
const json = args.includes('--json');
const positional = args.filter((a) => !a.startsWith('--'));
if (args.find((a) => a.startsWith('--') && a !== '--json') || positional.length !== 1) {
  console.error('Usage: pipeline-run.mjs scenarios <change-dir> [--json]');
  process.exit(2);
}

const changeDir = path.resolve(positional[0]);
const report = buildScenariosReport(changeDir);

if (json) console.log(JSON.stringify({ change: changeDir, ...report }, null, 2));
else if (report.errors.length) console.error(`[scenarios] ${changeDir}: input could not be read or parsed; no relations were derived`);
else {
  const lines = [`[scenarios] ${changeDir}`, `declared=${report.scenarios.length} source=worktree-draft`, ''];
  for (const e of report.scenarios) {
    lines.push(`SCEN ${e.id}${e.title ? ` ${e.title}` : ''}`, `  claimants: ${e.claimants.join(', ') || 'none'}`,
      `  identity: ${e.identity.kind}${e.identity.files.length ? ` (${e.identity.files.join(', ')})` : ''}`, `  acceptance rows: ${e.acceptanceRows.length}`);
    for (const r of e.acceptanceRows) lines.push(`    acceptance.md:${r.line} tasks=${r.tasks.join(',') || 'empty'} required=${r.required}`);
    for (const g of e.gaps) lines.push(`  GAP ${g}`);
    if (e.candidate) lines.push(`  candidate: | ${e.candidate.Scenario} | <Entry: author> | ${e.candidate.Tasks || '<empty: fill before freeze>'} | <Verify: author> | <Required: author> | PENDING | pending |`);
  }
  if (report.undeclaredClaims.length) {
    lines.push('', `Claims with no declared scenario (${report.undeclaredClaims.length}):`);
    for (const i of report.undeclaredClaims) lines.push(`  ${i.task} claims ${i.scen}, which specs/ does not declare`);
  }
  if (report.undeclaredRows.length) {
    lines.push('', `Acceptance rows with no declared scenario (${report.undeclaredRows.length}):`);
    for (const i of report.undeclaredRows) lines.push(`  acceptance.md:${i.line} ${i.scen}`);
  }
  if (!report.acceptance.present) lines.push('', 'no acceptance.md yet: every declared scenario has no row');
  lines.push('', 'Candidates are a computed suggestion from this draft, never a freezable row: they carry no Entry,',
    'business expectation, Required or test-sufficiency claim, and structural freeze plus R0 still decide.');
  console.log(lines.join('\n'));
}

if (report.errors.length) {
  if (json) console.error(`[scenarios] ${report.errors.length} input error(s); no relations were derived`);
  for (const err of report.errors) console.error(`ERROR ${err.code}: ${err.message}${err.task ? ` (${err.task})` : ''}${err.line ? ` at line ${err.line}` : ''}`);
  process.exit(1);
}
