# Paseo Skills

Production-grade agent skills for autonomous engineering delivery, multi-agent pipeline orchestration, and frontend UI/UX engineering.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## 📦 What's Included

| Skill | Directory | Description | Trigger |
| :--- | :--- | :--- | :--- |
| **Paseo Pipeline** | [`skills/paseo-pipeline`](skills/paseo-pipeline) | ADR-0019 Direct-Worktree 5-step Golden Path: `feat/*` worktrees, same-worktree file-lease concurrency (`wave_dispatch`), `paseo-tier2` Living SDD (`amend-change`, WHAT/HOW hash, opt-in `--strict-tdd`), strict outer gate (`--closure` + RSS watchdog + `risk-scan` + `1+1` `anchasi`), 2 hard safety hooks, and the native `paseo-pipeline-control` daemon plugin. | `/paseo-pipeline`, 流水线交付 |
| **Paseo UI (2.0)** | [`skills/paseo-ui`](skills/paseo-ui) | AI-Native frontend and UI/UX industrial delivery pipeline. Features dual-mode execution (7 Lite fast-paths + 6-stage Full pipeline), upstream vendor isolation, and strict baseline craft arbitration. | `/paseo-ui`, UI设计, 界面优化 |
| **Ship** | [`skills/ship`](skills/ship) | One-command merge & push delivery skill: preflight, tiered verify, local/PR merge + rollback, and post-merge cleanup. | `/ship`, 合并到 main 并 push, merge and push |
| **Tier 2 Handoff** | [`skills/tier2-handoff`](skills/tier2-handoff) | Delegation wrapper that fills the Tier 2 handoff brief, enforces the pre-dispatch check, and dispatches through `/paseo-handoff`. | `/tier2-handoff` |

---

## 🚀 Quick Setup

### 1. Clone the repository
```bash
git clone https://github.com/hobart9527/paseo-skills.git ~/Codex/paseo-skills
```

### 2. Symlink into Claude Code / Agent Skills
```bash
mkdir -p ~/.claude/skills

# Symlink Paseo Pipeline
ln -sf ~/Codex/paseo-skills/skills/paseo-pipeline ~/.claude/skills/paseo-pipeline

# Symlink Paseo UI
ln -sf ~/Codex/paseo-skills/skills/paseo-ui ~/.claude/skills/paseo-ui

# Symlink Tier 2 handoff wrapper (fills the brief, then calls the Paseo-bundled /paseo-handoff)
ln -sf ~/Codex/paseo-skills/skills/tier2-handoff ~/.claude/skills/tier2-handoff

# Symlink Ship (one-command verify, merge, push, and cleanup)
ln -sf ~/Codex/paseo-skills/skills/ship ~/.claude/skills/ship
```

### 3. Sync Vendored UI Skills (Paseo UI)
Paseo UI locks 20 upstream best-of-breed skill slices locally via `LOCK.json`:
```bash
cd ~/Codex/paseo-skills/skills/paseo-ui/vendor
chmod +x sync.sh
./sync.sh
```

### 4. Deterministic Toolchain Prerequisites
Global tools required for automated a11y source-mapping audits and deep probe capture:
```bash
npm install -g @accesslint/cli @accesslint/chrome playwright @playwright/cli
```

---

## 🛠️ Skill Highlights

