# Proposal: W2-A4 Chain Invariants & Provider Mode SSOT

## Why

Empirical verification against Paseo `v0.22.4` and multi-Change push workflows surfaced 4 execution-chain defects:
1. **F1 (Read-only mode mismatch):** `dispatchReadOnlyWorker`, `guards.ts`, and `tool-guard-hook.mjs` fall back to `"read-only"`, which does not exist in real `antigravity`, `claude`, or `codex` provider catalogs.
2. **F1 (Batch total-failure masked as success):** Batch `wave_dispatch` returns `ok: true` / `dispatchMode: "queued_dag"` when every task fails and nothing is dispatched or queued.
3. **F3 (Unsegmented `pre-push` gate):** `handlePrePush` evaluates multiple sequential Changes pushed together as a single range, blocking valid Change A (signed+archived) + Change B (low-risk) pushes or creating fragile coupling across commits.
4. **F6 Part 1 (Missing `proofOfWorkCommand` on `tier2-verify PASS`):** Zero-review `PASS` branches run with `--closure` do not surface `proofOfWorkCommand` in JSON or `NEXT:` stdout.

In addition, the Golden Path execution invariants lack a single executable contract suite (`chain-invariants.test.mjs`) and consolidated architecture diagram (`docs/architecture/execution-chain-and-invariants.md`).

## What Changes

- **T-01:** Add `readOnlyModeByProvider` SSOT to `policy.json`, mirror fallback in `lib/hook-core.mjs`, export `resolveReadOnlyModeForProvider` in both `config.ts` and `lib/hook-core.mjs`, wire it into `scheduler.ts`, `guards.ts`, and `tool-guard-hook.mjs`, update single-`chanpin` log text fallback in `tools.ts`, update `SCEN-P0-04` for real Codex mode `"auto"`, and make batch `wave_dispatch` total-failure return `isError: true` / `ok: false` / `stage: "batch-dispatch-failed"`.
- **T-02:** Extract `buildCandidateShasForCommit` and `partitionPushSegments` in `hooks/pre-merge-commit-gate.mjs` and evaluate every contiguous zero-gap push segment independently (closing before merge commits so unreviewed raw commits cannot be smuggled behind a signed `--no-ff` merge).
- **T-03:** Emit `proofOfWorkCommand` in `tier2-verify.mjs` JSON report and `NEXT:` stdout line when `verdict === 'PASS' && !workingTreeMode && closureRequested`, leaving `nextActions` unchanged.
- **T-04:** Add `skills/paseo-pipeline/test/chain-invariants.test.mjs` (`SCEN-W2A4-01..06`, `INV-01..10`), add `docs/architecture/execution-chain-and-invariants.md` with Golden Path Mermaid flowchart + 3-layer defense model, and concisely update `SKILL.md`, `plugin/OVERVIEW.md`, and `docs/ARCHITECTURE.md`.

## Non-Goals

- Do not merge to `main`, `git push`, reload the plugin, restart the Paseo daemon, or modify `~/.claude/`, `~/.paseo/`, or external repos.
- Do not change existing `nextActions` array shape in `tier2-verify.mjs`.
- Do not weaken any `pre-push`, review-budget, or lease-isolation invariant.
