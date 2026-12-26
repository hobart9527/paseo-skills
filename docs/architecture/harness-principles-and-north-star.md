# Harness 架构设计原则、社区成熟项目逐项对标与 8 维北极星指标

- **Status:** Active (2026-12-26; initial baseline 2026-12-25)
- **Baseline:** `paseo-skills` @ `main` (`cfb3d45`, ADR-0021 + Wave 1 + W2-A1..A4 + Diamond-DAG)
- **Role:** 持久原则、社区成熟项目对标、实证能力缺口与度量的单一入口；不替代实时运行规则（见 `~/.claude/CLAUDE.md` 与 [`skills/paseo-pipeline/SKILL.md`](../../skills/paseo-pipeline/SKILL.md)），也不注入 Agent prompt（零 token 税）。相关链路图与 10 条可执行不变量见 [`execution-chain-and-invariants.md`](execution-chain-and-invariants.md)，总览入口见 [`ARCHITECTURE.md`](../ARCHITECTURE.md)。

> [!NOTE]
> 本文于 `2026-12-26` 由初版 51 行摘要表扩充为**逐项目对标与能力缺口基线**。所有现状数据严格标注来源与时间窗口；尚未积累足够样本的结论保持 `[UNVERIFIED]`，禁止编造指标或用单元测试替代生产实测。

---

## 1. 社区与业界成熟项目逐项对标分析（Benchmark & Borrowable Capabilities）

业界共识已收敛为 `Agent = Model + Harness`。我们将 Spec 契约、内循环纪律、多 Agent 调度与门禁运行时整合在 `paseo-pipeline`（当前生产代码 `13,338 LOC`）内；而社区成熟生态把它们拆成了 4 个专业层。

### 1.1 四层全景对照摘要

| 层级 | 参考标杆 | 吸收的长处 | 明确规避的反模式 / 边界 | `paseo-pipeline` 当前落点 |
|---|---|---|---|---|
| **L1 规范契约层 (WHAT / SDD)** | `github/spec-kit`、`Fission-AI/OpenSpec` | 先写可验证黑盒契约（`WHEN/THEN` + `SCEN-*`）、仓内宪法、能力增量复用（`MODIFIED`/`REMOVED`）、变更归档演进 | 拒绝多文档官僚模板（4-artifact `spec-driven`）与小修复强套重流程 | 单一 schema `paseo-tier2` + `Tier 2-Lite`/`Spec` 阶梯 + `baseline-facts.md` + `amend-change`（`<=2`）+ `openspec/config.yaml` |
| **L2 内循环工程纪律与确定性流转 (HOW)** | `obra/superpowers`、Stripe Minions、Princeton `mini-SWE-agent`、`BMAD-METHOD` | 两阶段审查（Spec 合规 + 代码质量）；确定性节点与 Agent 节点交替（Blueprints）；极简 ACI 与 Harbor 实测 2x–5x Token 成本杠杆 | 拒绝 `BMAD-METHOD` 式过度拟人化角色会议仪式与无休止提示词长卷 | `<500ms` 确定性 `contract-check` / `risk-scan` / `tier2-verify`；`<=3` 文件走 `fast_path_inline`；1+1 温热异构审查；输出折叠压缩 |
| **L3 多 Agent 编队调度与状态控制面 (WHO / WHERE)** | `gastownhall/gastown` + `beads`、`openai/symphony`、`ComposioHQ/agent-orchestrator`、`Claude Code Agent Teams` | Git-backed 结构化状态与依赖就绪查询（Hash ID、Memory Decay）；Proof-of-Work 交付证据包与控制面看板；只读并行与受控写入隔离 | 拒绝跨工作树无约束并发改写、拒绝重型常驻数据库依赖（优先 Git/JSONL 文件原语） | [`scheduler.ts`](../../skills/paseo-pipeline/plugin/server/scheduler.ts)（quota×异构路由 + Diamond-DAG 背压队列）、同树文件租约、`proof-of-work`、统一 `<gitDir>/paseo-change-state.json` 与 `.git/paseo-repo-map.md`（旧 `slice_dispatch`/`MergeTrain` 已在 W2-A2 裁撤） |
| **L4 运行时与顶层方法论** | `OpenHands`、OpenAI「Harness Engineering」、Martin Fowler「Guides & Sensors」 | 不可变 Event Stream + Context Condenser + Loop Watchdog；前馈 Guides + 反馈 Sensors；后台熵增清理（Entropy GC） | 拒绝靠堆砌 Deny Hook 替代环境自愈与前馈引导；拒绝元工程无限膨胀 | `paseo-reviews.jsonl` + `harness-metrics.jsonl`、PGID RSS/Timeout watchdog、reviewer stall 自愈、`tool-output-hook` 折叠与步数刹车、One-In-One-Out 剪枝 |

### 1.2 12 个成熟项目 / 工业范式逐项拆解

> 社区 star 数与定位为 `2026-12-25` 调研快照；`paseo-pipeline` 落地与实测数据基于 `2026-12-26` 代码审查及近 48h 干净遥测（`~/.paseo/harness-metrics.jsonl` 与 Claude 实调 `tool_use` 日志）。

