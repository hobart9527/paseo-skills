#!/usr/bin/env node
// Before-vs-After A/B Regression Suite for SDD + Enabling Harness v4:
// 1. Replays 40 historical commits from `paseo-skills` through calibrated `risk-scan`
// 2. Replays historical Claude Code transcripts via `replay-history.mjs`
// 3. Compares `cross-tier-sandbox.mjs --with-tier3` (10/10 -> 17/17 rigor gates + latencies)
// 4. Replays historical multi-task DAGs (`converged-tasks.md` full DAG + ADR-0009 6-task light parallel DAG) via `execute`
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../../skills/paseo-pipeline/lib/risk-scan.mjs';
import { parseTasks } from '../../skills/paseo-pipeline/lib/tasks.mjs';
import { runExecute } from '../../skills/paseo-pipeline/lib/executor.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const PIPELINE_DIR = path.join(REPO_ROOT, 'skills', 'paseo-pipeline');
const args = process.argv.slice(2);
const jsonFlag = args.includes('--json');
const beforeDirIdx = args.indexOf('--before-dir');
const outJsonIdx = args.indexOf('--out-json');
const DEFAULT_BEFORE = '/Users/hobart/.gemini/antigravity-cli/brain/b7055346-df04-4ab0-8a36-da84392a8422/scratch/ab-before';
const beforeDir = beforeDirIdx >= 0 && args[beforeDirIdx + 1] ? path.resolve(args[beforeDirIdx + 1]) : DEFAULT_BEFORE;
const outJsonPath = outJsonIdx >= 0 && args[outJsonIdx + 1] ? path.resolve(args[outJsonIdx + 1]) : null;

function readJsonIfExists(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function sh(cwd, ...gitArgs) {
  return execFileSync('git', gitArgs, { cwd, encoding: 'utf8' }).trim();
}

function runJsonScript(scriptPath, scriptArgs) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [scriptPath, ...scriptArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off' },
    maxBuffer: 8 * 1024 * 1024,
  });
  const ms = Number((performance.now() - t0).toFixed(1));
  let parsed = null;
  try {
    const idx = (res.stdout || '').indexOf('{');
    if (idx >= 0) parsed = JSON.parse(res.stdout.slice(idx));
  } catch {}
  return { status: res.status ?? 1, ms, json: parsed, stderr: res.stderr || '' };
}

function compareRiskCommits() {
  const beforeList = readJsonIfExists(path.join(beforeDir, 'historical-commits-risk.json'));
  const commits = Array.isArray(beforeList) ? beforeList : [];
  let beforeReview = 0;
  let afterReview = 0;
  const changedVerdicts = [];
  const afterItems = [];

  for (const item of commits) {
    if (item.reviewRequired) beforeReview += 1;
    let baseRef = `${item.sha}^`;
    try {
      baseRef = sh(REPO_ROOT, 'rev-parse', '--verify', '--quiet', `${item.sha}^`);
    } catch {
      continue;
    }
    const after = scanRepo({ cwd: REPO_ROOT, base: baseRef, head: item.sha });
    if (after.reviewRequired) afterReview += 1;
    afterItems.push({
      sha: item.sha,
      subject: item.subject,
      beforeReview: item.reviewRequired,
      afterReview: after.reviewRequired,
      afterClasses: after.classes,
      afterAdvisories: after.advisoryClasses,
      caveats: after.caveatRemovals.length,
      testMut: after.testMutations.length,
    });
    if (Boolean(item.reviewRequired) !== Boolean(after.reviewRequired)) {
      changedVerdicts.push({
        sha: item.sha.slice(0, 7),
        subject: item.subject,
        before: item.reviewRequired,
        after: after.reviewRequired,
        beforeClasses: item.classes || [],
        beforeCaveats: item.caveatRemovalsCount ?? 0,
        beforeTestMut: item.testMutationsCount ?? 0,
        afterAdvisories: after.advisoryClasses,
      });
    }
  }

  return {
    totalCommits: commits.length,
    beforeReviewRequired: beforeReview,
    afterReviewRequired: afterReview,
    noiseReductionCount: beforeReview - afterReview,
    changedVerdicts,
    afterItems,
  };
}

function commitWithTrailer(worktree, message, agentUuid = '22222222-2222-4222-8222-222222222222') {
  execFileSync('git', ['commit', '-qm', message, '-m', 'Pipeline-Role: gongbu'], {
    cwd: worktree,
    env: { ...process.env, PASEO_AGENT_ID: agentUuid },
  });
}

