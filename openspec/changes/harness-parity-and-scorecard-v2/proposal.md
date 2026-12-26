# Proposal: `harness-parity-and-scorecard-v2`

## Problem Statement

Production telemetry and live control-plane audits on `main @ cfb3d45` exposed three repo-side gaps (G2a, G3, and Scorecard v2 calibration):

1. **G3 — Sub-orchestrator lease self-conflict and false parent `Auto-continue`:** `classifyCreateIntent` drops `parentAgentId` and `via`, breaking the ADR-0019 parent-child lease exemption during `agent.create.before`. In addition, `auditMainSessionTurn` does not suppress `Auto-continue` when another active agent occupies `wt.wtRoot`, and can misattribute delegated autonomous sub-orchestrator turns.
2. **G2a — Missing entrypoint cues & CLI telemetry:** `toolReminder` omits `plan-wave`, `fromTasks`, and `change_start({ continuous: true })`, while `tier2-ship`, `plan-wave`, `entropy-gc`, and `proof-of-work` CLI entrypoints emit zero telemetry.
3. **Scorecard v2 calibration:** `scorecard.mjs` lacks real overlapping lease concurrency (`d2.concurrency`), warm reviewer reuse rate (`d3.reviews.warmReuseRate`), incremental verify ratio (`d3.tier2Verify.incrementalVerifyRatio`), short-window `48h` trend (`d3.recent48h`), `tier2_ship` / `lease_diff_violation` / unarchived changes (`d4`), cross-provider token + cache hit rate (`d5.cacheHitRate`), `proof-of-work` coverage (`d6`), and `milestoneLoc` / `featureActivation` / `zeroCallFeatures` (`d7`).

## Solution Overview

- **T-01 (Plugin Control Plane):** Propagate `parentAgentId`/`via` in `classifyCreateIntent`, suppress `auditMainSessionTurn` when another active agent occupies `wt.wtRoot`, refine `delegated` provenance attribution safely, and tighten `toolReminder` to name `plan-wave`, `fromTasks`, and `continuous: true`.
- **T-02 (CLI Telemetry & Scorecard v2):** Emit minimal telemetry solely in CLI entrypoints (`runTier2Ship`, `runPlanWave`, `runEntropyGc`, `runProofOfWork`) while keeping pure builders side-effect free, and calibrate `scorecard.mjs` while keeping all legacy JSON keys backward compatible.
- **T-03 (Tests & Docs):** Add `skills/paseo-pipeline/test/harness-parity-scorecard-v2.test.mjs` covering `SCEN-HPS-01..06`, align `docs/architecture/harness-principles-and-north-star.md`, `skills/paseo-pipeline/SKILL.md`, and `skills/paseo-pipeline/plugin/OVERVIEW.md`, and keep production LOC `<= 13,338`.

## Non-Goals

- No new `.ts` files under `skills/paseo-pipeline/plugin/server/`.
- No changes to `docs/ARCHITECTURE.md`, `~/.paseo/`, `~/.claude/`, `~/.codex/`, or `~/.gemini/`.
- No merge to `main`, no `git push`, and no plugin reload / daemon restart.
- G1 host-env sync and G4–G7 remain tracked roadmap items outside this change.