### 1. `paseo-pipeline`
- **Direct-Worktree 5-Step Golden Path (ADR-0019)**: `Align` → `Build` (1 `feat/*` worktree + sequential Phases + same-worktree disjoint file-lease waves via `wave_dispatch` with per-agent guard slots & Post-Turn Lease Diff Audit) → `Verify & Evolve` (4-way evolution: in-place fix, `amend-change`, `quick-fix`, or new Change) → `Gate` (`tier2-verify --closure` + PGID RSS watchdog + `risk-scan` + 1-hop async heterogeneous `slice_review`) → `Ship & Reset` (`tier2-ship --cleanup`). Optional isolated `slice_dispatch` / `slice_land` Merge Train remains available for mutually exclusive environments or `--strict-tdd` `ceshi` Red slices.
- **Lean Living Contract & Review**: `paseo-tier2` OpenSpec schema (`specs/` + `tasks.md`), WHAT/HOW `specHash` separation, `amend-change` validation & reviewer injection, `bind-change --adopt-existing` mid-flight adoption, multimodal `evidence.json` UI `SCEN-*` closure, JIT `brief.mjs` handoff/reviewer/repair packets, `risk-scan.mjs` high-risk + test-oracle/caveat detection, independent heterogeneous `anchasi` review snapshots, and a bounded `1+1` review budget.
- **Two Hard Safety Hooks**: `tool-guard-hook.mjs` (`PreToolUse`: per-agent + legacy write scope, read-only roles, built-in `Agent` review block, worker nested-spawn block, MCP/role alignment, disjoint file-lease parity) and `tool-output-hook.mjs` (`PostToolUse`: output compaction, worker step budget vs. main-session Phase checkpoint, model-aware context watermark).
- **Native Paseo Control Plugin**: `skills/paseo-pipeline/plugin` (`paseo-pipeline-control`) shares canonical `server/policy.json` & `server/roles.json` with CLI/hooks, enforces cross-provider workspaces, `wave_dispatch` file-lease waves + Post-Turn Lease Diff Audit, unified concurrency caps, provider-prefix circuit-breaker failover, stale-writer reconciliation, 1-hop async `slice_review`, handoff-safe `slice_land`, async merge train with auto-cleanup, and stalled-reviewer watchdog; run `npm ci --prefix skills/paseo-pipeline/plugin` before tests.
- **Architecture Decisions**: Current entry point [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md); decision record index [`docs/adr/README.md`](docs/adr/README.md) through ADR-0019; retired snapshots archived under [`docs/history/`](docs/history/).

### 2. `paseo-ui` (Paseo UI 2.0)
- **Dual-Mode Execution**:
  - **Lite Mode (Targeted Fast-Paths)**: one fast-path, one executor, tiered by blast radius (L-0 main session in place / L-1 Builder in a worktree / L-2 Builder + Designer spot check when shared primitives or tokens change). Every run captures before/after screenshots and probes:
    1. *Visual Texture & Polish* (`polish`, `bolder`, `typography`)
    2. *Colors & Dark Mode* (`color`)
    3. *Layout & Responsive* (`layout`)
    4. *Temporal & Motion* (`motion`)
    5. *Distill & Noise Reduction* (`distill`, `quieter`)
    6. *Microcopy* (`clarify`)
    7. *A11y & Engineering Audit* (`audit`, strictly read-only)
  - **Full Mode (Heavy Pipeline)**: 6-stage industrial lifecycle for 0→1 features, multi-screen refactors, and shared component design. Includes direction selection (A/B only for greenfield), isolated worktrees, mock-driven Break-UI states, dual-agent concurrent audit, and convergence. Nests inside `paseo-pipeline` when backend work is involved.
- **Single design constitution**: `DESIGN.md` is the only design source of truth; vendor skills that keep their own memory (e.g. `interface-design`'s `system.md`) are remapped into its sections.
- **`capture.mjs`**: multi-viewport × multi-state screenshots with DOM probes (overflow, per-control press-feedback coverage, touch targets); `--mock` injects network fixtures per state and confirms a state only when every route was hit.
- **Strict Arbitration Chain**:
  `Business Needs > Project Code/DESIGN.md > baseline-ui Bans > Slot Skills > Impeccable General > ui-ux-pro-max > Model Preferences`
- **Craft Hardening**:
  - Motion gate: strictly no animation unless requested (exempts `:active:scale-[0.96~0.98]` and focus rings).
  - Compositor only: only animate `transform` and `opacity`.
  - Typography: `tabular-nums` right-aligned for all financial/metric numbers.

---

## 📄 License

MIT License. See [LICENSE](LICENSE) for details.
