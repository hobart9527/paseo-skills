#!/usr/bin/env node
// Deterministic diff risk & test-oracle scanner for Tier 1/2/3 delivery gates.
import { parseOptions, isMain, emitOut } from './lib/cli.mjs';
import { scanRepo } from './lib/risk-scan.mjs';

const USAGE = 'Usage: risk-scan.mjs <base> [<head>] [--cwd <dir>] [--working-tree] [--files <p1,p2>] [--tracked-only] [--json] [--require-clean]';

export function runRiskScan(args = process.argv.slice(2), { quiet = false } = {}) {
  const fail = (msg) => { if (!quiet) console.error(msg); return { status: 2, stderr: msg }; };
  let parsed;
  try { parsed = parseOptions(args, { cwd: 'value', 'working-tree': 'boolean', files: 'repeat', 'tracked-only': 'boolean', json: 'boolean', 'require-clean': 'boolean' }); }
  catch (err) { return fail(`[risk-scan] ${err.message}\n${USAGE}`); }
  const [base, head] = parsed.positional;
  if (!base || parsed.positional.length > 2) return fail(USAGE);
  if (head && parsed.options['working-tree']) return fail(`[risk-scan] cannot combine <head> with --working-tree\n${USAGE}`);
  let report;
  try {
    report = scanRepo({
      cwd: parsed.options.cwd || process.cwd(), base, head: head || null,
      workingTree: !!parsed.options['working-tree'], files: parsed.options.files || null, trackedOnly: !!parsed.options['tracked-only'],
    });
  } catch (err) { return fail(`[risk-scan] ${err.message}`); }
  if (!quiet) {
    emitOut(parsed.options.json, report, () => {
      console.log(`[risk-scan] ${report.base.slice(0, 7)}..${report.head ? report.head.slice(0, 7) : 'working-tree'}`);
      console.log(`tierRequired=${report.tierRequired} reviewRequired=${report.reviewRequired} sources=${report.sourceFiles.length} scopes=${report.scopes.length}`);
      if (report.classes.length) console.log(`classes: ${report.classes.join(', ')}`);
      for (const h of report.hits) console.log(`RISK [${h.class}] ${h.untracked ? '(untracked) ' : ''}${h.file}: ${h.reason}`);
      for (const a of report.advisoryHits || []) console.log(`ADVISE [risk-light] [${a.class}] ${a.untracked ? '(untracked) ' : ''}${a.file}: ${a.reason}`);
      for (const m of report.testMutations) console.log(`ORACLE ${m.file}: ${m.reason}`);
      for (const c of report.caveatRemovals || []) console.log(`CAVEAT ${c.file}: ${c.reason}`);
      if (report.untrackedOnlyRisk) console.log(`NOTE hits came only from untracked files (${report.untrackedFiles.length} untracked); if pre-existing repo residue, re-run with --files <changed-paths> or clean untracked files.`);
      console.log(report.reviewRequired ? 'RESULT review-required' : 'RESULT risk-scan clean');
    });
  }
  return { status: parsed.options['require-clean'] && report.reviewRequired ? 1 : 0, data: report };
}

if (isMain(import.meta.url)) process.exit(runRiskScan().status);
