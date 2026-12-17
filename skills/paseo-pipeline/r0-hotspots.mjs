#!/usr/bin/env node
// Read only declared contract metadata; never execute Verify commands.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain } from './lib/cli.mjs';
import { parseTasks } from './lib/tasks.mjs';
import { scanRequirements } from './lib/spec-scan.mjs';

export function runR0Hotspots(args = process.argv.slice(2), { quiet = false, cwd = process.cwd() } = {}) {
  if (!((args.length === 1 || (args.length === 3 && args[1] === '--final')) && !args[0].startsWith('-'))) {
    const err = 'Usage: r0-hotspots.mjs <change-dir> [--final <full-sha>]';
    if (!quiet) console.error(err);
    return { status: 2, stderr: err };
  }
  try {
    let data;
    if (args[1] === '--final') {
      const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
      const git = (...argv) => {
        const res = spawnSync('git', argv, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env });
        if (res.error || res.status !== 0) throw new Error(`git ${argv[0]} failed: ${res.error?.message || res.stderr.trim()}`);
        return res.stdout;
      };
      const repo = fs.realpathSync(git('rev-parse', '--show-toplevel').trim());
      const relative = path.relative(repo, fs.realpathSync(path.resolve(cwd, args[0]))).split(path.sep).join('/');
      const match = /^openspec\/changes\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(relative);
      if (!match || match[1].includes('..')) throw new Error('FINAL change path must be openspec/changes/<name> in the current repository');
      const sha = args[2];
      const len = { sha1: 40, sha256: 64 }[git('rev-parse', '--show-object-format').trim()] || 0;
      if (!len || sha.length !== len || !/^[0-9a-f]+$/.test(sha)) throw new Error('FINAL requires a full lowercase commit SHA');
      if (git('rev-parse', '--verify', `${sha}^{commit}`).trim() !== sha) throw new Error('SHA must identify a commit');
      const ref = `refs/heads/integration/${match[1]}`;
      const tip = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd, encoding: 'utf8', env });
      if (tip.status !== 0) throw new Error(`local branch ${ref} does not exist; FINAL summary needs the integration branch`);
      if (tip.stdout.trim() !== sha) throw new Error(`reviewed SHA must equal ${ref} tip`);
      const source = `${relative}/tasks.md`;
      const treeEntry = /^(100644|100755) blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(git('ls-tree', '-z', sha, '--', source));
      if (!treeEntry || treeEntry[3] !== source) throw new Error(`commit lacks regular file ${source}`);
      const { tasks, errors } = parseTasks(git('cat-file', 'blob', treeEntry[2]));
      data = {
        notice: 'Declared task metadata only, not validation or a review verdict. Manually assess cross-task interactions and undeclared risks; mechanical never exempts semantic review. Fields are normalized by parseTasks; review defaults to standard. No UI inference.',
        sha, source,
        tasks: tasks.map(({ id, title, line, checked, done, scenarios, scope, reads, depends, uses, interface: interfaces, riskSurface, verify, review }) =>
          ({ id, title, line, checked, done, scenarios, scope, reads, depends, uses, interface: interfaces, riskSurface, verify, review })),
        errors,
      };
    } else {
      const root = path.resolve(cwd, args[0]);
      const tasksPath = path.join(root, 'tasks.md');
      if (!fs.lstatSync(tasksPath).isFile()) throw new Error('tasks.md must be a regular file');
      const { tasks, errors } = parseTasks(fs.readFileSync(tasksPath, 'utf8'));
      const specsRoot = path.join(root, 'specs');
      if (!fs.lstatSync(specsRoot).isDirectory()) throw new Error('specs must be a directory');
      const files = [];
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const file = path.join(dir, e.name);
          if (e.isSymbolicLink()) throw new Error(`symlink in specs: ${path.relative(root, file)}`);
          if (e.isDirectory()) walk(file);
          else if (e.isFile() && e.name === 'spec.md') files.push(file);
        }
      };
      walk(specsRoot);
      if (!files.length) throw new Error('no specs/**/spec.md found');
      const requirements = [];
      for (const file of files) {
        const rel = path.relative(root, file).split(path.sep).join('/');
        for (const req of scanRequirements(fs.readFileSync(file, 'utf8'))) {
          if (req.section === 'MODIFIED' || req.section === 'REMOVED') requirements.push({ file: rel, line: req.line + 1, change: req.section, requirement: req.name });
        }
      }
      data = {
        notice: 'Unbound worktree draft, not tied to any commit. Declared metadata only; not complete analysis, call-site discovery, validation or a substitute for R0.',
        tasks: tasks.map(({ id, title, line, uses, interface: interfaces, riskSurface, verify }) => ({ id, title, line, uses, interface: interfaces, riskSurface, verify })),
        requirements, errors,
      };
    }
    if (!quiet) console.log(JSON.stringify(data, null, 2));
    return { status: data.errors.length ? 1 : 0, data, stderr: '' };
  } catch (error) {
    const err = `r0-hotspots: ${error.message}`;
    if (!quiet) console.error(err);
    return { status: 2, data: null, stderr: err };
  }
}

if (isMain(import.meta.url)) process.exitCode = runR0Hotspots().status;
