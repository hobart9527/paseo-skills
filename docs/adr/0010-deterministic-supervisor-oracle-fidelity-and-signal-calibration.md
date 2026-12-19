# ADR-0010: Deterministic Execution Supervisor, Oracle Fidelity & Signal Calibration

- **Status:** Accepted; executor/oracle-check partially superseded by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md)
- **Date:** 2026-12-04
- **Context:** ADR-0001..0009 eliminated prompt bloat and hardened Tier 3 boundaries, yet 30-day live telemetry exposed three systemic bottlenecks: (1) high-friction false positives (`dirty_worktree` on scratch files, `large_file` prompts on small surgical edits, non-behavioral `risk-scan` hits, missing Paseo worktree `repo` attribution, and a 2MB `tool-guard` disk cache), (2) missing deterministic proof of test non-tautology (`TAUTOLOGICAL_ORACLE`) and signature-level upstream code context in `brief.mjs`, and (3) LLM-driven wave/steer orchestration instead of a deterministic state-machine supervisor, alongside no lightweight parallel path for `paseo-tier2`.

## Decision

1. **Signal Calibration & Friction Removal (`paths.mjs`, `telemetry.mjs`, `risk-scan.mjs`, `tier-gate.mjs`, `tool-guard-hook.mjs`):**
   - Tolerate untracked ephemeral scratch (`handoff-progress.md`, `.DS_Store`) in clean-worktree gates (`filterDirtyPorcelain`) while preserving strict rejection of tracked changes.
   - Attribute Paseo linked worktrees (`/.paseo/worktrees/`) back to their primary checkout via `.git` `gitdir:` resolution, track `sanitize_paseo` `subCode`, `humanAcceptRate`, `oracle`, and `calibrationWarnings` in telemetry, and replace `tool-guard-hook.mjs`'s disk transcript cache with a direct 64KB tail read.
   - Calibrate `risk-scan.mjs` to downgrade non-behavioral diffs (comments, imports, pure types, debug logs) on modified hard paths and 1-for-1 non-weakened assertion updates to `advisoryHits`, while keeping assertion weakening and safety-caveat removals hard; allow single-file surgical `Edit` spans inside `large_file` limits.
2. **Deterministic Oracles & Code-Signature JIT (`lib/oracle-check.mjs`, `lib/code-context.mjs`, `brief.mjs`):**
   - Add shadow-worktree Red-Proof (`runRedProof` -> `TAUTOLOGICAL_ORACLE` when changed tests pass against unchanged `base`) and diff-scoped micro-mutation (`runMicroMutation`) gated behind explicit `--red-proof`/`--strict-oracle`/`--mutate` flags.
   - Replace upstream `--stat`-only summaries in `brief.mjs` with extracted exported signatures (`extractExportedSignatures`), scoped `baseline-facts.md` invariants, test preambles, `openspec/repo-map.md`, and `paseo-oracle-proof.json`.
3. **Deterministic Supervisor & Light Parallelism (`lib/executor.mjs`, `freeze-check.mjs --light`, `tier2-verify.mjs --auto-review`):**
   - Support `freeze-check --light` (`parallel-tier2` routing without `proposal.md`/`acceptance.md`/R0 for `paseo-tier2` concurrent DAGs) and `tier2-verify --working-tree` / `--auto-review` (one-command `anchasi` dispatch + `record-review`).
   - Add stateless Git + Paseo frontier supervisor (`pipeline-run.mjs execute`) handling `--dry-run`, wave dispatch, auto-steer on recoverable `worker-check` failures, serial `merge-task`, and closure.

## Consequences

- Zero-token oracle verification and deterministic wave orchestration move orchestration fragility out of LLM context into idempotent code, while noise calibration preserves hard safety gates (`assert.equal -> assert.ok`, safety caveat drops, real risk math/auth/DB diffs).

## 5-Question Fitness Assessment

1. **Single Source:** Ephemeral scratch matchers, repo attribution, oracle runners, code extractors, and Paseo CLI wrappers live once under `lib/`.
2. **Enable Before Deny:** `--working-tree` precheck, surgical `large_file` tolerance, signature JIT injection, and `--auto-review` resolve friction before blocking.
3. **Cross-Tier Symmetry:** `oracle-check`, `risk-scan` calibration, and scratch tolerance share identical modules across Tier 1, Tier 2, and Tier 3.
4. **Measurable & Prunable:** `telemetry.mjs` directly tracks `sanitizeBreakdown`, `oracle`, `humanAcceptRate`, and automated `calibrationWarnings`.
5. **Runtime/Cache Cost:** Drops synchronous disk transcript cache in favor of a O(64KB) read; shadow worktrees run on detached `tmp` clones and prune unconditionally.
