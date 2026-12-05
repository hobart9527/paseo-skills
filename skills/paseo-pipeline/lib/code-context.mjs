// Deterministic Code-Signature & Living Repo-Map Compiler for JIT briefs (Phase 2).
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from './git.mjs';
import { isTestPath, walkFiles } from './paths.mjs';

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.turbo', '__pycache__', '.venv', 'venv', 'target']);
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs']);
const JS_SIG_RE = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z_$][\w$]*\s*\([^)]*\)|class\s+[A-Za-z_$][\w$]*|const\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+)?\s*=|type\s+[A-Za-z_$][\w$]*|interface\s+[A-Za-z_$][\w$]*|enum\s+[A-Za-z_$][\w$]*)/;
const SIG_BY_EXT = {
  '.py': /^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)]*\)|^class\s+[A-Za-z_]\w*/,
  '.go': /^(?:func\s+(?:\([^)]+\)\s*)?[A-Z]\w*\s*\([^)]*\)|type\s+[A-Z]\w*\s+(?:struct|interface))/,
  '.rs': /^pub(?:\([^)]+\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+[A-Za-z_]\w*/,
};

export function extractExportedSignatures(sourceText, ext = '.js', maxLines = 24) {
  if (typeof sourceText !== 'string' || !sourceText.trim()) return '';
  const sigRe = SIG_BY_EXT[String(ext || '').toLowerCase()] || JS_SIG_RE;
  const out = [];
  for (const rawLine of sourceText.split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd();
    if (!sigRe.test(trimmed)) continue;
    let compact = trimmed.replace(/\{\s*$/, '').trim();
    if (compact.length > 140) compact = `${compact.slice(0, 137)}...`;
    out.push(compact);
    if (out.length >= maxLines) break;
  }
  return out.join('\n');
}

export const walkRepoFiles = (repoRoot, maxFiles = 250) => walkFiles(repoRoot, {
  skipDirs: IGNORE_DIRS, skipHidden: true, sort: true, maxFiles,
});

const scopeTokens = (scopePaths) => [...new Set((scopePaths || [])
  .flatMap((s) => String(s || '').replace(/[*?]/g, '').split('/'))
  .map((t) => path.basename(t, path.extname(t)).trim().toLowerCase())
  .filter((t) => t.length >= 2))];

export function extractTestPreamble(repoRoot, scopePaths = [], maxLines = 25, preWalked = null) {
  if (!repoRoot || !fs.existsSync(repoRoot)) return null;
  const files = (preWalked || walkRepoFiles(repoRoot, 250)).filter((f) => isTestPath(f) && CODE_EXTS.has(path.extname(f).toLowerCase()));
  if (!files.length) return null;
  const tokens = scopeTokens(scopePaths).filter((t) => !['src', 'lib', 'app', 'index'].includes(t));
  let bestFile = files[0];
  let bestScore = -1;
  for (const f of files) {
    const low = f.toLowerCase();
    const score = tokens.reduce((acc, tok) => acc + (low.includes(tok) ? 2 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      bestFile = f;
    }
  }
  let content = '';
  try { content = fs.readFileSync(path.join(repoRoot, bestFile), 'utf8'); } catch { return null; }
  const out = [];
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(?:test|it|describe|assert|expect)\s*\(|^\s*def\s+test_/.test(line)) break;
    out.push(line);
    if (out.length >= maxLines) break;
  }
  const text = out.join('\n').trim();
  return text ? { file: bestFile, text } : null;
}

export function extractRelevantBaselineFacts(factsText, scopePaths = [], maxChars = 2400) {
  if (typeof factsText !== 'string' || !factsText.trim()) return '';
  const tokens = scopeTokens(scopePaths);
  const picked = [];
  for (const sec of factsText.split(/\n(?=##\s+)/)) {
    const lines = sec.split(/\r?\n/);
    const heading = lines[0] || '';
    const isCore = /^##\s+(?:Concept Owners|Invariants|Hotspots|Architecture|Guardrails|Verify)/i.test(heading);
    const body = lines.slice(1).filter((line) => line.trim() && (isCore || tokens.some((tok) => line.toLowerCase().includes(tok))));
    if (isCore || body.length > 0) {
      const rendered = (heading.startsWith('## ') ? `${heading}\n${body.join('\n')}` : body.join('\n')).trim();
      if (rendered) picked.push(rendered);
    }
  }
  const combined = picked.join('\n\n').trim() || factsText.trim();
  return combined.length > maxChars ? `${combined.slice(0, maxChars - 20)}\n... [truncated]` : combined;
}

export function summarizeScopeSymbols(repoRoot, scopePaths = [], maxTotalChars = 1800, preWalked = null) {
  if (!repoRoot || !fs.existsSync(repoRoot)) return '';
  const allFiles = (preWalked || walkRepoFiles(repoRoot, 250)).filter((f) => !isTestPath(f) && CODE_EXTS.has(path.extname(f).toLowerCase()));
  const matched = [];
  for (const scope of scopePaths || []) {
    const norm = String(scope || '').replace(/\\/g, '/').replace(/\*+.*$/, '').replace(/\/+$/, '');
    if (!norm) continue;
    for (const f of allFiles) {
      if ((f === norm || f.startsWith(`${norm}/`) || f.startsWith(norm)) && !matched.includes(f)) matched.push(f);
    }
  }
  const chunks = [];
  let used = 0;
  for (const rel of matched.slice(0, 6)) {
    let text = '';
    try { text = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { continue; }
    const sigs = extractExportedSignatures(text, path.extname(rel), 12);
    if (!sigs) continue;
    const chunk = `### ${rel}\n\`\`\`\n${sigs}\n\`\`\``;
    if (used + chunk.length > maxTotalChars) break;
    chunks.push(chunk);
    used += chunk.length;
  }
  return chunks.join('\n');
}

export function generateRepoMap(repoRoot) {
  const root = path.resolve(repoRoot || process.cwd());
  const allFiles = walkRepoFiles(root, 250);
  const topDirs = [...new Set(allFiles.filter((f) => f.includes('/')).map((f) => f.split('/')[0]))].slice(0, 15);
  let scripts = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    scripts = Object.entries(pkg.scripts || {})
      .filter(([k]) => /^(?:test|check|lint|typecheck|build|verify)/.test(k))
      .slice(0, 8)
      .map(([k, v]) => `- \`${k}\`: \`${String(v).slice(0, 90)}\``);
  } catch {}

  const churnCounts = new Map();
  const logRes = runGit(root, ['log', '-n', '30', '--name-only', '--format=']);
  if (logRes.status === 0 && logRes.stdout) {
    for (const line of logRes.stdout.split(/\r?\n/)) {
      const clean = line.trim();
      if (clean && !clean.startsWith('openspec/')) churnCounts.set(clean, (churnCounts.get(clean) || 0) + 1);
    }
  }
  const hotspots = [...churnCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6)
    .map(([f, count]) => `- \`${f}\` (${count} recent touches)`);

  const sourceCandidates = allFiles
    .filter((f) => !isTestPath(f) && !f.startsWith('openspec/') && !f.startsWith('docs/') && CODE_EXTS.has(path.extname(f).toLowerCase()))
    .slice(0, 12);
  const moduleLines = [];
  for (const rel of sourceCandidates) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    const sigs = extractExportedSignatures(text, path.extname(rel), 5);
    moduleLines.push(sigs ? `### ${rel}\n\`\`\`\n${sigs}\n\`\`\`` : `- \`${rel}\``);
  }

  const lines = [
    '# Living Repo Map', '',
    `- Top-level directories: ${topDirs.map((d) => `\`${d}\``).join(', ') || 'none'}`,
    `- Sampled files: ${allFiles.length}`, '',
    ...(scripts.length ? ['## Verification Scripts', ...scripts, ''] : []),
    ...(hotspots.length ? ['## Recent Churn Hotspots', ...hotspots, ''] : []),
    ...(moduleLines.length ? ['## Core Module Signatures', ...moduleLines, ''] : []),
  ];
  let markdown = lines.join('\n');
  if (markdown.length > 7800) markdown = `${markdown.slice(0, 7770)}\n... [repo-map truncated]\n`;
  return { markdown, topDirs, fileCount: allFiles.length, hotspots: hotspots.length, sampledModules: sourceCandidates.length };
}

export function loadRepoMap(repoRoot, maxChars = 4000) {
  for (const p of [path.join(repoRoot, 'openspec', 'repo-map.md'), path.join(repoRoot, 'docs', 'repo-map.md')]) {
    try {
      const text = fs.readFileSync(p, 'utf8').trim();
      if (text) return text.length > maxChars ? `${text.slice(0, maxChars - 20)}\n... [truncated]` : text;
    } catch {}
  }
  return '';
}
