// Spec scanning for `freeze-check`, `tier2-verify`, `brief`, and `namespace`.
import fs from 'node:fs';
import path from 'node:path';
import { realOrResolved } from './paths.mjs';

const FENCE_MARKER = /^ {0,3}(`{3,}|~{3,})/;

export function visibleLines(markdown) {
  const out = [];
  let fence = null;
  let comment = false;
  for (const [rawIndex, original] of markdown.split(/\r?\n/).entries()) {
    let line = original;
    if (!fence && !(!fence && !comment && FENCE_MARKER.test(original))) {
      let visible = '';
      while (line) {
        if (comment) {
          const end = line.indexOf('-->');
          if (end < 0) break;
          comment = false;
          line = line.slice(end + 3);
        } else {
          const start = line.indexOf('<!--');
          if (start < 0) {
            visible += line;
            break;
          }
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
    if (marker) {
      fence = marker[1];
      continue;
    }
    out.push({ text: line, rawIndex });
  }
  return out;
}

export function comparedBody(markdown, index, visible = visibleLines(markdown)) {
  const raw = markdown.split(/\r?\n/);
  const self = (raw[index] || '').match(/^(#{1,6})\s/);
  if (!self) return '';
  const level = self[1].length;
  let boundary = raw.length;
  for (const entry of visible) {
    if (entry.rawIndex <= index) continue;
    const heading = entry.text.match(/^(#{1,6})\s/);
    if (heading && heading[1].length <= level) {
      boundary = entry.rawIndex;
      break;
    }
  }
  const body = raw.slice(index + 1, boundary);
  while (body[0] === '') body.shift();
  while (body.at(-1) === '') body.pop();
  return body.join('\n');
}

export function scanScenarios(markdown) {
  const entries = visibleLines(markdown);
  const found = [];
  let section = '';
  for (const { text, rawIndex } of entries) {
    const heading = text.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      section = heading[1];
      continue;
    }
    const match = text.match(/^#{3,6}\s+Scenario\s*:\s*(SCEN-[A-Za-z0-9-]+)(.*)$/i);
    if (match) found.push({ id: match[1].toUpperCase(), title: match[2].replace(/^[ \t]+/, ''), body: comparedBody(markdown, rawIndex, entries), section, line: rawIndex });
  }
  return found;
}

const SCEN_VERIFY = /^\s*[-*]\s*\*\*Verify:\*\*\s*(\S.*?)\s*$/i;
export function scanScenVerify(markdown) {
  const found = [];
  let current = null;
  for (const { text } of visibleLines(markdown)) {
    if (/^#{1,6}\s/.test(text)) {
      if (current) found.push(current);
      const match = text.match(/^#{3,6}\s+Scenario\s*:\s*(SCEN-[A-Za-z0-9-]+)(.*)$/i);
      current = match ? { id: match[1].toUpperCase(), verify: null } : null;
      continue;
    }
    if (current && !current.verify) {
      const verify = text.match(SCEN_VERIFY);
      if (verify) current.verify = verify[1];
    }
  }
  if (current) found.push(current);
  return found;
}

const REQUIREMENT_SECTION = /^(?:ADDED|MODIFIED|REMOVED|RENAMED) Requirements$/i;
export function scanRequirements(markdown) {
  const found = [];
  let section = null;
  for (const { text, rawIndex } of visibleLines(markdown)) {
    const heading = text.match(/^ {0,3}##\s+(.+?)\s*#*\s*$/);
    if (heading) {
      section = REQUIREMENT_SECTION.exec(heading[1]) ? heading[1].split(/\s+/)[0].toUpperCase() : null;
      continue;
    }
    const match = text.match(/^ {0,3}###\s+Requirement\s*:\s*(.+?)\s*#*\s*$/i);
    if (section && match) found.push({ section, name: match[1], line: rawIndex });
  }
  return found;
}

export function classifyScenCollisions({ declared, declaredSection, declaredTitle, declaredBody, external }) {
  const blocking = [];
  const advisories = [];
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
  let collisions = [];
  let advisories = [];
  if (repoRoot) {
    const external = new Map();
    const baselineFiles = new Set((specTree.baseline || []).map((s) => s.file));
    for (const { file, text } of [...(specTree.baseline || []), ...(specTree.others || [])]) {
      for (const found of scanScenarios(text)) {
        (external.get(found.id) ?? external.set(found.id, []).get(found.id)).push({
          file: path.relative(repoRoot, file), baseline: baselineFiles.has(file), title: found.title, body: found.body,
        });
      }
    }
    ({ blocking: collisions, advisories } = classifyScenCollisions({ declared, declaredSection, declaredTitle, declaredBody, external }));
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

export function flattenFiles(node, match, out = []) {
  if (node.kind === 'dir') for (const c of node.children) flattenFiles(c, match, out);
  else if (node.kind === 'file' && match(node.path.slice(node.path.lastIndexOf('/') + 1))) out.push(node);
  return out;
}

export function treeProblems(node, out = []) {
  if (node.kind === 'unreadable') out.push(node);
  else if (node.kind === 'dir') for (const c of node.children) treeProblems(c, out);
  return out;
}

const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);
function classifyFailure(file, error) {
  if (!ABSENT_CODES.has(error.code)) return { kind: 'unreadable', path: file, reason: error.message, directory: false };
  try {
    fs.lstatSync(file);
    return { kind: 'unreadable', path: file, reason: error.message, directory: false };
  } catch (probeError) {
    return ABSENT_CODES.has(probeError.code) ? { kind: 'absent' }
      : { kind: 'unreadable', path: file, reason: probeError.message, directory: false };
  }
}

function listDir(dir) {
  try { return { kind: 'dir', path: dir, entries: fs.readdirSync(dir, { withFileTypes: true }) }; }
  catch (error) {
    const state = classifyFailure(dir, error);
    return state.kind === 'unreadable' ? { ...state, directory: true } : state;
  }
}

function readTree(dir, matchLeaf) {
  const listed = listDir(dir);
  if (listed.kind !== 'dir') return listed;
  const children = listed.entries
    .filter((e) => e.isDirectory() || matchLeaf(e.name))
    .map((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return readTree(full, matchLeaf);
      try { return { kind: 'file', path: full, text: fs.readFileSync(full, 'utf8') }; }
      catch (error) { return classifyFailure(full, error); }
    });
  return { kind: 'dir', path: dir, children };
}

export function loadSpecTree({ repoRoot = null, changeDir, excludeName = null }) {
  const base = repoRoot ?? changeDir;
  const display = (node) => `${path.relative(base, node.path).split(path.sep).join('/')}${node.directory ? '/' : ''}`;
  const problemsOf = (node) => treeProblems(node).map((p) => ({ path: display(p), kind: 'unreadable', reason: p.reason }));
  const sourcesOf = (tree, match, annotate = (s) => s) => flattenFiles(tree, match, []).map((n) => annotate({ file: n.path, text: n.text }));
  const isMd = (name) => name.endsWith('.md');

  const currentTree = readTree(path.join(changeDir, 'specs'), (name) => name === 'spec.md');
  const snapshot = { current: sourcesOf(currentTree, (n) => n === 'spec.md'), baseline: [], others: [], problems: problemsOf(currentTree) };
  if (!repoRoot) return snapshot;

  const baselineTree = readTree(path.join(repoRoot, 'openspec', 'specs'), isMd);
  snapshot.baseline = sourcesOf(baselineTree, isMd);
  snapshot.problems.push(...problemsOf(baselineTree));

  const changes = listDir(path.join(repoRoot, 'openspec', 'changes'));
  if (changes.kind === 'unreadable') snapshot.problems.push({ path: display(changes), kind: 'unreadable', reason: changes.reason });
  if (changes.kind !== 'dir') return snapshot;
  const currentReal = realOrResolved(changeDir);
  for (const entry of changes.entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(changes.path, entry.name);
    if (realOrResolved(dir) === currentReal || (excludeName && entry.name === excludeName)) continue;
    const specsTree = readTree(path.join(dir, 'specs'), isMd);
    snapshot.others.push(...sourcesOf(specsTree, isMd, (s) => ({ change: entry.name, ...s })));
    snapshot.problems.push(...problemsOf(specsTree));
  }
  return snapshot;
}