#### 1) `github/spec-kit`（L1 · 80k+ stars）
- **定位与最核心独门设计：** 规范驱动开发（SDD）标准化标杆，强调 `Constitution（仓内宪法）→ Specify → Plan → Tasks` 的可追溯推进顺序。
- **我们已吸收落点：** 仓内 `openspec/config.yaml` 领域宪法自动注入 brief，配合 `baseline-facts.md` 固化事实锚点。
- **尚未吸收的关键能力与差距：** `paseo-skills` 已跑通；业务仓 `approval-hub` 刚于 `2026-12-26 09:41`（`4a1e0ebf`）启用 `paseo-tier2` 宪法与垂直切片规则，对业务仓切分与 R1 通过率的实际改善尚属 **`[UNVERIFIED]`**。
- **明确规避的反模式：** 不照搬面向绿地项目的多阶段重型文档审批链。

#### 2) `Fission-AI/OpenSpec`（L1 · 65k+ stars）
- **定位与最核心独门设计：** 面向存量仓（brownfield）的轻量 Delta 变更流（`propose → apply → archive`），用 `MODIFIED`/`REMOVED`/`ADDED` 增量演进能力规约。
- **我们已吸收落点：** 在原版之上深度扩展为单一 `paseo-tier2` schema，叠加 `SCEN-*` 实测追溯、`amend-change`（`<=2` 次约束）、`<500ms` [`openspec.mjs`](../../skills/paseo-pipeline/lib/openspec.mjs) 机械校验以及合并归档门禁。
- **尚未吸收的关键能力与差距：** `approval-hub` 主分支仍残留 **7 个历史未归档旧 Change**（`2026-12-23` 至 `12-25`），说明早期合入路径的归档闭环有存量欠账，需清淤并持续靠 `pre-merge-commit-gate` 防止复发。
- **明确规避的反模式：** 拒绝多套 schema 并存，拒绝小修复强套重型 OpenSpec 流程。

#### 3) `obra/superpowers`（L2 · 30k+ stars）
- **定位与最核心独门设计：** 现象级 Agent 技能框架，强调低摩擦可组合 Skills 与 **两阶段审查（Stage 1 先查 Spec 合规，Stage 2 再查代码质量与边界）**，搭配子代理驱动开发与 TDD。
- **我们已吸收落点：** [`brief.mjs`](../../skills/paseo-pipeline/brief.mjs) 已将 `anchasi` 审查明确拆分为 Stage 1（Requirement & `SCEN-*` 映射 + Oracle/契约保真）与 Stage 2（4 项安全基线与并发/质量）。**这是目前 ROI 最显著的借鉴**：实测 `approval-hub` R1 PASS 率从 `12-25` 的 `2/23 (8.7%)` 跃升至 `12-26` 的 `6/9 (66.7%)`，且两仓 `12-26` 当日 `HUMAN_ACCEPT` 均降至 `0`。
- **尚未吸收的关键能力与差距：** 可进一步按需求风险分级细化 Stage 1 机械预筛，减少单轮仍需 LLM 核对的机械项；长期趋势仍需更多样本验证（`[UNVERIFIED]`）。
- **明确规避的反模式：** 不照搬同模型自审（我们坚持异构家族 `anchasi` 审查，防盲区重叠）。

#### 4) `Stripe Minions`（Blueprints 混合图 · L2 · 工业界周均自动合入 1,300+ PR 标杆）
- **定位与最核心独门设计：** Blueprints 混合工作流——将确定性代码节点（lint / test / git / push）与 LLM Agent 节点严格交替编排，绝不靠 Prompt 去“哄”模型决定是否执行关键步骤或走什么状态机。
- **我们已吸收落点：** 外门禁链路（`tier2-verify` → `slice_review` → `pre-merge-commit-gate` → `tier2-ship`）与 `yield_turn` 非轮询交接已固化为代码硬约束，不再仅靠文字叮嘱。
- **尚未吸收的关键能力与差距：** 周边高价值节点——[`plan-wave`](../../skills/paseo-pipeline/lib/wave-plan.mjs)、[`proof-of-work`](../../skills/paseo-pipeline/lib/proof-of-work.mjs)、[`entropy-gc`](../../skills/paseo-pipeline/lib/entropy-gc.mjs) 与 `continuous: true`——仍依赖 Prompt 提醒和模型自觉，导致近 48h `proof-of-work` 覆盖率仅约 `7.4%`（`7/94`），其余三项实调为 `0`（其中 `plan-wave` 刚于 `10:24` 上线）。
- **明确规避的反模式：** 不为了追求全自动而跳过人类终审或允许自动化直推 `main`。

#### 5) Princeton `mini-SWE-agent` + Harbor Leaderboard（L2 · 11k+ stars）
- **定位与最核心独门设计：** ~100 行极简核心的 SWE-bench 标杆，专注 ACI（Agent-Computer Interface）信噪比；Harbor 实测揭示：**同模型不同 Harness 准确率差通常 `<=6%`，但 Token 成本可相差 `2x–5x`**。
- **我们已吸收落点：** `tool-output-hook` 对大输出做 O(1) 折叠压缩与步数刹车；12/25–26 实测 `p90ContextPct` 为 `32.0%`（`approval-hub`）/`33.7%`（`paseo-skills`），稳居 `<=40%` 上下文甜点区。
- **尚未吸收的关键能力与差距：** **极简原则未守住**——`skills/paseo-pipeline/` 生产代码仍达 **`13,338 LOC`**（36 文件），远超长期目标 `7,000`；`approval-hub` 7 天内仅上报 USD 的 `43/80` 样本就已消耗 **`$489.03`（`$17.47`/分支）**，且 `37/80` 样本无 USD 数据，成本对比盲区明显。
- **明确规避的反模式：** 拒绝“控制面越厚越安全”的错觉，拒绝把低收益提示词长卷常驻注入上下文。

