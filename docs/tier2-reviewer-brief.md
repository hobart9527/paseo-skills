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
**Strict 1+1 budget per delivery:** 1 initial verdict + at most 1 delta recheck (earlier blockers and fix-diff regressions only).
When the target branch binds or contains an OpenSpec change, `brief.mjs tier2-review` appends `## Spec Contract & Scenarios` (change name, shared Purpose/Invariants, declared `SCEN-*`, and `tasks.md` checklist). Audit **Spec-Conformance** against those scenarios/invariants alongside safety and the fixed standards below; report mismatches as blockers at `path:line`.

**Fast Risk-First Audit & Adversarial Falsification:**
1. Start from JIT-inlined `Diff summary` and `Deterministic risk-scan summary` — skip rerunning supplied machine checks absent concrete suspicion.
2. Read only changed hunks on boundaries, state transitions, error/rollback paths, and risky invariants plus direct callers; skip unchanged boilerplate.
3. Test changed boundaries, state transitions, and risky hunks against **realistic caller inputs, races, or fallback paths**. Report only blockers with a concrete realistic trigger + wrong outcome at `path:line` on a Requirement or the 5 fixed standards (never speculative edge-case hunting).
4. Audit **Oracle fidelity**: verify tests exercise the real entry (not source-text regex or mocked-out core logic) and fail if the production fix is reverted, with zero silent assertion weakening.
5. If the target patch is unreadable, answer `INCOMPLETE` immediately (caller follow-up, not a code blocker).

## Output
First line: `PASS` | `BLOCKED` | `INCOMPLETE`.
Second line exactly: `Advisory evidence for the human's merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.`
Requirement matrix (primary): one row per R: `MET` | `NOT_MET` | `UNVERIFIABLE` + `path:line` evidence.
Oracle fidelity: confirm real entry exercised and no silent assertion weakening (`OK` | `NOT_MET` + `path:line`).
Baseline (fixed 4 rows — with Oracle fidelity above, forms the 5 fixed review standards):
1. Data loss / wrong external write / money semantics error
2. Security / auth / privacy bypass
3. Main-path crash or dead end without recovery
4. Concurrency / idempotency race

Verdict rule: `PASS` = all R `MET`, Oracle fidelity `OK`, and all 4 baseline rows `OK`; else `BLOCKED`. `INCOMPLETE` only if target unreadable.
Spec questions: undefined behavior for human (informational only). Limitations (only if target unreadable/unverified).
**Out of scope:** Do not emit `Followups`, `ENHANCEMENT` lists, style nits, or speculative edge-case hunting outside Requirements, Oracle fidelity, and the 4 baseline rows.

Recheck checks earlier blockers and fix-diff regressions only. If still `BLOCKED` after the single allowed recheck, stop immediately and return the matrix verbatim for human decision.
