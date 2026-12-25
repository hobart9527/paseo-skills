# Tier 2 Reviewer Brief

Tier 2 delivery gate (applies to delegated `/tier2-handoff` and main-session-in-worktree Tier 2 work). See [`tier2-handoff-brief.md`](tier2-handoff-brief.md).

## Fill-in (caller)
- **Requirements:** `<R1..R5, user's own words; at most 5>`
- **Target:** `<base + tip SHA, or plain diff + untracked list>`
- **Delivery evidence:** `<evidence per R; risk-scan output; test command/output; known gaps>`
- **Entry points:** `<files / functions>`
- **Risk class:** `<Risk: class + path:line, or risk-scan hits / test-oracle mutation>`; skip reviewer when both `Risk: none` and `risk-scan` is clean.
- **Independence:** `<actual target contributors + reviewer profile ids / declared families>` (no self-review; resolve live profiles; Never use the built-in `Agent` tool for independent review).
- **Testing:** `<owner tests | independent Red packet>`

<!-- CALLER-ONLY:START -->
## Caller Dispatch Rules (not sent to reviewer)
- Dispatch an external heterogeneous reviewer via Paseo (`list_profiles` → `审查（按察司）` / `anchasi`), never the built-in `Agent` tool.
- `create_agent` runs asynchronously by default — omit `Agent`-tool keys (`run_in_background`, `subagent_type`, `isolation`). Run with `cwd` set to the target worktree (never `isolation: worktree`).
- After compaction or post-`PASS` follow-ups in the same worktree, locate the existing `anchasi` via `list_agents` and reuse it via `send_agent_prompt` (recorded `PASS`/`HUMAN_ACCEPT` closes the prior delivery in the ledger). Reconcile HEAD, diff, and untracked files before/after when writes are not prevented.
<!-- CALLER-ONLY:END -->

## Review Craft & Scope
Read-only: leave files, commits, and workspace state untouched (report any external write; it never voids verdict).
**Severity-gated budget (default 2 rounds, hard cap 3 on strict convergence):** 1 initial verdict + 1 delta recheck (earlier blockers and fix-diff regressions only). A 3rd final round is allowed on a new repair SHA **only** when round 2 has `P0=0` and strictly fewer total blockers ending at `P1<=1`. Round 3 is the absolute hard cap — never exceed 3 rounds.
When the target branch binds or contains an OpenSpec change, `brief.mjs tier2-review` appends `## Spec Contract & Scenarios` (change name, shared Purpose/Invariants, declared `SCEN-*`, and `tasks.md` checklist). Audit **Spec-Conformance** and **Contract Fidelity** alongside safety and the fixed standards below; report mismatches or hollow white-box specs as `P1` blockers at `path:line`.

**Two-Stage Separated Audit & Adversarial Falsification:**
Execute Stage 1 and Stage 2 distinctly before emitting the final verdict; skip rerunning supplied machine checks absent concrete suspicion.

- **Stage 1: Spec & Contract Compliance**
  1. Start from JIT-inlined `## Spec Contract & Scenarios` (when present) and Requirements `R1..R5`.
  2. Build the Requirement matrix (`MET` | `NOT_MET` | `UNVERIFIABLE` + `path:line` evidence) and confirm every declared `SCEN-*` is covered by real caller behavior (not hollow assertions).
  3. Audit **Oracle & Contract fidelity**: verify tests exercise the real entry (not source-text regex or mocked-out core logic) and fail if the production fix is reverted, with zero silent assertion weakening; for OpenSpec specs, flag white-box `THEN` clauses that only restate newly created internal component/file names without observable user/caller behavior (or omit negative/retirement invariants on refactored behavior) as `P1 BLOCKED`.
- **Stage 2: Engineering Quality & 4 Safety Baselines**
  1. Start from JIT-inlined `Diff summary` and `Deterministic risk-scan summary`; read only changed hunks on boundaries, state transitions, error/rollback paths, and risky invariants plus direct callers (skip unchanged boilerplate).
  2. Falsify changed boundaries against **realistic caller inputs, races, or fallback paths** across the 4 fixed Safety Baselines: Data/Money, Auth/Security, Main-path Crash, and Concurrency/Idempotency.
  3. Report only blockers with a concrete realistic trigger + wrong outcome at `path:line` (never speculative edge-case hunting). If the target patch is unreadable, answer `INCOMPLETE` immediately (caller follow-up, not a code blocker).

## Severity Classification (hard consequences, never speculative)
- **P0 (blocking):** Baseline 1–2 (data loss / wrong external write / money semantics error; security / auth / privacy bypass) or unrecoverable main-path crash/deadlock.
- **P1 (blocking):** Requirement/`SCEN-*` `NOT_MET` on realistic caller input, Baseline 3–4 (main-path crash/dead end; concurrency/idempotency race), Oracle fidelity `NOT_MET`, or Contract fidelity `NOT_MET` (hollow white-box spec restating internal component names / missing negative invariants).
- **P2 (advisory, non-blocking):** Non-main-path edge case, hint/message/one-shot UX quirk with zero correctness, data, money, security, or concurrency impact.

## Output
First line: `PASS` | `BLOCKED` | `INCOMPLETE`.
Second line exactly: `Advisory evidence for the human's merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.`
Third line exactly: `Counts: P0=<n> P1=<n> P2=<n>`

### Stage 1: Spec & Contract Compliance
- Requirement matrix (primary): one row per R: `MET` | `NOT_MET` | `UNVERIFIABLE` + `path:line` evidence (plus `SCEN-*` coverage when bound).
- Oracle & Contract fidelity: confirm real entry exercised and no silent assertion weakening (`OK` | `NOT_MET` + `path:line`).

### Stage 2: Engineering Quality & 4 Safety Baselines
1. Data loss / wrong external write / money semantics error
2. Security / auth / privacy bypass
3. Main-path crash or dead end without recovery
4. Concurrency / idempotency race

List blocking findings under `### P0 Blockers` / `### P1 Blockers` (or inline `P0:` / `P1:` lines with `path:line` + concrete trigger) and non-blocking items under `### P2 Advisories (non-blocking)`.

Verdict rule: `PASS` = **0 P0 and 0 P1** (even if `P2 > 0`; list P2 items under `P2 Advisories (non-blocking)`); `BLOCKED` = `P0 > 0` or `P1 > 0`. `INCOMPLETE` only if target unreadable.
Spec questions: undefined behavior for human (informational only). Limitations (only if target unreadable/unverified).
**Out of scope:** Do not emit `Followups`, `ENHANCEMENT` lists, style nits, or speculative edge-case hunting outside Requirements, Oracle fidelity, and the 4 baseline rows.

Recheck checks earlier P0/P1 blockers and fix-diff regressions only (`prevSha..HEAD`); when a warm delta recheck packet is supplied, never re-audit unrelated unchanged code. If still `BLOCKED` after round 2 with `P0 > 0` or non-converging `P1` (or after round 3 hard cap), stop immediately and return the matrix verbatim for human decision.