#### 6) `gastownhall/gastown`（及后继 `Gas City`）+ `gastownhall/beads` (`bd`)（L3 · 17k+ / 27k+ stars）
- **定位与最核心独门设计：** Steve Yegge 的多 Agent 工厂方案：`gastown` 以系统运维角色管理 20–30 并发 Agent；**`beads` 以 Git-backed 结构化库 + Hash ID + `bd ready` 依赖图查询 + 语义 Memory Decay 彻底取代脆弱的 Markdown `TODO/tasks.md`**。
- **我们已吸收落点：** 与我们基因最接近。W2-A2 已裁撤旧 `slice_dispatch`/`slice_land`/`MergeTrain`；`dag-vertical-wave-scheduler` 已上线 Diamond-DAG [`wave-plan.mjs`](../../skills/paseo-pipeline/lib/wave-plan.mjs) 编译器、运行时 `validateWaveDag`、Critical-Path First + worktree 公平队列调度以及上游失败级联 `blocked` 传播。
- **尚未吸收的关键能力与差距：** 任务图底层仍依赖**正则解析 Markdown `tasks.md`**；状态仍分散在 4 处文件（`tasks.md`、`paseo-change-state.json`、`paseo-reviews.jsonl`、`pipeline-control-state.json`）；尚未引入 `beads` 式的结构化 Hash ID 任务图与 Memory Decay（历史决策/经验衰减检索）。
- **明确规避的反模式：** 不盲目引入重型常驻外部数据库（Dolt/Postgres 集群），本地开发优先维持 Git/JSONL 轻量原语。

#### 7) `openai/symphony`（L3 · OpenAI 开源编排规范）
- **定位与最核心独门设计：** 以 Issue 看板为控制面、仓内版本化 `WORKFLOW.md` 为执行协议，并强制每个交付物附带可核验的 **Proof-of-Work 证据包**，降低人类终审负担。
- **我们已吸收落点：** 已落地只读 [`proof-of-work.mjs`](../../skills/paseo-pipeline/lib/proof-of-work.mjs)（组装分支/绑定/`tasks.md`/`SCEN-*`/verify 回执/`risk-scan`/审查轨迹/Diff 足迹与阻断告警），并在 `tier2-verify --closure` PASS 和 `wave_status` 终态 PASS 中透出命令提示。
- **尚未吸收的关键能力与差距：** 近 48h `approval-hub` 的 `94` 次 `tier2-ship` 中仅实调 `7` 次（~`7.4%`），且 `proof-of-work` 不发遥测、`scorecard` 看不到真实覆盖率；也缺少跨 Change 的可视化任务控制面。
- **明确规避的反模式：** 不要求人类凭裸 diff 盲审几十个文件，也不让终审证据依赖口头总结。

#### 8) `ComposioHQ/agent-orchestrator`（L3 · 跨 CLI 多 Agent 编队控制面）
- **定位与最核心独门设计：** 跨 Claude / Codex / Gemini 等多种编码 CLI 的统一编队控制面，打通 CI / Review 事件自动反应闭环与 workspace 生命周期托管。
- **我们已吸收落点：** Paseo 插件 `paseo-pipeline-control` 在服务端实现了跨 Provider 的 5 个 Golden Path 工具、`readOnlyModeByProvider` 统一映射与 `scheduler.ts` 额度×健康×异构路由。
- **尚未吸收的关键能力与差距：** **当前最大结构性短板在客户端边缘护栏严重不对称**——Claude Code 具备完整 4 层（`CLAUDE.md` + skill 软链 + `tool-guard-hook`/`tool-output-hook` + 插件）；Antigravity（当前主力编排/开发模型）缺失 `~/.gemini/config/skills/paseo-pipeline`、`~/.gemini/GEMINI.md` 及本地 `Pre/PostToolUse` Hooks；Codex 的 `~/.codex/AGENTS.md` 仍为旧版通用规则，零提及 Golden Path 5 工具与 `yield_turn`。同时尚未接入 Paseo 原生 `registerWorktreeManager` 替代裸 `git worktree` 管理。
- **明确规避的反模式：** 不将核心控制面锁死在单一 CLI（如仅 Claude Hooks），跨 Provider 约束必须逐步下沉至 Paseo 插件或 Git Hook。

#### 9) `Claude Code Agent Teams`（L3 · 只读并行与受控写入隔离）
- **定位与最核心独门设计：** 默认把只读探索并行扇出到子代理保护主上下文，对有状态写入实施严格的所有权与隔离边界。
- **我们已吸收落点：** 写入侧已落地同树文件租约与 `wave_dispatch({ tasks: [...] })`，`12-25`–`26` 实测 `same_worktree_lease_admitted` `45` 次，4 条分支出现真实时间交叠并发（含 `approval-hub` 3 writer 真并发）。
- **尚未吸收的关键能力与差距：** 只读并行 `wave_dispatch(role: "chanpin")` 在 `12-25`–`26` 全网仅 `1` 次（自测 `f1-live-smoke`），`approval-hub` 实测 **`0` 次**；实际调研仍大量直接落在主会话 Read/Explore 中。
- **明确规避的反模式：** 绝不将 1–3 文件机械修复或紧密耦合的跨层写入强拆为并行写手。

