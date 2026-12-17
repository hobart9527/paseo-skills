// Single-pass OpenSpec scenario & requirement scanner (O(S+F) indexed collision detection).
import fs from 'node:fs';
import path from 'node:path';
import { realOrResolved } from './paths.mjs';

const FENCE_MARKER = /^ {0,3}(`{3,}|~{3,})/;
const SCEN_RE = /^#{3,6}\s+Scenario\s*:\s*(SCEN-[A-Za-z0-9-]+)(.*)$/i;
const SCEN_VERIFY = /^\s*[-*]\s*\*\*Verify:\*\*\s*(\S.*?)\s*$/i;
const REQUIREMENT_SECTION = /^(?:ADDED|MODIFIED|REMOVED|RENAMED) Requirements$/i;
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

export function visibleLines(markdown, rawLines = null) {
  const lines = rawLines ?? markdown.split(/\r?\n/);
  const out = [];
  let fence = null;
  let comment = false;
  for (let rawIndex = 0; rawIndex < lines.length; rawIndex += 1) {
    let line = lines[rawIndex];
    if (!fence && (comment || !FENCE_MARKER.test(line))) {
      let visible = '';
      while (line) {
        if (comment) {
          const end = line.indexOf('-->');
          if (end < 0) break;
          comment = false;
          line = line.slice(end + 3);
        } else {
          const start = line.indexOf('<!--');
          if (start < 0) { visible += line; break; }
          visible += line.slice(0, start);
          line = line.slice(start + 4);
          comment = true;
        }
      }
      line = visible;
    }
    const marker = line.match(FENCE_MARKER);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^\s*$/.test(line.slice(marker[0].length))) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    out.push({ text: line, rawIndex });
  }
  return out;
}

export function comparedBody(markdown, index, visible = null, rawLines = null) {
  const raw = rawLines ?? markdown.split(/\r?\n/);
  const entries = visible ?? visibleLines(markdown, raw);
  const self = (raw[index] || '').match(/^(#{1,6})\s/);
  if (!self) return '';
  const level = self[1].length;
  let boundary = raw.length;
  for (const entry of entries) {
    if (entry.rawIndex <= index) continue;
    const h = entry.text.match(/^(#{1,6})\s/);
    if (h && h[1].length <= level) { boundary = entry.rawIndex; break; }
  }
  const body = raw.slice(index + 1, boundary);
  while (body[0] === '') body.shift();
  while (body.at(-1) === '') body.pop();
  return body.join('\n');
}

export function scanScenarios(markdown) {
  const raw = markdown.split(/\r?\n/);
  const entries = visibleLines(markdown, raw);
  const found = [];
  let section = '';
  for (const { text, rawIndex } of entries) {
    const heading = text.match(/^##\s+(.+?)\s*$/);
    if (heading) { section = heading[1]; continue; }
    const match = text.match(SCEN_RE);
    if (match) found.push({ id: match[1].toUpperCase(), title: match[2].replace(/^[ \t]+/, ''), body: comparedBody(markdown, rawIndex, entries, raw), section, line: rawIndex });
  }
  return found;
}

export function scanScenVerify(markdown) {
  const found = [];
  let current = null;
  for (const { text } of visibleLines(markdown)) {
    if (/^#{1,6}\s/.test(text)) {
      if (current) found.push(current);
      const match = text.match(SCEN_RE);
      current = match ? { id: match[1].toUpperCase(), verify: null } : null;
      continue;
    }
    if (current && !current.verify) {
      const v = text.match(SCEN_VERIFY);
      if (v) current.verify = v[1];
    }
  }
  if (current) found.push(current);
  return found;
}

export function scanRequirements(markdown) {
  const found = [];
  let section = null;
  for (const { text, rawIndex } of visibleLines(markdown)) {
    const heading = text.match(/^ {0,3}##\s+(.+?)\s*#*\s*$/);
    if (heading) { section = REQUIREMENT_SECTION.exec(heading[1]) ? heading[1].split(/\s+/)[0].toUpperCase() : null; continue; }
    const match = text.match(/^ {0,3}###\s+Requirement\s*:\s*(.+?)\s*#*\s*$/i);
    if (section && match) found.push({ section, name: match[1], line: rawIndex });
  }
  return found;
}

/** O(F) external scenario index shared by analyzeSpecTree and scenarios-report. */
export function indexExternalScenarios(specTree, repoRoot = null) {
  const byId = new Map();
  const addSource = (sources, baseline) => {
    for (const { file, text } of sources || []) {
      const rel = repoRoot ? path.relative(repoRoot, file).split(path.sep).join('/') : file;
      for (const found of scanScenarios(text)) {
        (byId.get(found.id) ?? byId.set(found.id, []).get(found.id)).push({
          file: rel, rawFile: file, baseline, title: found.title, body: found.body,
        });
      }
    }
  };
  addSource(specTree.baseline, true);
  addSource(specTree.others, false);
  return byId;
}

export function classifyScenCollisions({ declared, declaredSection, declaredTitle, declaredBody, external }) {
  const [blocking, advisories] = [[], []];
  for (const scen of declared.keys()) {
    const currentAllowed = /^(?:MODIFIED|REMOVED) Requirements$/i.test(declaredSection.get(scen) || '');
    const same = (hit) => hit.title === (declaredTitle.get(scen) || '') && hit.body === (declaredBody.get(scen) || '');
    const hits = external.get(scen) || [];
    const collision = hits.find((hit) => (hit.baseline ? !currentAllowed : !same(hit)));
    if (collision) blocking.push(`COLLIDING_SCEN ${scen}: already declared in ${collision.file}`);
    for (const hit of hits) {
      if (!hit.baseline && same(hit)) {
        advisories.push(`ADVISORY_SHARED_SCEN ${scen}: ${hit.file} declares the same scenario text; confirm archive/merge order with that change before CP-1`);
      }
    }
  }
  return { blocking, advisories };
}

export function analyzeSpecTree({ specTree, changeDir, repoRoot = null }) {
  const [declared, declaredSection, declaredTitle, declaredBody, duplicates] = [new Map(), new Map(), new Map(), new Map(), []];
  for (const { file, text } of specTree.current) {
    for (const found of scanScenarios(text)) {
      const source = path.relative(changeDir, file);
      if (declared.has(found.id)) duplicates.push(`DUPLICATE_SCEN ${found.id}: declared in ${declared.get(found.id)} and ${source}`);
      else {
        declared.set(found.id, source);
        declaredSection.set(found.id, found.section);
        declaredTitle.set(found.id, found.title);
        declaredBody.set(found.id, found.body);
      }
    }
  }
  const problems = (specTree.problems || []).map((p) => ({ ...p, blocking: `UNREADABLE_SPEC ${p.path}: ${p.reason}` }));
  let [collisions, advisories] = [[], []];
  if (repoRoot) {
    ({ blocking: collisions, advisories } = classifyScenCollisions({
      declared, declaredSection, declaredTitle, declaredBody,
      external: indexExternalScenarios(specTree, repoRoot),
    }));
  }
  return { declared, duplicates, collisions, advisories, problems };
}

export function findStaleChanges(repoRoot, currentChange = null, { threshold = 3 } = {}) {
  if (!repoRoot) return { count: 0, names: [], advisory: null };
  let entries;
  try { entries = fs.readdirSync(path.join(repoRoot, 'openspec', 'changes'), { withFileTypes: true }); }
  catch { return { count: 0, names: [], advisory: null }; }
  const names = entries.filter((e) => e.isDirectory() && e.name !== 'archive' && e.name !== currentChange).map((e) => e.name).sort();
  const count = names.length;
  const advisory = count > threshold
    ? `ADVISE_ARCHIVE_STALE: ${count} other unarchived change(s) under openspec/changes/ (${names.slice(0, 5).join(', ')}${count > 5 ? ', ...' : ''}); run \`openspec archive <name> -y\` on merged changes to avoid SCEN/requirement collisions`
    : null;
  return { count, names, advisory };
}

