// Deterministic Code-Signature & Living Repo-Map Compiler for JIT briefs.
import fs from 'node:fs';
import path from 'node:path';
import { commonGitDir, runGit } from './git.mjs';
import { isTestPath, walkFiles } from './paths.mjs';
import { readJsonObject } from './hook-core.mjs';

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.turbo', '__pycache__', '.venv', 'venv', 'target']);
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs']);
const JS_SIG_RE = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z_$][\w$]*(?:\s*<[^>]*>)?\s*\(|class\s+[A-Za-z_$][\w$]*|const\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+)?\s*=|type\s+[A-Za-z_$][\w$]*|interface\s+[A-Za-z_$][\w$]*|enum\s+[A-Za-z_$][\w$]*)/;
const SIG_BY_EXT = {
  '.py': /^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)]*\)|^class\s+[A-Za-z_]\w*/,
  '.go': /^(?:func\s+(?:\([^)]+\)\s*)?[A-Z]\w*\s*\([^)]*\)|type\s+[A-Z]\w*\s+(?:struct|interface))/,
  '.rs': /^pub(?:\([^)]+\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+[A-Za-z_]\w*/,
};

const LARGE_FILE_LINES = 400;
const JS_INDEXED_SYM_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+[A-Za-z_$][\w$]*(?:\s*<[^>]*>)?\s*\(|class\s+[A-Za-z_$][\w$]*|(?:const|let)\s+[A-Za-z_$][\w$]*\s*(?::\s*[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+)?\s*=>|type\s+[A-Za-z_$][\w$]*|interface\s+[A-Za-z_$][\w$]*|enum\s+[A-Za-z_$][\w$]*)/;

export function extractLineIndexedSymbols(sourceText, ext = '.js', maxLines = 30) {
  if (typeof sourceText !== 'string' || !sourceText.trim()) return '';
  const lowExt = String(ext || '').toLowerCase();
  const sigRe = SIG_BY_EXT[lowExt] || JS_INDEXED_SYM_RE;
  const lines = sourceText.split(/\r?\n/);
  const out = [];
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (/^\s{5,}/.test(rawLine)) continue;
    const trimmed = rawLine.trimEnd();
    if (!sigRe.test(trimmed)) continue;
    if (out.length >= maxLines) { truncated = true; break; }
    let compact = trimmed.replace(/\{\s*$/, '').trim();
    if (compact.length > 120) compact = `${compact.slice(0, 117)}...`;
    out.push(`L${i + 1}: ${compact}`);
  }
  if (truncated) out.push(`... [truncated at ${maxLines} symbols; ${lines.length} total lines]`);
  return out.join('\n');
}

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

export const walkRepoFiles = (repoRoot, maxFiles = 250) => walkFiles(repoRoot, { skipDirs: IGNORE_DIRS, skipHidden: true, sort: true, maxFiles });

export function extractImportTargets(sourceText, relFile, repoRoot, knownFiles = null) {
  if (typeof sourceText !== 'string' || !sourceText.trim() || !relFile || !repoRoot) return [];
  const rawSpecs = new Set();
  for (const m of sourceText.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"\n]+)['"]|require\s*\(\s*['"](\.[^'"\n]+)['"]\s*\)/g)) rawSpecs.add(m[1] || m[2]);
  for (const m of sourceText.matchAll(/^\s*from\s+(\.[A-Za-z0-9_.]*)\s+import\b/gm)) {
    const dots = m[1].match(/^\.+/)?.[0]?.length || 1;
    rawSpecs.add(`${'../'.repeat(Math.max(0, dots - 1)) || './'}${m[1].slice(dots).replace(/\./g, '/')}`);
  }
  const exts = ['', '.mjs', '.js', '.ts', '.tsx', '.jsx', '.cjs', '.py', '/index.mjs', '/index.js', '/index.ts', '/index.tsx'];
  const tsMap = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts', '.ts'], '.jsx': ['.tsx'] };
  const baseDir = path.posix.dirname(String(relFile).replace(/\\/g, '/'));
  const fileExists = (rel) => {
    if (knownFiles && knownFiles.has(rel)) return true;
    try { return fs.statSync(path.join(repoRoot, rel)).isFile(); } catch { return false; }
  };
  const targets = [];
  for (const spec of rawSpecs) {
    const joined = path.posix.normalize(path.posix.join(baseDir, spec));
    if (joined.startsWith('..') || path.isAbsolute(joined)) continue;
    const specExt = path.posix.extname(joined);
    const mapped = tsMap[specExt] ? tsMap[specExt].map((e) => joined.slice(0, -specExt.length) + e) : [];
    const candidates = [...mapped, ...exts.map((ext) => (ext && joined.endsWith(ext) ? joined : `${joined}${ext}`))];
    for (const cand of candidates) {
      if (!isTestPath(cand) && fileExists(cand)) { if (!targets.includes(cand)) targets.push(cand); break; }
    }
  }
  return targets;
}

const isScopeCodeFile = (rel) => !isTestPath(rel) && CODE_EXTS.has(path.extname(rel).toLowerCase());

