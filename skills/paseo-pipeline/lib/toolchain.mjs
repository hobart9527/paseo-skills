// Distinguishing uninstalled worktree dependencies (exit 36) from genuine test failures (exit 20).
import fs from 'node:fs';
import path from 'node:path';

const MISSING_MODULE = /Cannot find (?:package|module) ['"]([^'"]+)['"]|No module named ['"]?([\w.]+)['"]?/i;
const MISSING_COMMAND_AFTER = /command not found: ([\w@/.-]+)/i;
const MISSING_COMMAND_BEFORE = /([\w@/.-]+): (?:command )?not found/i;
const MISSING_FILE_BEFORE = /([\w@./-]+): No such file or directory/i;
const MISSING_FILE_AFTER = /no such file or directory: ([\w@./-]+)/i;
const DEPENDENCY_DIR = /(?:^|\/)(?:node_modules|\.venv|venv|\.tox|\.bun|vendor\/bundle)(?:\/|$)/i;
const SOURCE_ROOTS = ['', 'src', 'lib', 'app'];
const SOURCE_EXT = ['', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx'];

function isFirstParty(name, cwd) {
  if (name.startsWith('@')) return false;
  const top = name.split('.')[0];
  return SOURCE_ROOTS.some((r) => SOURCE_EXT.some((ext) => fs.existsSync(path.join(cwd, r, top + ext))));
}

const dependencyDir = (file) => (file && DEPENDENCY_DIR.test(file) ? file.match(DEPENDENCY_DIR)[0].replace(/^\/|\/$/g, '') : null);

export function missingDependency(output, cwd = process.cwd()) {
  const text = String(output || '');
  const mod = text.match(MISSING_MODULE);
  if (mod) {
    const name = mod[1] || mod[2];
    const isPath = /^[./]/.test(name) && !name.startsWith('@');
    return name && !isPath && !isFirstParty(name, cwd) ? name : null;
  }
  const after = text.match(MISSING_COMMAND_AFTER);
  if (after) return after[1].includes('/') ? null : after[1];
  const before = text.match(MISSING_COMMAND_BEFORE);
  if (before && !before[1].includes('/') && !/^\d+$/.test(before[1])) return before[1];
  const afterFile = text.match(MISSING_FILE_AFTER)?.[1];
  if (afterFile && DEPENDENCY_DIR.test(afterFile)) return dependencyDir(afterFile);
  return dependencyDir(text.match(MISSING_FILE_BEFORE)?.[1]);
}

const BOOTSTRAP_RULES = [
  [['pnpm-lock.yaml'], 'pnpm install --frozen-lockfile'],
  [['yarn.lock'], 'yarn install --immutable'],
  [['bun.lockb', 'bun.lock'], 'bun install --frozen-lockfile'],
  [['package-lock.json', 'package.json'], 'npm ci'],
  [['pyproject.toml', 'requirements.txt'], 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && export PATH="$PWD/.venv/bin:$PATH"'],
  [['go.mod'], 'go mod download'],
  [['Cargo.toml'], 'cargo fetch'],
];

export function dependencyHint(cwd = process.cwd()) {
  const rule = BOOTSTRAP_RULES.find(([files]) => files.some((f) => fs.existsSync(path.join(cwd, f))));
  return rule ? rule[1] : "the repository's documented install command";
}

export function dependencyMessage(name, cwd) {
  return [
    `cannot resolve "${name}"; this worktree has no installed dependencies.`,
    'This is an environment fault, not a test failure: a linked worktree does not inherit node_modules/.venv from the main checkout.',
    `Install once in this worktree: ${dependencyHint(cwd)} — or configure a Paseo workspace script so new worktrees bootstrap automatically.`,
    'Do not edit tests or the frozen Verify to work around it.',
  ].join(' ');
}
