import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runFreezeCheck } from '../freeze-check.mjs';
import { parseTasks } from '../lib/tasks.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.com' },
}).trim();

const SPEC = (n) => `## ADDED Requirements\n### Requirement: R${n}\n#### Scenario: SCEN-C${n}-01 behaves\n- **WHEN** a\n- **THEN** b\n`;

function task(id, n, { uses, depends, est = 'M', review = 'standard', scope, extra = [], kind, scen } = {}) {
  return [
    `- [ ] ${n}.1 ${id} Slice ${id}`,
    ...(kind ? [] : []),
    `  - ${uses ? `Uses: ${uses}` : `Depends on: ${depends || 'none'}`}`,
    `  - Write scope: ${scope}`,
    ...(kind === 'skeleton' ? ['  - Interface: src/types/shared.ts#Shared'] : []),
    `  - Entry: \`${id.toLowerCase()}\``,
    `  - Est: ${est}`,
    ...(kind ? [`  - Kind: ${kind}`] : []),
    `  - Review: ${review}`,
    `  - Verify with: \`node --test test/${id.toLowerCase()}.test.mjs\``,
    `  - Scenarios: ${scen ?? 'none'}`,
    ...extra,
  ].join('\n');
}

function makeChange({ tasks, r0 = null, facts = '# facts\n' }) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-lean-'));
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  const dir = path.join(repo, 'openspec', 'changes', 'demo');
  fs.mkdirSync(path.join(dir, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), 'schema: paseo-pipeline-v2\n');
  fs.writeFileSync(path.join(dir, 'baseline-facts.md'), facts);
  for (let i = 1; i <= 3; i += 1) {
    fs.mkdirSync(path.join(dir, 'specs', `c${i}`), { recursive: true });
    fs.writeFileSync(path.join(dir, 'specs', `c${i}`, 'spec.md'), SPEC(i));
  }
  fs.writeFileSync(path.join(dir, 'tasks.md'), `# Tasks\n\n${tasks.join('\n\n')}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'contract');
  if (r0) {
    const sha = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'review.md'), `${r0(sha)}\n`);
  }
  return dir;
}

const lean = () => [
  task('T-01', 1, { scope: 'src/types/shared.ts, src/types/shared.test.ts', kind: 'skeleton', review: 'mechanical', est: 'S' }),
  task('T-02', 2, { uses: 'T-01', scope: 'src/a/**, test/t-02.test.mjs', scen: 'SCEN-C1-01' }),
  task('T-03', 3, { uses: 'T-01', scope: 'src/b/**, test/t-03.test.mjs', scen: 'SCEN-C2-01' }),
  task('T-04', 4, { uses: 'T-01', scope: 'src/c/**, test/t-04.test.mjs', scen: 'SCEN-C3-01' }),
];

const run = async (dir, ...flags) => (await runFreezeCheck([dir, '--json', '--skip-signer-check', ...flags], { quiet: true })).data;

test('Review: adversarial parses as a valid review mode', () => {
  const { errors } = parseTasks(`# Tasks\n\n${task('T-01', 1, { scope: 'src/a.ts, test/a.test.mjs', review: 'adversarial', scen: 'SCEN-C1-01' })}\n`);
  assert.deepEqual(errors, []);
});

test('v2 schema: no proposal.md / acceptance.md is not blocking', async () => {
  const dir = makeChange({ tasks: lean() });
  const out = await run(dir, '--structural');
  assert.ok(!out.blocking.some((b) => /MISSING_PROPOSAL|MISSING_ACCEPTANCE/.test(b)), out.blocking.join('\n'));
});

test('R0: mechanical is accepted for a lean contract with skeleton and no risk', async () => {
  const dir = makeChange({ tasks: lean(), r0: (sha) => `R0: mechanical(@${sha})` });
  const out = await run(dir);
  assert.ok(!out.blocking.some((b) => /R0_|MISSING_R0/.test(b)), out.blocking.join('\n'));
});