#### 10) `OpenHands`（L4 · 60k+ stars）
- **定位与最核心独门设计：** 开源 SWE 平台标杆，核心为 **不可变 Event Stream（单一状态真源）** + 统一 Runtime + **Context Condenser（主动上下文冷凝器）** + **Loop Watchdog（死循环检测）**。
- **我们已吸收落点：** 已具备追加式 `paseo-reviews.jsonl` 与 `harness-metrics.jsonl`，以及 PGID RSS/Timeout watchdog、reviewer stall 自愈（`PIPELINE_REVIEW_STALL_MS`）、`tool-output-hook` 大输出截断与步数刹车（60/90/120）。
- **尚未吸收的关键能力与差距：** 事件流尚未成为状态真源（运行时状态仍在可变 JSON `pipeline-control-state.json` 中，需重启对账）；缺少主动式 Context Condenser（目前依赖客户端被动 compact + `handoff-progress.md`）。
- **明确规避的反模式：** 不为本地日常开发强套重型 Docker/K8s 云端沙箱，保留轻量 Git Worktree 与秒级测试循环。

#### 11) OpenAI「Harness Engineering」& Martin Fowler「Guides & Sensors」（L4 · 顶层工程方法论）
- **定位与最核心独门设计：** 强调 `AGENTS.md` 只做地图不做百科全书；平衡 **Guides（前馈引导/机械约束）** 与 **Sensors（反馈传感器/审查测试）**；引入持续运行的 **后台熵增清理 Agent（Entropy GC）** 对抗多 Agent 高频产出带来的代码/文档腐化。
- **我们已吸收落点：** 已在 [`openspec.mjs`](../../skills/paseo-pipeline/lib/openspec.mjs) 落地 3 条前馈合同检查（占位符/断链/测试遥测直写），并提供只读/safe-apply [`entropy-gc.mjs`](../../skills/paseo-pipeline/lib/entropy-gc.mjs) 与精简版 `ARCHITECTURE.md` 地图。
- **尚未吸收的关键能力与差距：** 前馈侧尚缺**业务仓架构边界 Linter**（分层依赖、禁止直写共享表/模块等）；后台侧 **`entropy-gc` 近 48h 实调为 `0`**，定时任务 `paseo-janitor`（1,211 行独立 Python 脚本，每 2 小时运行）未接入 `entropy-gc`，且 `entropy-gc` 目前只扫 merged worktree/stale snapshot，尚未覆盖 Spec-Code 漂移、死代码与弱断言巡检。
- **明确规避的反模式：** 拒绝靠不断叠加 Deny Hook 来弥补环境自愈与前馈约束不足。

#### 12) 反面标杆：`BMAD-METHOD`（L2 · 40k+ stars）
- **定位与最核心独门设计：** 极重角色拟人化分工、多轮角色会议与企业级文档流转。
- **我们已吸收落点：** **仅作反面警戒线使用**——其社区反馈（中小任务仪式感过重）直接印证了 ADR-0019/0021 放弃重型切片与多文档交接、坚持 `<=3` 文件走 `fast_path_inline` 与 `Tier 2-Lite` 的方向。
- **尚未吸收的关键能力与差距：** 无计划吸收重型角色仪式。
- **明确规避的反模式：** 严禁为“显得专业”引入多角色传话会议、空心审批文档或跨工作树小修复切片。

---

## 2. Paseo Pipeline 核心护城河与真实能力缺口矩阵（2026-12-26 实证）

### 2.1 已领先多数开源方案的 3 大护城河（务必守住）

1. **异构独立温热复审 + 两阶段审查 + 增量 Watermark（D3）：** 相比同模型自审（`obra/superpowers` 默认）更防偏见，相比纯并发工厂（`gastown`）更有质量闭环。`12-25`–`26` R2/R3 温热会话复用率达 **`39/43 (90.7%)`**，`12-26` 为 **`6/6 (100%)`**；两仓 `12-26` `HUMAN_ACCEPT` 均降至 `0`。
2. **Git-Native 零冲突 Landing 语义（D4）：** `git merge-tree` 预检、`git patch-id --stable` 漂移保活、dirty-base 安全暂存还原（`stash create` 预演 + `--ff-only` + `apply --index`）与 red-base 差量基线比对，工程成熟度高于绝大多数开源编排器。
3. **同树细粒度文件租约 + Diamond-DAG 背压调度（D2）：** 避免每任务一个独立 worktree + Merge Train 的整合重税，同时通过 `validateWaveDag`、原子 Wave 0、Critical-Path First + 公平队列调度与级联 `blocked` 传播兼顾安全与吞吐。

### 2.2 当前 7 项结构性能力缺口（P0 / P1 / P2）