export function capabilityOf(specsDir, file) {
  const rel = path.relative(specsDir, file).split(path.sep).join('/');
  return rel.endsWith('/spec.md') ? rel.slice(0, -'/spec.md'.length) : rel.replace(/\.md$/i, '');
}

function classifyFailure(file, error, directory = false) {
  if (!ABSENT_CODES.has(error.code)) return { kind: 'unreadable', path: file, reason: error.message, directory };
  try { fs.lstatSync(file); return { kind: 'unreadable', path: file, reason: error.message, directory }; }
  catch (probe) { return ABSENT_CODES.has(probe.code) ? null : { kind: 'unreadable', path: file, reason: probe.message, directory }; }
}

function walkSpecDir(dir, matchLeaf, base, files, problems, extra = null) {
  const display = (p, isDir) => `${path.relative(base, p).split(path.sep).join('/')}${isDir ? '/' : ''}`;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) {
    const p = classifyFailure(dir, err, true);
    if (p) problems.push({ path: display(p.path, true), kind: 'unreadable', reason: p.reason });
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() && !matchLeaf(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkSpecDir(full, matchLeaf, base, files, problems, extra);
    else {
      try {
        const text = fs.readFileSync(full, 'utf8');
        files.push(extra ? { ...extra, file: full, text } : { file: full, text });
      } catch (err) {
        const p = classifyFailure(full, err, false);
        if (p) problems.push({ path: display(p.path, false), kind: 'unreadable', reason: p.reason });
      }
    }
  }
}

export function loadSpecTree({ repoRoot = null, changeDir, excludeName = null }) {
  const base = repoRoot ?? changeDir;
  const isMd = (n) => n.endsWith('.md');
  const snapshot = { current: [], baseline: [], others: [], problems: [] };
  walkSpecDir(path.join(changeDir, 'specs'), (n) => n === 'spec.md', base, snapshot.current, snapshot.problems);
  if (!repoRoot) return snapshot;

  walkSpecDir(path.join(repoRoot, 'openspec', 'specs'), isMd, base, snapshot.baseline, snapshot.problems);

  const changesPath = path.join(repoRoot, 'openspec', 'changes');
  let entries;
  try { entries = fs.readdirSync(changesPath, { withFileTypes: true }); }
  catch (err) {
    const p = classifyFailure(changesPath, err, true);
    if (p) snapshot.problems.push({ path: `${path.relative(base, p.path).split(path.sep).join('/')}/`, kind: 'unreadable', reason: p.reason });
    return snapshot;
  }
  const currentReal = realOrResolved(changeDir);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(changesPath, entry.name);
    if (realOrResolved(dir) === currentReal || (excludeName && entry.name === excludeName)) continue;
    walkSpecDir(path.join(dir, 'specs'), isMd, base, snapshot.others, snapshot.problems, { change: entry.name });
  }
  return snapshot;
}