function matchedScopeCodeFiles(repoRoot, scopePaths, preWalked = null) {
  if (!repoRoot || !fs.existsSync(repoRoot)) return { matched: [], rawSet: new Set() };
  const matched = [];
  const seen = new Set();
  const rawSet = new Set(preWalked || []);
  const addMatch = (rel) => {
    if (rel && !seen.has(rel) && isScopeCodeFile(rel)) {
      seen.add(rel);
      matched.push(rel);
    }
  };
  let fallbackWalk = null;
  const getFallbackFiles = () => {
    if (!fallbackWalk) {
      const raw = preWalked || walkRepoFiles(repoRoot, 250);
      for (const f of raw) rawSet.add(f);
      fallbackWalk = raw.filter(isScopeCodeFile);
    }
    return fallbackWalk;
  };
  for (const rawScope of scopePaths || []) {
    const scopeStr = String(rawScope || '').replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '');
    const hasGlob = scopeStr.includes('*');
    const norm = scopeStr.replace(/\*+.*$/, '').replace(/\/+$/, '');
    if (!norm) continue;
    const normPosix = path.posix.normalize(norm);
    if (normPosix.startsWith('..') || path.isAbsolute(normPosix)) continue;
    const cleanNorm = normPosix === '.' ? '' : normPosix;
    if (!hasGlob) {
      const abs = cleanNorm ? path.join(repoRoot, cleanNorm) : repoRoot;
      let st = null;
      try { st = fs.statSync(abs); } catch {}
      if (st?.isFile()) {
        rawSet.add(cleanNorm);
        addMatch(cleanNorm);
        continue;
      }
      if (st?.isDirectory()) {
        for (const sub of walkFiles(abs, { skipDirs: IGNORE_DIRS, skipHidden: true, sort: true })) {
          const rel = cleanNorm ? `${cleanNorm}/${sub}` : sub;
          rawSet.add(rel);
          addMatch(rel);
        }
        continue;
      }
    }
    if (hasGlob && cleanNorm) {
      const parentRel = scopeStr.replace(/\*+.*$/, '').endsWith('/') ? cleanNorm : path.posix.dirname(cleanNorm);
      const parentClean = parentRel === '.' ? '' : parentRel;
      const parentAbs = parentClean ? path.join(repoRoot, parentClean) : repoRoot;
      let parentSt = null;
      try { parentSt = fs.statSync(parentAbs); } catch {}
      if (parentSt?.isDirectory()) {
        for (const sub of walkFiles(parentAbs, { skipDirs: IGNORE_DIRS, skipHidden: true, sort: true })) {
          const rel = parentClean ? `${parentClean}/${sub}` : sub;
          rawSet.add(rel);
          if (rel === cleanNorm || rel.startsWith(`${cleanNorm}/`) || rel.startsWith(cleanNorm)) addMatch(rel);
        }
        continue;
      }
    }
    for (const f of getFallbackFiles()) {
      if (!cleanNorm || f === cleanNorm || f.startsWith(`${cleanNorm}/`)) addMatch(f);
    }
  }
  return { matched, rawSet };
}

function renderSignatureChunks(repoRoot, relFiles, maxTotalChars, sigLimit, textCache = null) {
  const chunks = [];
  let used = 0;
  for (const rel of relFiles.slice(0, 6)) {
    let text = textCache?.get(rel);
    if (text === undefined) {
      try { text = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); textCache?.set(rel, text); } catch { continue; }
    }
    const lineCount = text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
    const isLarge = lineCount > LARGE_FILE_LINES;
    const sigs = isLarge
      ? (extractLineIndexedSymbols(text, path.extname(rel), Math.max(sigLimit, 24)) || extractExportedSignatures(text, path.extname(rel), sigLimit))
      : extractExportedSignatures(text, path.extname(rel), sigLimit);
    if (!sigs) continue;
    const heading = isLarge ? `### ${rel} (${lineCount} lines — large file; Read(offset, limit) by line index)` : `### ${rel}`;
    const sep = chunks.length ? 1 : 0;
    const rem = maxTotalChars - used - sep;
    let chunk = `${heading}\n\`\`\`\n${sigs}\n\`\`\``;
    if (chunk.length > rem) {
      const overhead = heading.length + 10; // "\n```\n\n```"
      const sigLines = sigs.split(/\r?\n/);
      const kept = [];
      let bodyLen = 0;
      for (const line of sigLines) {
        const nextLen = bodyLen + (kept.length ? 1 : 0) + line.length;
        const suffixLen = kept.length + 1 < sigLines.length ? 28 : 0;
        if (overhead + nextLen + suffixLen > rem) break;
        kept.push(line);
        bodyLen = nextLen;
      }
      if (!kept.length) break;
      const omitted = sigLines.length - kept.length;
      if (omitted > 0) kept.push(`... [${omitted} more symbols]`);
      chunk = `${heading}\n\`\`\`\n${kept.join('\n')}\n\`\`\``;
      if (chunk.length > rem) break;
    }
    chunks.push(chunk);
    used += sep + chunk.length;
  }
  return chunks.join('\n');
}

