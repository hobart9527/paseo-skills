// Shared task contract, scope, base-drift, and provenance validation for worker-check and merge-task.
import fs from 'node:fs';
import path from 'node:path';
import { parseTasks, isFileWithinScopes, taskErrorsFor, graphErrors, auditTestInfra } from './tasks.mjs';
import { readTasksMarkdown } from './tasks-source.mjs';
import { runGit, diffNamesZ } from './git.mjs';
import { scanWriterCommits } from './provenance.mjs';

export function loadValidatedTaskFromMarkdown(markdown, taskId, sourceLabel = 'tasks.md') {
  if (typeof markdown !== 'string') return { ok: false, reasonCode: 'missing_tasks', message: `missing ${sourceLabel}` };
  const parsed = parseTasks(markdown);
  const gErrs = graphErrors(parsed.errors);
  if (gErrs.length) return { ok: false, reasonCode: 'invalid_graph', message: `invalid tasks graph:\n${gErrs.map((x) => `${x.code}: ${x.message}`).join('\n')}` };
  const task = parsed.tasks.find((item) => item.id === taskId);
  if (!task) return { ok: false, reasonCode: 'unknown_task', message: `unknown task ${taskId}` };
  const tErrs = taskErrorsFor(parsed.errors, taskId);
  if (tErrs.length) return { ok: false, reasonCode: 'invalid_task', message: `invalid task ${taskId}:\n${tErrs.map((x) => `${x.code}: ${x.message}`).join('\n')}` };
  return { ok: true, parsed, task };
}

export function loadValidatedTask(tasksFile, taskId) {
  if (!fs.existsSync(tasksFile)) return { ok: false, reasonCode: 'missing_tasks', message: `missing ${tasksFile}` };
  return loadValidatedTaskFromMarkdown(fs.readFileSync(tasksFile, 'utf8'), taskId, tasksFile);
}

/** Single-source task loader: prefers `refs/heads/integration/<change>` over local worktree (ADR-0014). */
export function loadValidatedTaskFromChange(changeDir, taskId) {
  const change = path.basename(changeDir);
  try {
    const { markdown, source } = readTasksMarkdown(changeDir, change);
    const res = loadValidatedTaskFromMarkdown(markdown, taskId, `${change}/tasks.md (${source})`);
    return res.ok ? { ...res, source } : res;
  } catch (e) {
    const tasksFile = path.join(changeDir, 'tasks.md');
    if (fs.existsSync(tasksFile)) return loadValidatedTask(tasksFile, taskId);
    return { ok: false, reasonCode: 'missing_tasks', message: e.message || `missing ${tasksFile}` };
  }
}

export function validateTaskRange({ cwd, base, tip, task, taskId, allowTestInfra, callerAgentId = '' }) {
  const files = diffNamesZ(cwd, ['--no-renames', `${base}..${tip}`]);
  const testInfra = auditTestInfra(files);
  if (testInfra.length && !allowTestInfra) {
    return { ok: false, code: 38, reasonCode: 'oracle_tampering', kind: 'test_infra', files, testInfra };
  }
  const escaped = files.find((f) => !isFileWithinScopes(f, task.scope));
  if (escaped) return { ok: false, code: 30, reasonCode: 'scope_violation', kind: 'scope', files, escaped };

  const rev = runGit(cwd, ['rev-list', '--reverse', `${base}..${tip}`]);
  if (rev.status !== 0) return { ok: false, code: 1, reasonCode: 'git_error', kind: 'git', stderr: rev.stderr };
  const commits = rev.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (!commits.length) return { ok: false, code: 31, reasonCode: 'no_commits', kind: 'no_commits', files };

  const prov = scanWriterCommits({ cwd, commits, allowTestInfra, callerAgentId });
  if (!prov.ok) {
    const code = prov.kind === 'ceshi_tampered' ? 38 : 31;
    const reasonCode = prov.kind === 'ceshi_tampered' ? 'oracle_tampering' : prov.kind === 'self_author' ? 'orchestrator_self_author' : 'provenance_error';
    return { ok: false, code, reasonCode, kind: prov.kind, prov, files, commits };
  }
  return { ok: true, files, commits, authors: prov.authors };
}