test('R0: mechanical is rejected when risk or open decisions remain, or no skeleton exists', async () => {
  const risky = lean();
  risky[1] = task('T-02', 2, { uses: 'T-01', scope: 'src/auth/**, test/t-02.test.mjs', scen: 'SCEN-C1-01' });
  const r0 = (sha) => `R0: mechanical(@${sha})`;
  assert.ok((await run(makeChange({ tasks: risky, r0 }))).blocking.some((b) => b.startsWith('R0_MECHANICAL_INELIGIBLE')));
  assert.ok((await run(makeChange({ tasks: lean(), r0, facts: '## OPEN-DECISION\n- pick storage\n' }))).blocking.some((b) => b.startsWith('R0_MECHANICAL_INELIGIBLE')));
  const noSkeleton = [
    task('T-02', 1, { scope: 'src/a/**, test/t-02.test.mjs', scen: 'SCEN-C1-01' }),
    task('T-03', 2, { scope: 'src/b/**, test/t-03.test.mjs', scen: 'SCEN-C2-01' }),
  ];
  assert.ok((await run(makeChange({ tasks: noSkeleton, r0 }))).blocking.some((b) => b.startsWith('R0_MECHANICAL_INELIGIBLE')));
});

test('R0: mechanical is NOT recognised outside the v2 schema', async () => {
  const dir = makeChange({ tasks: lean(), r0: (sha) => `R0: mechanical(@${sha})` });
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  const out = await run(dir);
  assert.ok(out.blocking.some((b) => b.startsWith('MISSING_R0_SIGNOFF')));
});

test('hub bottleneck: blocking under v2, advisory under v1, cleared by Uses: on a skeleton', async () => {
  const hub = [
    task('T-01', 1, { scope: 'src/hub/**, test/t-01.test.mjs', est: 'L', scen: 'SCEN-C1-01' }),
    task('T-02', 2, { depends: 'T-01', scope: 'src/b/**, test/t-02.test.mjs', scen: 'SCEN-C2-01' }),
    task('T-03', 3, { depends: 'T-01', scope: 'src/c/**, test/t-03.test.mjs', scen: 'SCEN-C3-01' }),
  ];
  const dir = makeChange({ tasks: hub });
  const v2 = await run(dir, '--structural');
  assert.ok(v2.blocking.some((b) => b.startsWith('BLOCK_HUB_BOTTLENECK T-01')), v2.blocking.join('\n'));
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  const v1 = await run(dir, '--structural');
  assert.ok(!v1.blocking.some((b) => b.includes('HUB_BOTTLENECK')));
  assert.ok(v1.advisories.some((a) => a.startsWith('ADVISORY_HUB_BOTTLENECK T-01')));
  const fixed = await run(makeChange({ tasks: lean() }), '--structural');
  assert.ok(![...fixed.blocking, ...fixed.advisories].some((x) => x.includes('HUB_BOTTLENECK')));
});

test('contract bloat advisory fires above 20KB on v2', async () => {
  const dir = makeChange({ tasks: lean(), facts: `# facts\n${'x'.repeat(21 * 1024)}\n` });
  const out = await run(dir, '--structural');
  assert.ok(out.advisories.some((a) => a.startsWith('ADVISORY_CONTRACT_BLOAT')));
});


test('R0: mechanical is rejected when a task declares a high-risk Risk-surface', async () => {
  const tasks = lean();
  tasks[1] = task('T-02', 2, { uses: 'T-01', scope: 'src/a/**, test/t-02.test.mjs', scen: 'SCEN-C1-01', extra: ['  - Risk-surface: money'] });
  const out = await run(makeChange({ tasks, r0: (sha) => `R0: mechanical(@${sha})` }));
  assert.ok(out.blocking.some((b) => b.startsWith('R0_MECHANICAL_INELIGIBLE')), out.blocking.join('\n'));
});