| ID | 优先级 | 缺口名称 | 对标来源 | 已验证现状与实测证据（2026-12-26） | 补齐方向 |
|---|---|---|---|---|---|
| **G1** | **P0** | 跨 Provider 护栏与指令面严重断层 | `ComposioHQ/agent-orchestrator` | Claude 四层齐全；Antigravity 缺 `~/.gemini/config/skills/paseo-pipeline`、`~/.gemini/GEMINI.md` 及本地 `Pre/PostToolUse` Hooks；Codex `~/.codex/AGENTS.md` 仍为旧版，零提及 Golden Path 5 工具与 `yield_turn` | 补齐跨端 skill 软链与精简指令同步；长期把关键防线继续收敛到 Paseo 插件 + Git Hooks |
| **G2** | **P0** | 高价值新能力入口断接与零调用风险 | `Stripe Minions`、`openai/symphony`、OpenAI Harness Eng. | 仓内入口与遥测（**G2a，已落地 `harness-parity-and-scorecard-v2`**）：`toolReminder` 已补充 `plan-wave` / `fromTasks: true` / `continuous: true`；`runTier2Ship`、`runPlanWave`、`runEntropyGc`、`runProofOfWork` 已补齐最小遥测并接入 `scorecard` 激活巡检。剩余：跨端指令同步（随 G1）与 `paseo-janitor` 挂接 `entropy-gc` | 完成 G1 跨端同步并持续用 `scorecard` `zeroCallFeatures` 跟踪激活率（Burn-in 效果待验证 `[UNVERIFIED]`） |
| **G3** | **P0 (已落地)** | 自治子编排器身份误判与父会话 `Auto-continue` 误报 | `gastown`、`ComposioHQ/agent-orchestrator` | **已于 `harness-parity-and-scorecard-v2` 落地：** `classifyCreateIntent` 透传 `parentAgentId`/`via` 恢复 `agent.create.before` 父子租约豁免（非 `coordinator`/`尚书` 调用方亦可 `wave_dispatch`）；`auditMainSessionTurn` 在其他活跃 Agent 占用 `wt.wtRoot` 时抑制误报 `Auto-continue`，并补齐子编排器 `delegated` 归因 | 运行态需重启/重载 Paseo 插件后生效；后续继续观察 Burn-in 遥测 |
| **G4** | **P1** | 控制面体量偏胖与 TS/MJS 双写重复 | `mini-SWE-agent` + Harbor | `scorecard` 实测 D7 生产代码 **`13,338 LOC`**（36 文件），仅 `openspec.mjs`（`1,115`）、[`watchdog.ts`](../../skills/paseo-pipeline/plugin/server/watchdog.ts)（`1,069`）、[`tools.ts`](../../skills/paseo-pipeline/plugin/server/tools.ts)（`1,033`）三文件即占 `3,217 LOC`；且 `config.ts` 与 `lib/*.mjs` 存在多处双写同步税 | 严守 One-In-One-Out；按 `<=9,500`（阶段）→ `<=7,000`（北极星）目标分批消重与拆瘦 |
| **G5** | **P1** | 状态源未彻底单一化，依赖 Markdown 正则 | `gastownhall/beads`、`OpenHands` | 运行时状态仍散落在 `tasks.md`（正则解析）、`paseo-change-state.json`、`paseo-reviews.jsonl`、`pipeline-control-state.json` 4 处；未接入 Paseo 原生 `registerWorktreeManager` | 评估以追加式事件流 + 结构化任务图替代正则解析，逐步接入 Paseo 原生 worktree 托管（前置需先收敛 LOC） |
| **G6** | **P1** | 业务仓验证偏慢与前馈架构 Linter 空白 | `Guides & Sensors`、`Stripe Minions` | `approval-hub` 7d `tier2_verify` **P50 = `92.2s`、P90 = `233.6s`**；`12-25`–`26` 两天开启 `36` 个 `change_start`（`finance-compliance-*` 仍偏碎）；业务分层依赖 Linter 尚未下沉。新 `approval-hub/openspec/config.yaml` 效果 **`[UNVERIFIED]`** | 持续观察垂直切片与 `--incremental` 使用率；把高频跨层违规沉淀为 `<500ms` 机械 Linter |
| **G7** | **P2** | 缺乏端到端离线 Golden Eval 回放集（D8） | SWE-bench / Harbor | 当前仅 234 项代码级单测与不变量测试，证明“规则按写好的运行”，但无历史真实任务回放对比 `pass@1`/轮数/耗时/Token 成本 | D1–D7 稳定后，从两仓沉淀 6–10 题脱敏历史任务作为 Wave 3 回归基准 |

---

## 3. 8 维北极星指标体系（D1–D8）与口径校准记录

观测命令：`node skills/paseo-pipeline/pipeline-run.mjs scorecard --days 7`（在 git 仓库内默认按当前仓库过滤，`--all-repos` 查看全局；无样本一律诚实输出 `null` / `UNVERIFIED`，严禁编造）。

