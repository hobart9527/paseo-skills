#!/usr/bin/env node
// Read-only derived view of a change's scenario/task/acceptance relations (O(S+F) indexed).
import fs from 'node:fs';
import path from 'node:path';
import { repoTopLevel } from './git.mjs';
import { existingAncestor } from './paths.mjs';
import { parseTasks, isTaskId } from './tasks.mjs';
import { loadSpecTree, scanScenarios, indexExternalScenarios } from './spec-scan.mjs';
import { parseAcceptanceTable } from './acceptance.mjs';

const errorOf = (code, message, extra = {}) => ({ code, message, ...extra });
const failure = (errors) => ({ scenarios: undefined, undeclaredClaims: undefined, undeclaredRows: undefined, errors });

function readOptionalFile(filePath, errCode, errors) {
  if (!fs.existsSync(filePath)) return null;
  try { return fs.readFileSync(filePath, 'utf8'); }
  catch (error) { errors.push(errorOf(errCode, `${filePath}: ${error.message}`)); return null; }
}

export function buildScenariosReport(changeDir) {
  const errors = [];
  const repoRoot = repoTopLevel(existingAncestor(changeDir));

  const tasksMarkdown = readOptionalFile(path.join(changeDir, 'tasks.md'), 'UNREADABLE_TASKS', errors);
  const parsedTasks = tasksMarkdown === null ? { tasks: [], errors: [] } : parseTasks(tasksMarkdown);
  for (const error of parsedTasks.errors) errors.push(errorOf(error.code, error.message, { task: error.task, line: error.line }));

  const specTree = loadSpecTree({ repoRoot, changeDir });
  for (const problem of specTree.problems) errors.push(errorOf('UNREADABLE_SPEC', problem.reason, { file: problem.path }));

  const declared = [];
  const declaredById = new Map();
  for (const { file, text } of specTree.current) {
    for (const found of scanScenarios(text)) {
      if (declaredById.has(found.id)) {
        errors.push(errorOf('DUPLICATE_SCEN', `${found.id} is declared twice in this change`, { file: path.relative(changeDir, file) }));
        continue;
      }
      const entry = { id: found.id, title: found.title, section: found.section, body: found.body, file: path.relative(changeDir, file) };
      declaredById.set(found.id, entry);
      declared.push(entry);
    }
  }

  const acceptanceMarkdown = readOptionalFile(path.join(changeDir, 'acceptance.md'), 'UNREADABLE_ACCEPTANCE', errors);
  const acceptancePresent = acceptanceMarkdown !== null;
  const table = acceptancePresent ? parseAcceptanceTable(acceptanceMarkdown) : { rows: [], malformed: [], headerOk: false };
  for (const m of table.malformed) errors.push(errorOf('MALFORMED_ACCEPTANCE_ROW', `${m.cells} cells, header has ${m.expectedColumns}`, { file: 'acceptance.md', line: m.line }));
  if (acceptancePresent && !table.headerOk) errors.push(errorOf('BAD_ACCEPTANCE_HEADER', 'acceptance.md needs exactly Scenario, Entry, Tasks, Verify, Required, Result, Evidence in that order', { file: 'acceptance.md' }));
  if (errors.length) return failure(errors);

  const claimsByScen = new Map();
  for (const task of parsedTasks.tasks) {
    for (const scen of task.scenarios) {
      const id = scen.toUpperCase();
      (claimsByScen.get(id) ?? claimsByScen.set(id, new Set()).get(id)).add(task.id);
    }
  }
  const taskIds = new Set(parsedTasks.tasks.map((t) => t.id));
  const rowsByScen = new Map();
  for (const row of table.rows) {
    const listed = row.tasksRaw.split(',').map((item) => item.trim()).filter(Boolean);
    for (const id of listed.filter((i) => !isTaskId(i))) errors.push(errorOf('BAD_ACCEPTANCE_TASKS', `${row.scen} acceptance.md:${row.line}: Tasks token ${id} is not a task id`, { file: 'acceptance.md', line: row.line }));
    for (const id of listed.filter((i) => isTaskId(i) && !taskIds.has(i))) errors.push(errorOf('UNKNOWN_ACCEPTANCE_TASK', `${row.scen} acceptance.md:${row.line}: ${id} is not a task in tasks.md`, { file: 'acceptance.md', line: row.line }));
    (rowsByScen.get(row.scen) ?? rowsByScen.set(row.scen, []).get(row.scen)).push({ ...row, listed, ids: listed.filter((i) => isTaskId(i) && taskIds.has(i)) });
  }

  const externalIndex = indexExternalScenarios(specTree, repoRoot);
  const identityOf = (entry) => {
    const hits = externalIndex.get(entry.id) || [];
    if (!hits.length) return { kind: 'new', files: [] };
    const baseline = hits.filter((h) => h.baseline);
    const others = hits.filter((h) => !h.baseline);
    const files = [...baseline, ...others].map((h) => h.file);
    const same = (h) => h.title === entry.title && h.body === entry.body;
    const allowed = /^(?:MODIFIED|REMOVED) Requirements$/i.test(entry.section || '');
    if (others.some((h) => !same(h))) return { kind: 'conflict', files };
    if (baseline.length) return { kind: allowed ? 'baseline-reuse' : 'baseline-id-unreused', files };
    return { kind: 'shared-identical', files };
  };

  const scenarios = declared.map((entry) => {
    const claimants = [...(claimsByScen.get(entry.id) ?? [])].sort();
    const rows = rowsByScen.get(entry.id) ?? [];
    const gaps = [];
    if (!claimants.length) gaps.push('NO_CLAIMANT_TASK');
    if (!rows.length) gaps.push('NO_ACCEPTANCE_ROW');
    const union = new Set();
    for (const row of rows) {
      row.ids.forEach((id) => union.add(id));
      if (!row.tasksRaw) errors.push(errorOf('BLANK_ACCEPTANCE_TASKS', `${entry.id} acceptance.md:${row.line}: Tasks cell is empty; list claimant task id(s): ${claimants.join(', ') || '(none)'}`));
      for (const id of row.ids) {
        if (!claimants.includes(id)) {
          gaps.push(`ROW_NAMES_NON_CLAIMANT ${id}`);
          errors.push(errorOf('UNOWNED_ACCEPTANCE_SCEN', `${entry.id} acceptance.md:${row.line}: ${id} does not claim this scenario in tasks.md Scenarios`, { file: 'acceptance.md', line: row.line }));
        }
      }
    }
    if (rows.length) for (const id of claimants) if (!union.has(id)) {
      gaps.push(`ROW_UNION_MISSING ${id}`);
      errors.push(errorOf('UNACCEPTED_TASK_SCEN', `${id} claims ${entry.id}, but no acceptance row lists ${id}`, { file: 'acceptance.md' }));
    }
    return {
      id: entry.id, title: entry.title, file: entry.file, section: entry.section,
      identity: identityOf(entry), claimants,
      acceptanceRows: rows.map((r) => ({ line: r.line, tasks: r.ids, tasksCell: r.tasksRaw, entry: r.entry, verify: r.verify, required: r.required, result: r.result })),
      gaps,
      ...(table.rows.length ? {} : { candidate: { Scenario: entry.id, Tasks: claimants.join(', ') } }),
    };
  });

  if (errors.length) return failure(errors);
  const declaredIds = new Set(declared.map((e) => e.id));
  const undeclaredClaims = parsedTasks.tasks.flatMap((t) => t.scenarios.map((s) => s.toUpperCase()).filter((id) => !declaredIds.has(id)).map((id) => ({ task: t.id, scen: id })));
  const undeclaredRows = table.rows.filter((r) => !declaredIds.has(r.scen)).map((r) => ({ line: r.line, scen: r.scen }));
  return { scenarios, undeclaredClaims, undeclaredRows, acceptance: { present: acceptancePresent, headerOk: table.headerOk }, errors: [] };
}
