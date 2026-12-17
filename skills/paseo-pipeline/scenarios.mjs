#!/usr/bin/env node
// CLI half of the read-only `scenarios` helper; derivation lives in lib/scenarios-report.mjs.
import path from 'node:path';
import { isMain, emitOut } from './lib/cli.mjs';
import { buildScenariosReport } from './lib/scenarios-report.mjs';

export function runScenarios(args = process.argv.slice(2), { quiet = false } = {}) {
  const json = args.includes('--json');
  const positional = args.filter((a) => !a.startsWith('--'));
  if (args.some((a) => a.startsWith('--') && a !== '--json') || positional.length !== 1) {
    const err = 'Usage: pipeline-run.mjs scenarios <change-dir> [--json]';
    if (!quiet) console.error(err);
    return { status: 2, stderr: err };
  }
  const changeDir = path.resolve(positional[0]);
  const report = buildScenariosReport(changeDir);
  const data = { change: changeDir, ...report };
  const errLines = report.errors.length ? [
    ...(json ? [`[scenarios] ${report.errors.length} input error(s); no relations were derived`] : []),
    ...report.errors.map((e) => `ERROR ${e.code}: ${e.message}${e.task ? ` (${e.task})` : ''}${e.line ? ` at line ${e.line}` : ''}`),
  ] : [];
  if (!quiet) {
    emitOut(json, data, () => {
      if (report.errors.length) { console.error(`[scenarios] ${changeDir}: input could not be read or parsed; no relations were derived`); return; }
      const lines = [`[scenarios] ${changeDir}`, `declared=${report.scenarios.length} source=worktree-draft`, ''];
      for (const e of report.scenarios) {
        lines.push(`SCEN ${e.id}${e.title ? ` ${e.title}` : ''}`, `  claimants: ${e.claimants.join(', ') || 'none'}`,
          `  identity: ${e.identity.kind}${e.identity.files.length ? ` (${e.identity.files.join(', ')})` : ''}`, `  acceptance rows: ${e.acceptanceRows.length}`,
          ...e.acceptanceRows.map((r) => `    acceptance.md:${r.line} tasks=${r.tasks.join(',') || 'empty'} required=${r.required}`),
          ...e.gaps.map((g) => `  GAP ${g}`),
          ...(e.candidate ? [`  candidate: | ${e.candidate.Scenario} | <Entry: author> | ${e.candidate.Tasks || '<empty: fill before freeze>'} | <Verify: author> | <Required: author> | PENDING | pending |`] : []));
      }
      if (report.undeclaredClaims.length) lines.push('', `Claims with no declared scenario (${report.undeclaredClaims.length}):`, ...report.undeclaredClaims.map((i) => `  ${i.task} claims ${i.scen}, which specs/ does not declare`));
      if (report.undeclaredRows.length) lines.push('', `Acceptance rows with no declared scenario (${report.undeclaredRows.length}):`, ...report.undeclaredRows.map((i) => `  acceptance.md:${i.line} ${i.scen}`));
      if (!report.acceptance.present) lines.push('', 'no acceptance.md yet: every declared scenario has no row');
      lines.push('', 'Candidates are a computed suggestion from this draft, never a freezable row: they carry no Entry,',
        'business expectation, Required or test-sufficiency claim, and structural freeze plus R0 still decide.');
      console.log(lines.join('\n'));
    });
    for (const l of errLines) console.error(l);
  }
  return { status: report.errors.length ? 1 : 0, data, stderr: errLines.join('\n') };
}

if (isMain(import.meta.url)) process.exit(runScenarios().status);