| 维度 | 核心量化口径 | 数据源（已采集 vs `[PLANNED]`） | 健康目标 | 退化红线 |
|---|---|---|---|---|
| **D1 意图与规范前馈** (Guides / SDD) | `spec_amended` 次数、`unbound_feature_drift` 次数、`lite_high_risk` 次数 | `harness-metrics.jsonl`（已采集） | `unbound_feature_drift = 0`；单 Change `amend <= 2` | `unbound_feature_drift >= 2/周` 或单 Change 频繁 `>2` 次修正 |
| **D2 分级路由与多 Agent 并发** (Scheduling) | `change_start` 分布（`lite`/`spec`、`fast_path_inline`/`delegated_wave`）；`change_turn_audit` 委派率（总 & `sourceFilesAhead >= 4`）；`wave_dispatch` 分布（`direct_lease`/`queued_dag`/`parallel_reader`）；`wave_plan` 并发度（`parallelWaveRate`、`singleWriterOverloadCount`）；租约冲突拦截；熔断次数 | `harness-metrics.jsonl`（已采集） | `>=4` 文件委派率高、冲突靠 DAG 排队而非硬报错 | 大改动委派率 `<50%`；`provider_circuit_breaker` 持续高频触发 |
| **D3 审查与验证收敛** (Sensors / Convergence) | 审查总轮数、涉及分支数、R1 机器 PASS 率、R2/R3 温热收敛率（`BLOCKED -> PASS`）、`HUMAN_ACCEPT` 逃逸率、平均收敛轮数、`tier2_verify` 耗时 P50/P90 | `.git/paseo-reviews.jsonl` + `harness-metrics.jsonl`（已采集） | R1 PASS 率持续提升；R2/R3 收敛率 `>=75%`；平均轮数 `<=1.6` | R1 PASS 率 `<30%`；`HUMAN_ACCEPT` 逃逸率 `>25%`；预算耗尽频繁 |
| **D4 状态持久性与环境隔离** (Durability & Isolation) | `watchdog` 恢复/告警数、`merge_train` 次数与成功率（历史残影，待校准为 `tier2_ship`） | `harness-metrics.jsonl`（已采集） | `watchdog` 低噪自愈；零脏合并、零跨树逃逸 | 频繁 `orphan_slice` / `stall` 人工介入；跨树逃逸 |
| **D5 上下文经济学与 ACI 信噪比** (Token & Context) | `step_budget_exceeded`、`tool_guard` deny/rewrite、`totalCostUsd`/`avgCostPerBranchUsd`、`peakContextPct`/`p90ContextPct`（40% 甜点区）、`avgTurnDurationMs` | `harness-metrics.jsonl`（已采集：含 `AgentUsage` 按 `(branch, agentId)` 去重聚合；无样本时诚实 `null`/`UNVERIFIED`） | 步数超限趋零；低误杀 deny 率；P90 上下文 `<=40%`；Token 成本单调下降 | 高 override/误杀率（`>20%`）；无节制大输出灌入上下文 |
| **D6 人类终审杠杆与 Proof-of-Work** (Human Leverage) | `proof-of-work` 生成覆盖率、单 Change 人类审阅耗时、单次终审直通率 | `pipeline-run.mjs proof-of-work` 实时汇编；审阅耗时埋点 **`[PLANNED — Wave 1]`** | `<60s` 可读完证据包；1 Intent 仅 1 次最终交付确认 | 中途反复打断用户确认或凭裸 diff 盲审 |
| **D7 熵增治理与控制面瘦身** (Entropy GC) | `skills/paseo-pipeline/` 生产 LOC（`.mjs/.js/.ts/.sh`，排除 `test/`、`dist/`、`node_modules/`）；orphan workspace 数 | [`scorecard.mjs`](../../skills/paseo-pipeline/lib/scorecard.mjs) 实时静态扫描 + `pipeline-run.mjs entropy-gc`（当前 **13,338 LOC / 36 files**；阶段里程碑 `<=9,500`，长期北极星目标 `<=7,000` LOC） | 阶段收敛至 `<=9,500`、长期 `<=7,000` LOC；归档零孤儿 workspace | 连续两个迭代 LOC 净增且未删旧轨；孤儿 workspace 堆积 |
| **D8 离线基准与回归回放** (Golden Eval Replay) | 固定历史缺陷集回放通过率、审查召回率/误报率、路由准确率 | **`[PLANNED — Wave 3]`**（当前状态：`UNVERIFIED`） | 关键回归用例 `100%` 通过、零静默退化 | 调整策略/Prompt 无基准对比即上线 |

### 3.1 Scorecard v2 口径校准状态（`harness-parity-and-scorecard-v2`）

以下 6 项口径校准**已于仓内 [`scorecard.mjs`](../../skills/paseo-pipeline/lib/scorecard.mjs) 落地**（全部保留既有 JSON 兼容键）：

1. **D2 真实并发与子编排器归因（已落地）：** 新增 `d2.concurrency`（`realOverlapConcurrencyRate`、`branchesWithRealOverlap`、`totalOverlappingPairs`）；修正子编排器 `delegated` 归因。
2. **D3 真复用率与 48h 窗口（已落地）：** 新增 `d3.reviews.warmReuseRate`（优先 `slice_review`，缺省回退 `review_completed`）、`d3.tier2Verify.incrementalVerifyRatio` 与 `d3.recent48h` 短窗口对照。
3. **D4 替代僵尸 `merge_train`（已落地）：** 新增 `d4.tier2Ship`（成功率）、`d4.leaseDiffViolations` 与 `d4.unarchivedChanges`；`d4.mergeTrain` 仅在 JSON 中兼容保留，Markdown 仅在 `>0` 时作历史提示。
4. **D5 跨 Provider 通用 Token + Cache 口径（已落地）：** 新增 `totalInputTokens` / `totalCachedInputTokens` / `totalOutputTokens` / `cacheHitRate`（同时兼容 `cached > input` 与 `cached <= input` 两种上报口径），保留 USD 与 `p90ContextPct <= 40%`。
5. **D6 机器可采集覆盖率（已落地）：** 保留 `humanReviewSec: null`（`[PLANNED]`），新增 `proofOfWorkRuns` 与 `powCoverageRate`（`proof_of_work / tier2_ship`，分母为 0 时诚实 `null`）。
6. **D7 阶段里程碑 + 零调用巡检（已落地）：** 保持 `targetLoc: 7000`，新增 `milestoneLoc: 9500`、`featureActivation` 与 `zeroCallFeatures` 列表（当前基线 `<=13,338` LOC）。

---

## 4. 必须长期恪守的 8 条核心架构设计原则与护城河不变量

1. **1 Intent = 1 `feat/*` Worktree，Continuous Phases，单一最终交付确认**
   - *落地机制：* 同一意图的所有 Phase 顺序提交在同一 `feat/*` 工作树，上下文压缩用 checkpoint 接力，仅外门禁全绿后确认一次合并/推送。
   - *违背时的退化：* 为省上下文提前把半成品合入 `main`，或每个 Phase 反复打断人类审批。
2. **Enabling Inner Loop, Strict Outer Gate**
   - *落地机制：* 内循环低仪式快速反馈；`feat/* -> main` 必须经过 `tier2-verify --closure`、`risk-scan`、异构 `anchasi` 审查与人类独占 `HUMAN_ACCEPT`（非 reviewer 禁自签 `PASS`）。
   - *违背时的退化：* 要么内循环官僚拖死小修效率，要么 `Tier 2-Lite` 借口跳过高风险外门禁。
