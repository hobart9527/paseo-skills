#!/usr/bin/env node
// Derive or update acceptance.md directly from specs/ (SCEN-*) and tasks.md.
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './lib/cli.mjs';
import { parseTasks, entryForScenario, requiredForScenario } from './lib/tasks.mjs';
import { loadSpecTree, scanScenVerify } from './lib/spec-scan.mjs';
import { parseAcceptanceTable } from './lib/acceptance.mjs';
import { unprovableVerifyReason } from './lib/verify-policy.mjs';

const esc = (t) => String(t || '').replace(/(?<!\\)\|/g, '\\|');
const HEADER = '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n| --- | --- | --- | --- | --- | --- | --- |';

export function compileAcceptanceMarkdown(changeDirInput) {
  const changeDir = path.resolve(changeDirInput);
  const tasksPath = path.join(changeDir, 'tasks.md');
  if (!fs.existsSync(tasksPath)) return { ok: false, error: `[acceptance-sync] missing ${tasksPath}` };
  const { tasks, errors } = parseTasks(fs.readFileSync(tasksPath, 'utf8'));
  if (errors.length) return { ok: false, error: `[acceptance-sync] invalid tasks.md: ${errors.map((e) => e.message).join('; ')}` };

  const tasksByScen = new Map();
  for (const t of tasks) for (const s of t.scenarios) (tasksByScen.get(s.toUpperCase()) ?? tasksByScen.set(s.toUpperCase(), []).get(s.toUpperCase())).push(t);
  const specsScenarios = loadSpecTree({ repoRoot: null, changeDir }).current.flatMap(({ text }) => scanScenVerify(text));
  const acceptancePath = path.join(changeDir, 'acceptance.md');
  const existingByScen = new Map();
  if (fs.existsSync(acceptancePath)) {
    for (const row of parseAcceptanceTable(fs.readFileSync(acceptancePath, 'utf8')).rows) if (!existingByScen.has(row.scen)) existingByScen.set(row.scen, row);
  }

  const rows = [];
  for (const scen of specsScenarios) {
    const key = scen.id.toUpperCase();
    const prev = existingByScen.get(key);
    const claimants = tasksByScen.get(key) ?? [];
    const entry = claimants.map((t) => entryForScenario(t, key)).find(Boolean)
      || (prev?.entry && !/^<.*>$/.test(prev.entry) ? prev.entry : '<真实入口：route / UI / CLI>');
    const vs = [...new Set(claimants.map((t) => t.verify.trim()).filter(Boolean))];
    let verify = vs.length === 1 ? vs[0] : (scen.verify || prev?.verify || '<Verify command>');
    if (vs.length > 1) {
      verify = vs.join(' && ');
      const reason = unprovableVerifyReason(verify);
      if (reason) return { ok: false, error: `[acceptance-sync] cannot compose Verify for ${scen.id}: ${reason}` };
    }
    const reqs = claimants.map(requiredForScenario).filter(Boolean);
    const required = reqs.length ? (reqs.includes('yes') ? 'yes' : 'no')
      : (prev?.required && /^(yes|no)$/i.test(prev.required) ? prev.required.toLowerCase() : 'yes');
    rows.push(`| ${scen.id} | ${esc(entry)} | ${claimants.map((t) => t.id).join(',') || '<unclaimed>'} | ${esc(verify)} | ${required} | PENDING | pending |`);
  }
  const content = `# Acceptance Matrix\n\n${HEADER}\n${rows.join('\n')}\n`;
  return { ok: true, content, rowCount: rows.length, acceptancePath };
}

export function runAcceptanceSync(args = process.argv.slice(2), { quiet = false } = {}) {
  const dryRun = args.includes('--dry-run');
  const positional = args.filter((a) => !a.startsWith('--'));
  const fail = (msg, code = 1) => { if (!quiet) console.error(msg); return { status: code, stderr: msg }; };
  if (positional.length !== 1) return fail('Usage: acceptance-sync.mjs <change-dir> [--dry-run]', 2);

  const compiled = compileAcceptanceMarkdown(positional[0]);
  if (!compiled.ok) return fail(compiled.error);
  if (dryRun) { if (!quiet) process.stdout.write(compiled.content); }
  else {
    fs.writeFileSync(compiled.acceptancePath, compiled.content);
    if (!quiet) console.log(`[acceptance-sync] wrote ${compiled.rowCount} row(s) to ${compiled.acceptancePath}`);
  }
  return { status: 0, data: { rows: compiled.rowCount, acceptancePath: compiled.acceptancePath } };
}

if (isMain(import.meta.url)) process.exit(runAcceptanceSync().status);
