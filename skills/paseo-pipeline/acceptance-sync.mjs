#!/usr/bin/env node
// Derive or update acceptance.md directly from specs/ (SCEN-*) and tasks.md.
import fs from 'node:fs';
import path from 'node:path';
import { parseTasks, entryForScenario, requiredForScenario } from './lib/tasks.mjs';
import { loadSpecTree, scanScenVerify } from './lib/spec-scan.mjs';
import { parseAcceptanceTable } from './lib/acceptance.mjs';
import { unprovableVerifyReason } from './lib/verify-policy.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const positional = args.filter((a) => !a.startsWith('--'));
if (positional.length !== 1) {
  console.error('Usage: acceptance-sync.mjs <change-dir> [--dry-run]');
  process.exit(2);
}

function fail(msg) {
  console.error(`[acceptance-sync] ${msg}`);
  process.exit(1);
}
const changeDir = path.resolve(positional[0]);
const tasksPath = path.join(changeDir, 'tasks.md');
if (!fs.existsSync(tasksPath)) fail(`missing ${tasksPath}`);

const { tasks, errors } = parseTasks(fs.readFileSync(tasksPath, 'utf8'));
if (errors.length) fail(`invalid tasks.md: ${errors.map((e) => e.message).join('; ')}`);

const tasksByScen = new Map();
for (const t of tasks) for (const s of t.scenarios) {
  const k = s.toUpperCase();
  (tasksByScen.get(k) || tasksByScen.set(k, []).get(k)).push(t);
}

const specsScenarios = loadSpecTree({ repoRoot: null, changeDir }).current.flatMap(({ text }) => scanScenVerify(text));
const acceptancePath = path.join(changeDir, 'acceptance.md');
const existingByScen = new Map();
if (fs.existsSync(acceptancePath)) {
  for (const row of parseAcceptanceTable(fs.readFileSync(acceptancePath, 'utf8')).rows) {
    if (!existingByScen.has(row.scen)) existingByScen.set(row.scen, row);
  }
}

const esc = (text) => String(text || '').replace(/(?<!\\)\|/g, '\\|');
function resolveVerify(scenId, claimants, scenVerify, prevVerify) {
  const vs = [...new Set(claimants.map((t) => t.verify.trim()).filter(Boolean))];
  if (vs.length === 1) return vs[0];
  if (vs.length > 1) {
    const composed = vs.join(' && ');
    const reason = unprovableVerifyReason(composed);
    if (reason) fail(`cannot compose Verify for ${scenId}: ${reason}`);
    return composed;
  }
  return scenVerify || prevVerify || '<Verify command>';
}

const header = '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n| --- | --- | --- | --- | --- | --- | --- |';
const rows = specsScenarios.map((scen) => {
  const key = scen.id.toUpperCase();
  const prev = existingByScen.get(key);
  const claimants = tasksByScen.get(key) ?? [];
  const taskEntry = claimants.map((t) => entryForScenario(t, key)).find(Boolean);
  const entry = taskEntry || (prev?.entry && !/^<.*>$/.test(prev.entry) ? prev.entry : '<真实入口：route / UI / CLI>');
  const verify = resolveVerify(scen.id, claimants, scen.verify, prev?.verify);
  const reqs = claimants.map((t) => requiredForScenario(t)).filter(Boolean);
  const required = reqs.length ? (reqs.includes('yes') ? 'yes' : 'no')
    : (prev?.required && /^(yes|no)$/i.test(prev.required) ? prev.required.toLowerCase() : 'yes');
  return `| ${scen.id} | ${esc(entry)} | ${claimants.map((t) => t.id).join(',') || '<unclaimed>'} | ${esc(verify)} | ${required} | PENDING | pending |`;
});

const content = `# Acceptance Matrix\n\n${header}\n${rows.join('\n')}\n`;
if (dryRun) process.stdout.write(content);
else {
  fs.writeFileSync(acceptancePath, content);
  console.log(`[acceptance-sync] wrote ${rows.length} row(s) to ${acceptancePath}`);
}