3. **确定性轨优于提示词祈祷**
   - *落地机制：* 凡 `<500ms` 能通过代码/AST/Git 机械验证的约束（契约结构、`SCEN-*` 追溯、脏树/漂移、测试弱化、租约越界、DAG 环/悬空依赖），一律固化进 `contract-check` / `risk-scan` / Git Hooks。
   - *违背时的退化：* 把机械约束塞进加长 Prompt，靠概率性 LLM 审查反复兜底烧 Token。
4. **Read Parallel (`chanpin`) / Write Cohesive**
   - *落地机制：* 只读调研天然并行且不占 writer 槽位；写入遵循同树细粒度文件租约 + Diamond-DAG 背压队列，紧耦合模块保持单一 Owner，禁将 1–3 文件修复强拆并行切片。
   - *违背时的退化：* 要么单 Agent 吞海量只读上下文撑爆窗口，要么强拆紧耦合模块引发租约冲突与语义撕裂。
5. **收敛式异构温热审查**
   - *落地机制：* 1+1 审查预算（收敛时硬上限 3）；R2/R3 就地 retarget 温热复用健康异构 `anchasi` 会话，仅传持久化 P0/P1 findings 与 `prevSha..HEAD` 增量 diff；结合 Stage 1 / Stage 2 两阶段审查。
   - *违背时的退化：* 每轮冷启动全量重审，需求偏差与风格问题混杂发散导致预算耗尽。
6. **Git-Native 零冲突 Landing 语义**
   - *落地机制：* 依赖 `git merge-tree` 预检、`git patch-id --stable` 漂移保活、dirty-base 安全暂存还原与 red-base 差量基线比对。
   - *违背时的退化：* 靠 Agent 手工绕行冲突、丢弃他人暂存修改或误判基线红灯。
7. **严苛遥测隔离**
   - *落地机制：* 测试、fixture 与临时目录写入严禁污染生产 `~/.paseo/harness-metrics.jsonl`；嵌套 `node --test` 子进程始终携带隔离开关，历史脏行在 `scorecard` 中显式过滤并计数。
   - *违背时的退化：* 假数据淹没生产看板，基于污染样本做出错误路由或瘦身决策。
8. **反元工程陷阱与 One-In-One-Out 剪枝纪律**
   - *落地机制：* 任何新规则、新脚本或新 Hook 必须证明对 D1–D8 的净 ROI，并在同一变更中删除被替代的冗余旧轨；牢记控制面瘦身目标（阶段 `<=9,500` / 长期 `<=7,000` LOC），拒绝为偶发问题堆砌 Deny Hook。
   - *违背时的退化：* 工具链膨胀失控，80% 精力消耗在修 Harness 本身而非交付业务价值。

---

## 5. Burn-in 驱动的后续完善路线图（Wave 1–3）与坚决不做的边界

- **Wave 1 — 观测闭环与低成本高 ROI 补强（主体已落地，待收口零调用与 D6）：**
  - *已完成：* 两阶段分离审查契约（[`brief.mjs`](../../skills/paseo-pipeline/brief.mjs)）、3 条 `<500ms` 前馈机械 Linter（[`openspec.mjs`](../../skills/paseo-pipeline/lib/openspec.mjs)）、D5 真实 `AgentUsage` 上下文/Token/成本埋点（[`watchdog.ts`](../../skills/paseo-pipeline/plugin/server/watchdog.ts) → [`scorecard.mjs`](../../skills/paseo-pipeline/lib/scorecard.mjs) / [`proof-of-work.mjs`](../../skills/paseo-pipeline/lib/proof-of-work.mjs)）。
  - *已落地（`harness-parity-and-scorecard-v2`）：* **G3**（`parentAgentId`/`via` 透传恢复父子租约豁免、活跃同行占用 `wt.wtRoot` 时抑制父会话误报 `Auto-continue`、子编排器 `delegated` 归因）、仓内 **G2a**（`toolReminder` 补 `plan-wave`/`fromTasks`/`continuous: true` 与 `tier2_ship`/`plan_wave`/`entropy_gc`/`proof_of_work` 最小遥测）以及 **Scorecard v2** 全维度口径校准（`d2.concurrency`、`d3.reviews.warmReuseRate`、`d3.tier2Verify.incrementalVerifyRatio`、`d3.recent48h`、`d4.tier2Ship`/`leaseDiffViolations`/`unarchivedChanges`、`d5.cacheHitRate`、`d6.powCoverageRate`、`d7.milestoneLoc`/`zeroCallFeatures`）。
  - *已落地（`worktree-workspace-lifecycle`）：* `openOrCreateWorktreeWorkspace`（复用活跃 workspace 并挂载主仓 `projectId`，避免孤儿 Project）、`reapOrphanManagedWorkspaces`（仅清理目录已缺失且无活跃引用的派生管道 workspace）、`tier2-ship --cleanup`（主仓遥测归因 + 安全 `git branch -d` / `--keep-branch` + `worktree prune` + 非致命归档）、`entropy-gc`（覆盖 `paseo-baseline-*` 与已验证 scratch 文件清理）以及 `scorecard` 遗留 `*-wt-*`/`*-fix-*` 仓名折叠。
  - *已落地（`readonly-permission-autoapprove`）：* 插件服务端 `agent.permission.before` 与 30s watchdog `sweepReadOnlyPendingPermissions` 复用同一有界 `requestId` 去重、遵守 bypass 的处理器，以 fail-closed 的 `isSafeReadOnlyShellCommand` 自动放行严格只读 shell 命令并按 `chanpin`/`anchasi` 拒绝显式写文件工具（`policy.json` 保持 `antigravity: "plan"` 不变）；`bash-guard.mjs` 对只读检索/展示段（`rg`/`grep`/`echo`/`printf`/`git grep|log|show|diff`）实施只读检索/展示豁免，避免参数中的 verdict 字面量触发 `HUMAN_ACCEPT`/`PASS` 误拦，同时真实 `record-review` 调用仍严格阻断。
  - *已落地（`chanpin-isolated-recon`）：* 干净工作树 `wave_dispatch({ role: "chanpin" })` 隔离至共享 detached `paseo-recon-*` 快照（`readOnly: true` guard + 后台 `[Recon] <branch>` workspace），经 `resolveIsolatedReconMode` 零提示执行并在批次结束时幂等审计清理（`entropy-gc` 与 `reapOrphanManagedWorkspaces` 同步回收孤儿 `paseo-recon-*`）；脏树回退 `wt.wtRoot`（保留 `resolveReadOnlyModeForProvider`），共享脏基线并经 `auditReaderTurn`（与 `auditLeaseTurn` 复用 `collectChangedFilesAgainstBaseline`）记录 `reader_dirty_violation`；`isSafeReadOnlyShellCommand` 升级支持多行纯只读、受控静态 `for` 循环、`git -C`、多段 `sed -n`、安全工具集及标准系统 bin 前缀；`bash-guard.mjs` 新增字面量 `cd <dir>` 段追踪以消除 `/tmp` 相对写入误报（D7 `productionLoc <= 13312`）。
  - *待收口：* **G1** 跨 Provider 技能/指令对齐（Antigravity、Codex）；将 `entropy-gc` 接入定时 `paseo-janitor`；**G4–G6** 纯减法瘦身（`<=13,338 → <=9,500 → <=7,000` LOC）、状态单一化与业务仓验证加速。
