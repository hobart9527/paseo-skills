# Paseo Skills

Production-grade agent skills for autonomous engineering delivery, multi-agent pipeline orchestration, and frontend UI/UX engineering.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## 📦 What's Included

| Skill | Directory | Description | Trigger |
| :--- | :--- | :--- | :--- |
| **Paseo Pipeline** | [`skills/paseo-pipeline`](skills/paseo-pipeline) | Industrial multi-agent engineering delivery pipeline. Integrates OpenSpec lifecycle, declarative contract gates, and automated merge verification. | `/paseo-pipeline`, 流水线交付 |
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
- **Contract Freeze & Cache-First Briefs (`freeze-check.mjs`, `brief.mjs`, `repo-map`)**: Parses task DAGs (`paseo-pipeline` / `paseo-tier2`), enforces scenario mapping and scope isolation, and compiles 3-layer cache-first worker/reviewer briefs (`repo-map.md`, `baseline-facts.md`, 1-hop signatures).
- **Continuous-Flow Supervisor (`pipeline-run.mjs execute`)**: Runs `auto | light | full` execution without wave barriers, performs 0-token pre-steer self-healing (dirty worktree auto-commit, dep hydration, `main` drift sync, `auto_fix_cmd`), and automates retry escalation & `--auto-final` verification.
- **PreToolUse Sandbox & Location-Independent CLI**: Enforces per-task `Write scope`, immutable `ceshi` Red paths, read-only role locks (`chanpin`/`anchasi`), and Bash write-escape blocking via `paseo-task-guard.json`, while resolving repo state from any worktree via `git-common-dir` (plus local `workspaceId` auto-injection).
- **Deterministic Gates (`merge-task`, `worker-check`, `tier2-ship`)**: Verifies provenance trailers, declared `Interface:` exports, fast Red-Proof (optional `--strict-oracle`), zero-test (`EMPTY_TEST_RUN`) & `SCEN-*` traceability, regression replay, and atomic Tier 2 `--ff-only` closure.
- **Architecture Decisions**: See [`docs/adr/README.md`](docs/adr/README.md) (through ADR-0012) for the Enabling Harness architecture principles, decision history, and 5-question fitness gate.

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