async function replayConvergedFullDag() {
  const rawTasks = fs.readFileSync(path.join(HERE, 'converged-tasks.md'), 'utf8');
  const parsed = parseTasks(rawTasks);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-ab-full-')));
  const startedAt = performance.now();
  try {
    sh(tmp, 'init', '-q', '-b', 'main');
    sh(tmp, 'config', 'user.email', 'ab@example.com');
    sh(tmp, 'config', 'user.name', 'AB Replay');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'test'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# full dag replay\n');

    const chDir = path.join(tmp, 'openspec', 'changes', 'replay-full-dag');
    fs.mkdirSync(path.join(chDir, 'specs', 'replay'), { recursive: true });
    fs.writeFileSync(path.join(chDir, '.openspec.yaml'), 'schema: paseo-pipeline\n');
    fs.writeFileSync(path.join(chDir, 'proposal.md'), '# Proposal\n\n## Rules\n- R-01 Replay DAG deterministically\n');
    fs.writeFileSync(path.join(chDir, 'design.md'), '# Design\n\n## Decisions\n- **D-01 Modular task replay** (`影响模块/路径: src/, test/`)\n');

    const specLines = ['## Purpose', 'Replay full converged multi-wave DAG structure through deterministic supervisor execution.', '## ADDED Requirements', '### Requirement: DAG Replay', 'The system SHALL execute each DAG task cleanly.'];
    const accLines = ['| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |', '| --- | --- | --- | --- | --- | --- | --- |'];
    const taskLines = [];

    for (let i = 0; i < parsed.tasks.length; i += 1) {
      const t = parsed.tasks[i];
      const safe = t.id.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      const scenId = `SCEN-REP-${String(i + 1).padStart(2, '0')}`;
      const modRel = `src/${safe}.mjs`;
      const testRel = `test/${safe}.test.mjs`;
      fs.writeFileSync(path.join(tmp, modRel), `export const ${safe} = () => 0;\n`);
      fs.writeFileSync(path.join(tmp, testRel), `import test from "node:test"; import assert from "node:assert/strict"; import { ${safe} } from "../${modRel}"; test("${t.id}", () => assert.equal(${safe}(), 0));\n`);
      specLines.push(`#### Scenario: ${scenId} Execute ${t.id}`, `- **WHEN** ${t.id} runs`, `- **THEN** \`${safe}()\` returns ${i + 1}`);
      accLines.push(`| ${scenId} | ${modRel} | ${t.id} | \`node --test ${testRel}\` | yes | PENDING | (none) |`);
      taskLines.push(
        `- [ ] 1.${i + 1} ${t.id} Replay ${t.id}`,
        `  - Depends on: ${t.depends.join(', ') || 'none'}`,
        `  - Implements: D-01`,
        `  - Write scope: ${modRel}, ${testRel}`,
        `  - Entry: ${modRel}`,
        `  - Review: mechanical`,
        `  - Verify with: \`node --test ${testRel}\``,
        `  - Scenarios: ${scenId}`,
      );
    }
    fs.writeFileSync(path.join(chDir, 'specs', 'replay', 'spec.md'), `${specLines.join('\n')}\n`);
    fs.writeFileSync(path.join(chDir, 'acceptance.md'), `${accLines.join('\n')}\n`);
    fs.writeFileSync(path.join(chDir, 'tasks.md'), `${taskLines.join('\n')}\n`);
    sh(tmp, 'add', '.');
    sh(tmp, 'commit', '-qm', 'freeze full replay contract');
    const contractSha = sh(tmp, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(chDir, 'review.md'), `R0: pass(33333333-3333-4333-8333-333333333333@${contractSha})\n`);
    sh(tmp, 'add', path.join(chDir, 'review.md'));
    sh(tmp, 'commit', '-qm', 'record R0 pass');

    // Run structural + skip-signer-check freeze verification equivalent, then execute via driver
    // Note: execute validates freeze-check unless skipped? Put R0 human-accept + run-log if skip-signer not set!
    fs.writeFileSync(path.join(chDir, 'review.md'), `R0: human-accept(@${contractSha})\n`);
    fs.writeFileSync(path.join(chDir, 'run-log.md'), `Approval: R0 residual risk accepted for ${contractSha} — ab replay benchmark\n`);
    sh(tmp, 'add', path.join(chDir, 'review.md'), path.join(chDir, 'run-log.md'));
    sh(tmp, 'commit', '-qm', 'record R0 human-accept for offline replay');

    const failOnceTask = parsed.tasks[1]?.id || parsed.tasks[0]?.id;
    const out = await runExecute({
      changeDir: chDir,
      mode: 'full',
      workerCap: 3,
      maxSteers: 1,
      base: 'main',
      driver: {
        async runTask({ task, worktree, attempt }) {
          const idx = parsed.tasks.findIndex((x) => x.id === task.id);
          const safe = task.id.toLowerCase().replace(/[^a-z0-9]+/g, '_');
          const expected = idx + 1;
          const actual = (task.id === failOnceTask && attempt === 1) ? -1 : expected;
          fs.writeFileSync(path.join(worktree, 'src', `${safe}.mjs`), `export const ${safe} = () => ${actual};\n`);
          fs.writeFileSync(path.join(worktree, 'test', `${safe}.test.mjs`), `import test from "node:test"; import assert from "node:assert/strict"; import { ${safe} } from "../src/${safe}.mjs"; test("${task.id}", () => assert.equal(${safe}(), ${expected}));\n`);
          sh(worktree, 'add', '.');
          commitWithTrailer(worktree, `feat(${task.id}): a${attempt}`);
          return { ok: true };
        },
      },
    });
    if (out.closure?.evidencePath && fs.existsSync(out.closure.evidencePath)) {
      try { fs.rmSync(out.closure.evidencePath, { force: true }); } catch {}
    }
    return {
      ok: out.ok,
      mode: out.mode,
      route: out.route,
      totalTasks: parsed.tasks.length,
      wavesCount: out.wavesExecuted.length,
      allDone: out.allDone,
      steeredCount: out.taskOutcomes.filter((t) => t.steered > 0).length,
      closureOk: out.closure?.ok === true,
      durationMs: Number((performance.now() - startedAt).toFixed(1)),
      error: out.stalledReason || out.error || null,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function replayLightSixTaskDag() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-ab-light-')));
  const startedAt = performance.now();
  try {
    sh(tmp, 'init', '-q', '-b', 'main');
    sh(tmp, 'config', 'user.email', 'ab@example.com');
    sh(tmp, 'config', 'user.name', 'AB Light Replay');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'test'), { recursive: true });

    const tasksSpec = [
      { id: 'T-01', deps: [] },
      { id: 'T-02', deps: [] },
      { id: 'T-03', deps: ['T-01'] },
      { id: 'T-04', deps: ['T-02'] },
      { id: 'T-05', deps: ['T-03', 'T-04'] },
      { id: 'T-06', deps: ['T-03', 'T-04'] },
    ];
    const specLines = ['## Purpose', 'Replay 6-task parallel Tier 2 studio flow without R0 or proposal ceremony.', '## ADDED Requirements', '### Requirement: Studio Pipeline', 'The system SHALL execute 2 parallel tracks cleanly.'];
    const taskLines = [];
    for (let i = 0; i < tasksSpec.length; i += 1) {
      const t = tasksSpec[i];
      const safe = t.id.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      fs.writeFileSync(path.join(tmp, 'src', `${safe}.mjs`), `export const ${safe} = () => 0;\n`);
      fs.writeFileSync(path.join(tmp, 'test', `${safe}.test.mjs`), `import test from "node:test"; import assert from "node:assert/strict"; import { ${safe} } from "../src/${safe}.mjs"; test("${t.id}", () => assert.equal(${safe}(), 0));\n`);
      specLines.push(`#### Scenario: SCEN-STU-0${i + 1} Track ${t.id}`, `- **WHEN** ${t.id} runs`, `- **THEN** returns ${i + 1}`);
      taskLines.push(
        `- [ ] 1.${i + 1} ${t.id} Studio ${t.id}`,
        `  - Depends on: ${t.deps.join(', ') || 'none'}`,
        `  - Write scope: src/${safe}.mjs, test/${safe}.test.mjs`,
        `  - Entry: src/${safe}.mjs`,
        `  - Review: mechanical`,
        `  - Verify with: \`node --test test/${safe}.test.mjs\``,
        `  - Scenarios: SCEN-STU-0${i + 1}`,
      );
    }
    const chDir = path.join(tmp, 'openspec', 'changes', 'prep-studio-light');
    fs.mkdirSync(path.join(chDir, 'specs', 'studio'), { recursive: true });
    fs.writeFileSync(path.join(chDir, '.openspec.yaml'), 'schema: paseo-tier2\n');
    fs.writeFileSync(path.join(chDir, 'specs', 'studio', 'spec.md'), `${specLines.join('\n')}\n`);
    fs.writeFileSync(path.join(chDir, 'tasks.md'), `${taskLines.join('\n')}\n`);
    sh(tmp, 'add', '.');
    sh(tmp, 'commit', '-qm', 'init 6-task light parallel studio change');

    const prevTel = process.env.PIPELINE_TELEMETRY;
    process.env.PIPELINE_TELEMETRY = 'off';
    const out = await runExecute({
      changeDir: chDir,
      mode: 'auto',
      workerCap: 2,
      maxSteers: 1,
      base: 'main',
      driver: {
        async runTask({ task, worktree, attempt }) {
          const idx = tasksSpec.findIndex((x) => x.id === task.id);
          const safe = task.id.toLowerCase().replace(/[^a-z0-9]+/g, '_');
          const expected = idx + 1;
          const val = (task.id === 'T-02' && attempt === 1) ? -1 : expected;
          fs.writeFileSync(path.join(worktree, 'src', `${safe}.mjs`), `export const ${safe} = () => ${val};\n`);
          fs.writeFileSync(path.join(worktree, 'test', `${safe}.test.mjs`), `import test from "node:test"; import assert from "node:assert/strict"; import { ${safe} } from "../src/${safe}.mjs"; test("${task.id}", () => assert.equal(${safe}(), ${expected}));\n`);
          sh(worktree, 'add', '.');
          commitWithTrailer(worktree, `feat(${task.id}): a${attempt}`);
          return { ok: true };
        },
      },
    });
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY;
    else process.env.PIPELINE_TELEMETRY = prevTel;

    return {
      ok: out.ok,
      mode: out.mode,
      route: out.route,
      totalTasks: tasksSpec.length,
      wavesCount: out.wavesExecuted.length,
      allDone: out.allDone,
      steeredCount: out.taskOutcomes.filter((t) => t.steered > 0).length,
      closureVerdict: out.closure?.verdict || null,
      durationMs: Number((performance.now() - startedAt).toFixed(1)),
      error: out.stalledReason || out.error || null,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const prevTel = process.env.PIPELINE_TELEMETRY;
  process.env.PIPELINE_TELEMETRY = 'off';
  try {
    const dim1 = compareRiskCommits();

    const beforeReplay = readJsonIfExists(path.join(beforeDir, 'replay-history.json'));
    const replayArgs = beforeReplay?.sessions?.length
      ? ['--sessions', beforeReplay.sessions.map((s) => s.id).join(','), '--json']
      : ['--days', '10', '--limit', '20', '--json'];
    const afterReplayRes = runJsonScript(path.join(HERE, 'replay-history.mjs'), replayArgs);
    const afterReplay = afterReplayRes.json;

    const beforeSandbox = readJsonIfExists(path.join(beforeDir, 'cross-tier-sandbox.json'));
    const afterSandboxRes = runJsonScript(path.join(HERE, 'cross-tier-sandbox.mjs'), ['--with-tier3', '--json']);
    const afterSandbox = afterSandboxRes.json;

    const fullDagReplay = await replayConvergedFullDag();
    const lightDagReplay = await replayLightSixTaskDag();

    const report = {
      ok: Boolean(
        afterReplay?.adversarialPassed
        && afterSandbox?.ok
        && fullDagReplay.ok
        && lightDagReplay.ok,
      ),
      dimensions: {
        riskPrecision40Commits: {
          totalCommits: dim1.totalCommits,
          beforeReviewRequired: dim1.beforeReviewRequired,
          afterReviewRequired: dim1.afterReviewRequired,
          noiseReductionCount: dim1.noiseReductionCount,
          changedVerdicts: dim1.changedVerdicts,
        },
        transcriptReplay: {
          before: beforeReplay ? {
            sessions: beforeReplay.replayedSessions,
            totals: beforeReplay.totals,
            latencies: beforeReplay.latencies,
            adversarialPassed: beforeReplay.adversarialPassed,
          } : null,
          after: afterReplay ? {
            sessions: afterReplay.replayedSessions,
            totals: afterReplay.totals,
            latencies: afterReplay.latencies,
            adversarialPassed: afterReplay.adversarialPassed,
          } : null,
        },
        crossTierSandbox: {
          before: beforeSandbox ? {
            ok: beforeSandbox.ok,
            rigorPassed: beforeSandbox.rigor?.filter((r) => r.passed).length,
            rigorTotal: beforeSandbox.rigor?.length,
            tiers: beforeSandbox.tiers,
          } : null,
          after: afterSandbox ? {
            ok: afterSandbox.ok,
            rigorPassed: afterSandbox.rigor?.filter((r) => r.passed).length,
            rigorTotal: afterSandbox.rigor?.length,
            tiers: afterSandbox.tiers,
          } : null,
        },
        dagExecutionReplays: {
          full11TaskConvergedDag: fullDagReplay,
          light6TaskParallelTier2: lightDagReplay,
        },
      },
    };

    if (outJsonPath) {
      fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
      fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2));
    }

    if (jsonFlag) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('=== SDD & Enabling Harness v4 — 4-Dimension A/B Regression Report ===\n');
      const d1 = report.dimensions.riskPrecision40Commits;
      console.log(`1. Historical 40 Commits Risk-Scan Precision: Before reviewRequired=${d1.beforeReviewRequired}/${d1.totalCommits} -> After=${d1.afterReviewRequired}/${d1.totalCommits} (noise delta=${d1.noiseReductionCount > 0 ? `-${d1.noiseReductionCount}` : d1.noiseReductionCount})`);
      for (const ch of d1.changedVerdicts) {
        console.log(`   - ${ch.sha} (${ch.subject}): before=${ch.before} [classes=${ch.beforeClasses.join(',')} caveats=${ch.beforeCaveats} testMut=${ch.beforeTestMut}] -> after=${ch.after} [advisory=${ch.afterAdvisories.join(',')}]`);
      }

      const d2b = report.dimensions.transcriptReplay.before;
      const d2a = report.dimensions.transcriptReplay.after;
      console.log(`\n2. Historical Transcript Replay (${d2a?.sessions ?? 0} sessions):`);
      if (d2b && d2a) {
        console.log(`   Before: ask=${d2b.totals.ask} deny=${d2b.totals.deny} block=${d2b.totals.block} rewrite=${d2b.totals.rewrite} adv=${d2b.adversarialPassed} | guard_avg/p95=${d2b.latencies?.guard?.avgMs}/${d2b.latencies?.guard?.p95Ms}ms write_avg/p95=${d2b.latencies?.write?.avgMs}/${d2b.latencies?.write?.p95Ms}ms`);
        console.log(`   After : ask=${d2a.totals.ask} deny=${d2a.totals.deny} block=${d2a.totals.block} rewrite=${d2a.totals.rewrite} adv=${d2a.adversarialPassed} | guard_avg/p95=${d2a.latencies?.guard?.avgMs}/${d2a.latencies?.guard?.p95Ms}ms write_avg/p95=${d2a.latencies?.write?.avgMs}/${d2a.latencies?.write?.p95Ms}ms`);
      }

      const d3b = report.dimensions.crossTierSandbox.before;
      const d3a = report.dimensions.crossTierSandbox.after;
      console.log('\n3. Cross-Tier Sandbox (--with-tier3):');
      if (d3b && d3a) {
        console.log(`   Before: PASS=${d3b.ok} gates=${d3b.rigorPassed}/${d3b.rigorTotal} | T0=${d3b.tiers.tier0.totalMs}ms T1=${d3b.tiers.tier1.totalMs}ms T2=${d3b.tiers.tier2.totalMs}ms`);
        console.log(`   After : PASS=${d3a.ok} gates=${d3a.rigorPassed}/${d3a.rigorTotal} | T0=${d3a.tiers.tier0.totalMs}ms T1=${d3a.tiers.tier1.totalMs}ms T2=${d3a.tiers.tier2.totalMs}ms`);
      }

      console.log('\n4. Historical Multi-Task DAG Execution Replays (lib/executor.mjs):');
      console.log(`   4A Full DAG (${fullDagReplay.totalTasks} tasks): ok=${fullDagReplay.ok} mode=${fullDagReplay.mode} route=${fullDagReplay.route} waves=${fullDagReplay.wavesCount} steered=${fullDagReplay.steeredCount} allDone=${fullDagReplay.allDone} closureOk=${fullDagReplay.closureOk} (${fullDagReplay.durationMs}ms)${fullDagReplay.error ? ` err=${fullDagReplay.error}` : ''}`);
      console.log(`   4B Light 6-Task Studio Shape: ok=${lightDagReplay.ok} mode=${lightDagReplay.mode} route=${lightDagReplay.route} waves=${lightDagReplay.wavesCount} steered=${lightDagReplay.steeredCount} allDone=${lightDagReplay.allDone} closure=${lightDagReplay.closureVerdict} (${lightDagReplay.durationMs}ms)${lightDagReplay.error ? ` err=${lightDagReplay.error}` : ''}`);
      console.log(`\nOVERALL A/B REGRESSION: ${report.ok ? 'PASS' : 'FAIL'}`);
    }
    process.exit(report.ok ? 0 : 1);
  } finally {
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY;
    else process.env.PIPELINE_TELEMETRY = prevTel;
  }
}

await main();