- **Wave 2 — 熵增治理、DAG 持续流转与控制面瘦身（`W2-A2` / `W2-A3` / `W2-A4` / Diamond-DAG 已合入，待纯减法瘦身）：**
  - *已完成：*
    - **W2-A2：** 裁撤零使用的 `slice_dispatch`/`slice_land`/`MergeTrain` 旧轨，收敛 `<gitDir>/paseo-change-state.json` 与 `.git/paseo-repo-map.md`，落地 `entropy-gc`，紧凑化 `pipeline-control-state.json`（6h/24h TTL）。
    - **W2-A3：** 补齐连续多 Change `workflow.continuous`（`auto_ship_local_and_continue`）、`wave_dispatch` 非轮询 `yield_turn` 交接、纯定时忙等拦截、尾部 scoped `STOP_SIGNAL_RE` 与脏树续跑、Wave-DAG 单写者过载软引导（`singleWriterReason`）以及 D2 `wavePlans`（`parallelWaveRate`、`singleWriterOverloadCount`）度量。
    - **W2-A4：** 落地 [`execution-chain-and-invariants.md`](execution-chain-and-invariants.md) 与 `INV-01..10` 可执行不变量套件、provider 感知 `readOnlyModeByProvider` SSOT 及分段 `pre-push` 防走私门禁。
    - **Diamond-DAG（`dag-vertical-wave-scheduler`）：** 新增确定性 `plan-wave` 编译器、运行时 `validateWaveDag`、原子 Wave 0 `Promise.all` 并发启动（共享 baseline + provider 分散）、Critical-Path First + worktree 公平调度队列、上游失败级联 `blocked` 传播、冲突图版 `isWaveConcurrentReady` 及 `scorecard` 默认当前仓库隔离（`--all-repos` 切全局）。
  - *待收口（对照缺口 G4–G6）：* 校准 `scorecard`（退役 `merge_train`、补真并发/Token+Cache/零调用巡检）；将 `entropy-gc` 接入定时 `paseo-janitor` 并拓展 Spec-Code 漂移检查；执行纯减法瘦身消重 TS/MJS 双写（`13,338 → <=9,500 → <=7,000` LOC）；视 Burn-in 数据评估业务架构 Linter 与结构化任务图。
- **Wave 3 — 离线基准回放（D8）：**
  - 从 `approval-hub` 与 `paseo-skills` 真实生产事故沉淀 6–10 题脱敏 Golden Eval 集（固定基线 commit + 隐藏验收测试），在调整 `policy.json`、审查策略、路由规则或模型解耦前做 `pass@1` × 收敛轮数 × 耗时 × Token 成本四维离线对比。
- **坚决不做的边界：**
  - 不重建重型静态 DAG `Tier 3` 编排器或恢复多套 OpenSpec schema；
  - 不引入常驻外部重型数据库来替代 Git/JSONL 轻量控制面；
  - 不以拟人化角色扮演会议仪式替代 `<500ms` 确定性检查；
  - 不为“对标云端平台”引入重型容器沙箱牺牲本地秒级反馈；
  - 不允许任何自动化流程绕过人类终审直推 `main` 或由 Agent 自签 `HUMAN_ACCEPT` / `PASS`。
- **反元工程终极标尺：**
  > 防止陷入“花 80% 时间打磨工具链而非交付业务”的 Meta-Engineering Trap。随着底层模型能力持续跃迁，衡量 Harness 的终极标准不是组件数量，而是：**对模型**给最少最准的上下文与最快的确定性反馈；**对人类**只需意图对齐与看一份 `<60s` Proof-of-Work 拍板；**对自身**越做越薄、每一行控制面代码都能在 D1–D8 上证明净 ROI。