export function summarizeScopeSymbols(repoRoot, scopePaths = [], maxTotalChars = 1800, preWalked = null, textCache = null) {
  return renderSignatureChunks(repoRoot, matchedScopeCodeFiles(repoRoot, scopePaths, preWalked).matched, maxTotalChars, 12, textCache);
}

export function extractScopeReadDependencies(repoRoot, scopePaths = [], preWalked = null, textCache = null) {
  const { matched, rawSet } = matchedScopeCodeFiles(repoRoot, scopePaths, preWalked);
  if (!matched.length) return [];
  const owned = new Set(matched);
  const deps = new Set();
  for (const rel of matched) {
    let text = textCache?.get(rel);
    if (text === undefined) {
      try { text = fs.readFileSync(path.join(repoRoot, rel), 'utf8'); textCache?.set(rel, text); } catch { continue; }
    }
    for (const target of extractImportTargets(text, rel, repoRoot, rawSet)) {
      if (!owned.has(target)) deps.add(target);
    }
  }
  return [...deps].sort();
}

export function summarizeImportedSignatures(repoRoot, scopePaths = [], maxTotalChars = 1400, preWalked = null, textCache = null) {
  const callees = extractScopeReadDependencies(repoRoot, scopePaths, preWalked, textCache);
  return callees.length ? renderSignatureChunks(repoRoot, callees, maxTotalChars, 10, textCache) : '';
}

export function generateRepoMap(repoRoot) {
  const root = path.resolve(repoRoot || process.cwd());
  const allFiles = walkRepoFiles(root, 250);
  const knownFiles = new Set(allFiles);
  const topDirs = [...new Set(allFiles.filter((f) => f.includes('/')).map((f) => f.split('/')[0]))].slice(0, 15);
  const pkg = readJsonObject(path.join(root, 'package.json'));
  const scripts = Object.entries(pkg?.scripts || {}).filter(([k]) => /^(?:test|check|lint|typecheck|build|verify)/.test(k)).slice(0, 8).map(([k, v]) => `- \`${k}\`: \`${String(v).slice(0, 90)}\``);

  const churnCounts = new Map();
  const logRes = runGit(root, ['log', '-n', '30', '--name-only', '--format=']);
  if (logRes.status === 0 && logRes.stdout) {
    for (const line of logRes.stdout.split(/\r?\n/)) {
      const clean = line.trim();
      if (clean && !clean.startsWith('openspec/')) churnCounts.set(clean, (churnCounts.get(clean) || 0) + 1);
    }
  }
  const hotspots = [...churnCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([f, c]) => `- \`${f}\` (${c} recent touches)`);

  const sourcePool = allFiles.filter((f) => !isTestPath(f) && !f.startsWith('openspec/') && !f.startsWith('docs/') && CODE_EXTS.has(path.extname(f).toLowerCase()));
  const [inDegree, textByFile] = [new Map(), new Map()];
  for (const rel of allFiles.filter((f) => !f.startsWith('openspec/') && CODE_EXTS.has(path.extname(f).toLowerCase()))) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    textByFile.set(rel, text);
    for (const t of extractImportTargets(text, rel, root, knownFiles)) inDegree.set(t, (inDegree.get(t) || 0) + 1);
  }
  const scoreOf = (rel) => (inDegree.get(rel) || 0) * 3 + (churnCounts.get(rel) || 0);
  const sourceCandidates = [...sourcePool].sort((a, b) => scoreOf(b) - scoreOf(a) || a.localeCompare(b)).slice(0, 12);
  const moduleLines = sourceCandidates.map((rel) => {
    const sigs = extractExportedSignatures(textByFile.get(rel) ?? '', path.extname(rel), 5);
    return sigs ? `### ${rel}\n\`\`\`\n${sigs}\n\`\`\`` : `- \`${rel}\``;
  });

  let markdown = [
    '# Living Repo Map', '',
    `- Top-level directories: ${topDirs.map((d) => `\`${d}\``).join(', ') || 'none'}`,
    `- Sampled files: ${allFiles.length}`, '',
    ...(scripts.length ? ['## Verification Scripts', ...scripts, ''] : []),
    ...(hotspots.length ? ['## Recent Churn Hotspots', ...hotspots, ''] : []),
    ...(moduleLines.length ? ['## Core Module Signatures', ...moduleLines, ''] : []),
  ].join('\n');
  if (markdown.length > 7800) markdown = `${markdown.slice(0, 7770)}\n... [repo-map truncated]\n`;
  return { markdown, topDirs, fileCount: allFiles.length, hotspots: hotspots.length, sampledModules: sourceCandidates.length };
}

export function loadRepoMap(repoRoot, maxChars = 4000) {
  const cDir = commonGitDir(repoRoot);
  const candidates = [
    ...(cDir ? [path.join(cDir, 'paseo-repo-map.md')] : []),
    path.join(repoRoot, 'openspec', 'repo-map.md'),
    path.join(repoRoot, 'docs', 'repo-map.md'),
  ];
  for (const p of candidates) {
    try {
      const text = fs.readFileSync(p, 'utf8').trim();
      if (text) return text.length > maxChars ? `${text.slice(0, maxChars - 20)}\n... [truncated]` : text;
    } catch {}
  }
  return '';
}
