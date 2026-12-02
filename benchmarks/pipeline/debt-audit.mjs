#!/usr/bin/env node
// Read-only design-debt audit. Finds cleanup commits (dedupe / consolidate / remove legacy),
// blames the source lines they deleted or rewrote, and reports which earlier commits introduced
// that debt. Introducer rate per month is the baseline for "does the agent leave parallel
// implementations behind"; an optional judge command filters heuristic false positives.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '../../skills/paseo-pipeline/lib');
const { parseOptions } = await import(path.join(libDir, 'cli.mjs'));
const { runGit } = await import(path.join(libDir, 'git.mjs'));
const { isTestPath, isDocPath } = await import(path.join(libDir, 'paths.mjs'));

export const DEFAULT_CLEANUP_PATTERN = 'dedup|duplicat|legacy|consolidat|canonical|single source|unify|parallel (impl|path)|remove (old|dead)|dead code|收敛|唯一真源|单一真源|统一|清理|去重|旧实现';
const CLAUDE_TRAILER = /^Co-Authored-By: Claude/im;
const ROLE_TRAILER = /^Pipeline-Role:\s*(\S+)/im;
const TRIVIAL_LINE = /^[\s{}()[\];,]*$|^\s*(\/\/|#|\*|\/\*)/;

const USAGE = `Usage:
  node benchmarks/pipeline/debt-audit.mjs [options]

Options:
  --repo <dir>          Repository root (default: .)
  --since <date>        Introducer window start (default: 90 days ago)
  --until <date>        Introducer window end (default: now)
  --pattern <regex>     Cleanup commit message regex (case-insensitive; default: built-in list)
  --min-lines <n>       Ignore introducers with fewer non-trivial cleaned lines (default: 3)
  --judge <cmd>         Shell command that reads one pair prompt on stdin and prints DEBT or NOT_DEBT.
                        It runs unsandboxed with your privileges; the audit itself never writes
                        to the audited repo, but the judge command is yours to keep read-only.
  --judge-limit <n>     Judge at most n pairs, largest first (default: 200)
  --judge-concurrency <n>  Parallel judge processes (default: 6)
  --judge-timeout-ms <n>   Per-pair judge timeout; kills the whole process group (default: 180000)
  --json                Print JSON instead of Markdown
  --out <file>          Write output to file
  --help                Show this help

Cleanup commits are searched from --since to HEAD, so debt introduced in the window and
cleaned later is found. Recent months are right-censored: their debt may not be cleaned yet.`;

function git(repo, args) {
  const result = runGit(repo, args, { maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr || '').trim()}`);
  return result.stdout;
}

const isSourcePath = (file) => !isTestPath(file) && !isDocPath(file) && !/(^|\/)(package-lock\.json|.*\.lock|openspec\/)/.test(file);

function commitMeta(repo, sha) {
  const [date, subject, ...body] = git(repo, ['show', '-s', '--format=%cs%n%s%n%B', sha]).split('\n');
  const message = body.join('\n');
  return { sha, date, subject, claude: CLAUDE_TRAILER.test(message), role: message.match(ROLE_TRAILER)?.[1] ?? null };
}

/** Cleanup commits (non-merge, message matches, touch at least one source file). */
export function findCleanups(repo, { since, pattern = DEFAULT_CLEANUP_PATTERN }) {
  const out = git(repo, ['log', '--no-merges', `--since=${since}`, '-i', '-E', `--grep=${pattern}`, '--format=%H %P']);
  return out.split('\n').filter((line) => line.includes(' ') && line.split(' ')[1]).map((line) => line.split(' ')[0]);
}

/** Old-side line ranges per source file that a commit deleted or rewrote. */
export function removedRanges(repo, sha) {
  const diff = git(repo, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', `${sha}^`, sha]);
  const ranges = new Map();
  let file = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ')) {
      // Names with tabs, quotes or newlines stay C-quoted even with quotePath=false; skip them.
      file = line.startsWith('--- a/') ? line.slice(6) : null;
      if (file && !isSourcePath(file)) file = null;
      continue;
    }
    const hunk = file && line.match(/^@@ -(\d+)(?:,(\d+))? /);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count > 0) (ranges.get(file) ?? ranges.set(file, []).get(file)).push([start, count]);
  }
  return ranges;
}

/** Blame removed ranges at the cleanup's parent: introducer sha -> non-trivial line count. */
export function blameRanges(repo, sha, ranges) {
  const counts = new Map();
  for (const [file, list] of ranges) {
    const args = ['blame', '--porcelain', '-w', ...list.flatMap(([s, n]) => ['-L', `${s},+${n}`]), `${sha}^`, '--', file];
    const result = runGit(repo, args, { maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) continue;
    let current = null;
    for (const line of result.stdout.split('\n')) {
      const header = line.match(/^([0-9a-f]{40}) \d+ \d+/);
      if (header) { current = header[1]; continue; }
      if (line.startsWith('\t') && current && !TRIVIAL_LINE.test(line.slice(1))) {
        counts.set(current, (counts.get(current) ?? 0) + 1);
      }
    }
  }
  return counts;
}

function inWindow(date, since, until) {
  return date >= since.slice(0, 10) && date <= until.slice(0, 10);
}

function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function judgePrompt(repo, pair) {
  const intro = git(repo, ['show', '--no-ext-diff', '--no-textconv', '--stat', '--format=%s%n%n%b', pair.introducer.sha]).slice(0, 3000);
  const clean = git(repo, ['show', '--no-ext-diff', '--no-textconv', '--format=%s%n%n%b', pair.cleanup.sha]).slice(0, 6000);
  return `You audit design debt. Commit B (cleanup) deleted or rewrote ${pair.lines} lines first written by commit A.
Answer DEBT if A introduced a parallel implementation, duplicated rule/constant/helper, symptom-site patch, or shim that B consolidated or removed.
Answer NOT_DEBT if B is normal evolution (feature iteration, schema/version bump, requirement change, rename, merge, revert of an experiment).
Reply with exactly one word: DEBT or NOT_DEBT.

=== Commit A (introducer) ===
${intro}

=== Commit B (cleanup) ===
${clean}`;
}

/** Run the judge in its own process group so a timeout kills every descendant. Always resolves. */
export function runJudge(command, prompt, timeoutMs = 180_000) {
  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    const finish = (verdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(verdict);
    };
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      finish('JUDGE_ERROR');
    }, timeoutMs);
    child.on('error', () => finish('JUDGE_ERROR'));
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => {
      // Resolve on exit, not close: an orphaned descendant holding stdout must not stall the pool.
      const text = out.toUpperCase();
      if (code !== 0) finish('JUDGE_ERROR');
      else if (/\bNOT_DEBT\b/.test(text)) finish('NOT_DEBT');
      else if (/\bDEBT\b/.test(text)) finish('DEBT');
      else finish('JUDGE_ERROR');
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

async function judgePairs(repo, pairs, command, concurrency, timeoutMs) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < pairs.length) {
      const pair = pairs[next++];
      pair.verdict = await runJudge(command, judgePrompt(repo, pair), timeoutMs);
    }
  });
  await Promise.all(workers);
}

export async function auditRepo(options = {}) {
  const repo = path.resolve(options.repo ?? '.');
  const until = options.until ?? new Date().toISOString();
  const since = options.since ?? new Date(Date.now() - 90 * 86_400_000).toISOString();
  const minLines = Number(options['min-lines'] ?? 3);
  const metaCache = new Map();
  const meta = (sha) => metaCache.get(sha) ?? metaCache.set(sha, commitMeta(repo, sha)).get(sha);

  const windowCommits = git(repo, ['log', '--no-merges', `--since=${since}`, `--until=${until}`, '--format=%H'])
    .split('\n').filter(Boolean);
  const cleanups = findCleanups(repo, { since, pattern: options.pattern });

  const pairs = [];
  for (const sha of cleanups) {
    const counts = blameRanges(repo, sha, removedRanges(repo, sha));
    for (const [intro, lines] of counts) {
      if (intro === sha || lines < minLines) continue;
      const introducer = meta(intro);
      if (!inWindow(introducer.date, since, until)) continue;
      const cleanup = meta(sha);
      pairs.push({ introducer, cleanup, lines, latencyDays: daysBetween(introducer.date, cleanup.date), verdict: 'UNJUDGED' });
    }
  }
  pairs.sort((a, b) => b.lines - a.lines);

  if (options.judge) {
    const limit = Number(options['judge-limit'] ?? 200);
    await judgePairs(repo, pairs.slice(0, limit), options.judge, Number(options['judge-concurrency'] ?? 6), Number(options['judge-timeout-ms'] ?? 180_000));
  }

  const counted = pairs.filter((p) => (options.judge ? p.verdict === 'DEBT' : true));
  const introducers = new Map();
  for (const pair of counted) {
    const entry = introducers.get(pair.introducer.sha) ?? { ...pair.introducer, lines: 0, cleanups: [] };
    entry.lines += pair.lines;
    entry.cleanups.push(pair.cleanup.sha.slice(0, 8));
    introducers.set(pair.introducer.sha, entry);
  }

  const months = new Map();
  for (const sha of windowCommits) {
    const m = meta(sha);
    const key = m.date.slice(0, 7);
    const row = months.get(key) ?? { month: key, commits: 0, claudeCommits: 0, debtIntroducers: 0, claudeDebtIntroducers: 0 };
    row.commits += 1;
    if (m.claude) row.claudeCommits += 1;
    if (introducers.has(sha)) {
      row.debtIntroducers += 1;
      if (m.claude) row.claudeDebtIntroducers += 1;
    }
    months.set(key, row);
  }
  const monthly = [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map((row) => ({
    ...row,
    claudeDebtRate: row.claudeCommits ? Number((row.claudeDebtIntroducers / row.claudeCommits).toFixed(3)) : null,
  }));

  const byRole = {};
  for (const entry of introducers.values()) {
    const role = entry.role ?? (entry.claude ? 'claude-session' : 'human');
    byRole[role] = (byRole[role] ?? 0) + 1;
  }

  const verdicts = {};
  for (const pair of pairs) verdicts[pair.verdict] = (verdicts[pair.verdict] ?? 0) + 1;
  const claudeCommits = monthly.reduce((sum, row) => sum + row.claudeCommits, 0);
  const claudeDebt = [...introducers.values()].filter((e) => e.claude).length;

  return {
    repo,
    window: { since, until },
    filter: { pattern: options.pattern ?? DEFAULT_CLEANUP_PATTERN, minLines, judged: Boolean(options.judge) },
    totals: {
      commits: windowCommits.length,
      claudeCommits,
      cleanupCommits: cleanups.length,
      pairs: pairs.length,
      verdicts,
      debtIntroducers: introducers.size,
      claudeDebtIntroducers: claudeDebt,
      claudeDebtRate: claudeCommits ? Number((claudeDebt / claudeCommits).toFixed(3)) : null,
      medianLatencyDays: median(counted.map((p) => p.latencyDays)),
    },
    monthly,
    byRole,
    introducers: [...introducers.values()].sort((a, b) => b.lines - a.lines),
    pairs: pairs.map((p) => ({
      introducer: p.introducer.sha, introducerDate: p.introducer.date, introducerSubject: p.introducer.subject,
      claude: p.introducer.claude, role: p.introducer.role,
      cleanup: p.cleanup.sha, cleanupDate: p.cleanup.date, cleanupSubject: p.cleanup.subject,
      lines: p.lines, latencyDays: p.latencyDays, verdict: p.verdict,
    })),
    caveats: [
      'Cleanup detection is message-based; unlabeled cleanups are missed and some labeled commits are not cleanups.',
      options.judge ? `Judged pairs: top ${options['judge-limit'] ?? 200} by lines; the rest stay UNJUDGED and are excluded.` : 'Unjudged: counts are an upper bound (includes feature iteration and schema evolution).',
      'Recent months are right-censored: debt introduced there may not have been cleaned yet.',
    ],
  };
}

export function renderMarkdown(report) {
  const t = report.totals;
  const lines = [
    `# Design-debt audit — ${path.basename(report.repo)}`,
    '',
    `Window ${report.window.since.slice(0, 10)} → ${report.window.until.slice(0, 10)}; judged: ${report.filter.judged}; min lines: ${report.filter.minLines}.`,
    '',
    `| commits | claude | cleanups | pairs | debt introducers | claude debt | claude debt rate | median latency (d) |`,
    `|---|---|---|---|---|---|---|---|`,
    `| ${t.commits} | ${t.claudeCommits} | ${t.cleanupCommits} | ${t.pairs} | ${t.debtIntroducers} | ${t.claudeDebtIntroducers} | ${t.claudeDebtRate ?? '-'} | ${t.medianLatencyDays ?? '-'} |`,
    '',
    `Verdicts: ${Object.entries(t.verdicts).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`,
    '',
    '## Monthly',
    '',
    '| month | commits | claude | debt introducers | claude debt | claude debt rate |',
    '|---|---|---|---|---|---|',
    ...report.monthly.map((r) => `| ${r.month} | ${r.commits} | ${r.claudeCommits} | ${r.debtIntroducers} | ${r.claudeDebtIntroducers} | ${r.claudeDebtRate ?? '-'} |`),
    '',
    `## By role\n\n${Object.entries(report.byRole).map(([k, v]) => `- ${k}: ${v}`).join('\n') || '- none'}`,
    '',
    '## Top introducers',
    '',
    '| introducer | date | lines | cleaned by | subject |',
    '|---|---|---|---|---|',
    ...report.introducers.slice(0, 25).map((e) => `| ${e.sha.slice(0, 8)} | ${e.date} | ${e.lines} | ${e.cleanups.join(' ')} | ${e.subject.replace(/\|/g, '\\|')} |`),
    '',
    '## Caveats',
    '',
    ...report.caveats.map((c) => `- ${c}`),
  ];
  return lines.join('\n');
}

async function main() {
  const schema = { repo: 'value', since: 'value', until: 'value', pattern: 'value', 'min-lines': 'value', judge: 'value', 'judge-limit': 'value', 'judge-concurrency': 'value', 'judge-timeout-ms': 'value', json: 'boolean', out: 'value', help: 'boolean' };
  const { options } = parseOptions(process.argv.slice(2), schema);
  if (options.help) { console.log(USAGE); return; }
  const report = await auditRepo(options);
  const text = options.json ? JSON.stringify(report, null, 2) : renderMarkdown(report);
  if (options.out) {
    fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
    fs.writeFileSync(path.resolve(options.out), `${text}\n`, 'utf8');
  } else console.log(text);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(`[debt-audit] ${err.message}`); process.exit(1); });
}
