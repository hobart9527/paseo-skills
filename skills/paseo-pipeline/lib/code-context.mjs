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

export function extractImportTargets(sourceText, relFile, repoRoot, knownFiles = null) {
  if (typeof sourceText !== 'string' || !sourceText.trim() || !relFile || !repoRoot) return [];
  const rawSpecs = new Set();
  for (const m of sourceText.matchAll(/(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?['"](\.[^'"\n]+)['"]|require\s*\(\s*['"](\.[^'"\n]+)['"]\s*\)/g)) {
    rawSpecs.add(m[1] || m[2]);
  }
  for (const m of sourceText.matchAll(/^\s*from\s+(\.[A-Za-z0-9_.]*)\s+import\b/gm)) {
    const dots = m[1].match(/^\.+/)?.[0]?.length || 1;
    const mod = m[1].slice(dots).replace(/\./g, '/');
    rawSpecs.add(`${'../'.repeat(Math.max(0, dots - 1)) || './'}${mod}`);
  }
  const exts = ['', '.mjs', '.js', '.ts', '.tsx', '.jsx', '.cjs', '.py', '/index.mjs', '/index.js', '/index.ts', '/index.tsx'];
  const baseDir = path.posix.dirname(String(relFile).replace(/\\/g, '/'));
  const fileExists = (rel) => (knownFiles ? knownFiles.has(rel) : fs.existsSync(path.join(repoRoot, rel)));
  const targets = [];
  for (const spec of rawSpecs) {
    const joined = path.posix.normalize(path.posix.join(baseDir, spec));
    if (joined.startsWith('..') || path.isAbsolute(joined)) continue;
    for (const ext of exts) {
      const cand = ext && joined.endsWith(ext) ? joined : `${joined}${ext}`;
      if (!isTestPath(cand) && fileExists(cand)) {
        if (!targets.includes(cand)) targets.push(cand);
        break;
      }
    }
  }
  return targets;
}

export function extractCoreBaselineInvariants(factsText, maxChars = 1600) {
  if (typeof factsText !== 'string' || !factsText.trim()) return '';
  const picked = [];
  for (const sec of factsText.split(/\n(?=##\s+)/)) {
    const lines = sec.split(/\r?\n/);
    const heading = lines[0] || '';
    if (!/^##\s+(?:Concept Owners|Invariants|Hotspots|Architecture|Guardrails|Verify)/i.test(heading)) continue;
    const body = lines.slice(1).filter((l) => l.trim() && !/^<!--.*-->$/.test(l.trim()));
    if (body.length) picked.push(`${heading}\n${body.join('\n')}`.trim());
  }
  const combined = picked.join('\n\n').trim();
  return combined.length > maxChars ? `${combined.slice(0, maxChars - 20)}\n... [truncated]` : combined;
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

function matchedScopeCodeFiles(repoRoot, scopePaths, preWalked = null) {
  if (!repoRoot || !fs.existsSync(repoRoot)) return { allFiles: [], matched: [] };
  const rawWalk = preWalked || walkRepoFiles(repoRoot, 250);
  const allFiles = rawWalk.filter((f) => !isTestPath(f) && CODE_EXTS.has(path.extname(f).toLowerCase()));
  const matched = [];
  for (const scope of scopePaths || []) {
    const norm = String(scope || '').replace(/\\/g, '/').replace(/\*+.*$/, '').replace(/\/+$/, '');
    if (!norm) continue;
    for (const f of allFiles) {
      if ((f === norm || f.startsWith(`${norm}/`) || f.startsWith(norm)) && !matched.includes(f)) matched.push(f);
    }
  }
  return { allFiles, matched, rawSet: new Set(rawWalk) };
}

function renderSignatureChunks(repoRoot, relFiles, maxTotalChars, sigLimit) {
  const chunks = [];
  let used = 0;
  for (const rel of relFiles.slice(0, 6)) {
    let text = '';
    try { text = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { continue; }
    const sigs = extractExportedSignatures(text, path.extname(rel), sigLimit);
    if (!sigs) continue;
    const chunk = `### ${rel}\n\`\`\`\n${sigs}\n\`\`\``;
    if (used + chunk.length > maxTotalChars) break;
    chunks.push(chunk);
    used += chunk.length;
  }
  return chunks.join('\n');
}

export function summarizeScopeSymbols(repoRoot, scopePaths = [], maxTotalChars = 1800, preWalked = null) {
  const { matched } = matchedScopeCodeFiles(repoRoot, scopePaths, preWalked);
  return renderSignatureChunks(repoRoot, matched, maxTotalChars, 12);
}

export function summarizeImportedSignatures(repoRoot, scopePaths = [], maxTotalChars = 1400, preWalked = null) {
  const { matched, rawSet } = matchedScopeCodeFiles(repoRoot, scopePaths, preWalked);
  if (!matched.length) return '';
  const owned = new Set(matched);
  const callees = [];
  for (const rel of matched.slice(0, 6)) {
    let text = '';
    try { text = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { continue; }
    for (const target of extractImportTargets(text, rel, repoRoot, rawSet)) {
      if (!owned.has(target) && !callees.includes(target)) callees.push(target);
    }
  }
  return callees.length ? renderSignatureChunks(repoRoot, callees, maxTotalChars, 10) : '';
}

export function generateRepoMap(repoRoot) {
  const root = path.resolve(repoRoot || process.cwd());
  const allFiles = walkRepoFiles(root, 250);
  const knownFiles = new Set(allFiles);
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

  const sourcePool = allFiles.filter((f) => !isTestPath(f) && !f.startsWith('openspec/') && !f.startsWith('docs/') && CODE_EXTS.has(path.extname(f).toLowerCase()));
  const inDegree = new Map();
  const textByFile = new Map();
  for (const rel of allFiles.filter((f) => !f.startsWith('openspec/') && CODE_EXTS.has(path.extname(f).toLowerCase()))) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    textByFile.set(rel, text);
    for (const target of extractImportTargets(text, rel, root, knownFiles)) {
      inDegree.set(target, (inDegree.get(target) || 0) + 1);
    }
  }
  const scoreOf = (rel) => (inDegree.get(rel) || 0) * 3 + (churnCounts.get(rel) || 0);
  const sourceCandidates = [...sourcePool]
    .sort((a, b) => scoreOf(b) - scoreOf(a) || a.localeCompare(b))
    .slice(0, 12);
  const moduleLines = [];
  for (const rel of sourceCandidates) {
    const text = textByFile.get(rel) ?? '';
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
