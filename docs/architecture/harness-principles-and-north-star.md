# Harness 架构设计原则、行业对标与 8 维北极星指标

- **Status:** Active (2026-12-25)
- **Baseline:** `paseo-skills` @ ADR-0021 (`main` `8caae88`)
- **Role:** 持久原则与度量的单一入口；不替代实时运行规则（见 `~/.claude/CLAUDE.md` 与 [`skills/paseo-pipeline/SKILL.md`](../../skills/paseo-pipeline/SKILL.md)），也不注入 Agent prompt（零 token 税）。

## 1. 四层行业对标结论与取长补短矩阵

| 层级 | 参考标杆 | 吸收的长处 | 明确规避的反模式 / 边界 | `paseo-pipeline` 当前落点 |
|---|---|---|---|---|
| **L1 规范契约层 (WHAT / SDD)** | `github/spec-kit`、`Fission-AI/OpenSpec` | 先写可验证黑盒契约（`WHEN/THEN` + `SCEN-*`）、能力增量复用（`MODIFIED`/`REMOVED`）、变更归档演进 | 拒绝多文档官僚模板（4-artifact `spec-driven`）与小修复强套重流程 | 单一 schema `paseo-tier2` + `Tier 2-Lite`/`Spec` 阶梯 + `baseline-facts.md` + `amend-change`（`<=2`） |
| **L2 内循环工程纪律与确定性流转 (HOW)** | `obra/superpowers`、Stripe Minions、Princeton `mini-SWE-agent`、`BMAD-METHOD` | 两阶段审查（Spec 合规 + 代码质量）；确定性节点与 Agent 节点交替（Blueprints）；极简 ACI 与 Harbor 实测 2x–5x Token 成本杠杆 | 拒绝 `BMAD-METHOD` 式过度拟人化角色会议仪式与无休止提示词长卷 | `<500ms` 确定性 `contract-check` / `risk-scan` / `tier2-verify`；`<=3` 文件走 `fast_path_inline`；1+1 温热异构审查；输出折叠压缩 |
| **L3 多 Agent 编队调度与状态控制面 (WHO / WHERE)** | `gastownhall/gastown` + `beads`、`openai/symphony`、`ComposioHQ/agent-orchestrator`、`Claude Code Agent Teams` | Git-backed 结构化状态与依赖就绪查询（Hash ID、Memory Decay）；Proof-of-Work 交付证据包与控制面看板；只读并行与受控写入隔离 | 拒绝跨工作树无约束并发改写、拒绝重型常驻数据库依赖（优先 Git/JSONL 文件原语） | `plugin/server/scheduler.ts`（quota×异构路由 + DAG 背压队列）、同树文件租约、`proof-of-work`、统一 `<gitDir>/paseo-change-state.json` 与 `.git/paseo-repo-map.md`（旧 `slice_dispatch`/`MergeTrain` 已在 W2-A2 裁撤） |
| **L4 运行时与顶层方法论** | `OpenHands`、OpenAI「Harness Engineering」、Martin Fowler「Guides & Sensors」 | 不可变 Event Stream + Context Condenser + Loop Watchdog；前馈 Guides + 反馈 Sensors；后台熵增清理（Entropy GC） | 拒绝靠堆砌 Deny Hook 替代环境自愈与前馈引导；拒绝元工程无限膨胀 | `paseo-reviews.jsonl` + `harness-metrics.jsonl`、PGID RSS/Timeout watchdog、reviewer stall 自愈、`tool-output-hook` 折叠与步数刹车、One-In-One-Out 剪枝 |

## 2. 8 维北极星指标体系（D1–D8）

观测命令：`node skills/paseo-pipeline/pipeline-run.mjs scorecard --days 7`（在 git 仓库内默认按当前仓库过滤，`--all-repos` 查看全局；无样本一律诚实输出 `null` / `UNVERIFIED`，严禁编造）。

| 维度 | 核心量化口径 | 数据源（已采集 vs `[PLANNED]`） | 健康目标 | 退化红线 |
|---|---|---|---|---|
| **D1 意图与规范前馈** (Guides / SDD) | `spec_amended` 次数、`unbound_feature_drift` 次数、`lite_high_risk` 次数 | `harness-metrics.jsonl`（已采集） | `unbound_feature_drift = 0`；单 Change `amend <= 2` | `unbound_feature_drift >= 2/周` 或单 Change 频繁 `>2` 次修正 |
| **D2 分级路由与多 Agent 并发** (Scheduling) | `change_start` 分布（`lite`/`spec`、`fast_path_inline`/`delegated_wave`）；`change_turn_audit` 委派率（总 & `sourceFilesAhead >= 4`）；`wave_dispatch` 分布（`direct_lease`/`queued_dag`/`parallel_reader`）；`wave_plan` 并发度（`parallelWaveRate`、`singleWriterOverloadCount`）；租约冲突拦截；熔断次数 | `harness-metrics.jsonl`（已采集） | `>=4` 文件委派率高、冲突靠 DAG 排队而非硬报错 | 大改动委派率 `<50%`；`provider_circuit_breaker` 持续高频触发 |
| **D3 审查与验证收敛** (Sensors / Convergence) | 审查总轮数、涉及分支数、R1 机器 PASS 率、R2/R3 温热收敛率（`BLOCKED -> PASS`）、`HUMAN_ACCEPT` 逃逸率、平均收敛轮数、`tier2_verify` 耗时 P50/P90 | `.git/paseo-reviews.jsonl` + `harness-metrics.jsonl`（已采集） | R1 PASS 率持续提升；R2/R3 收敛率 `>=75%`；平均轮数 `<=1.6` | R1 PASS 率 `<30%`；`HUMAN_ACCEPT` 逃逸率 `>25%`；预算耗尽频繁 |
| **D4 状态持久性与环境隔离** (Durability & Isolation) | `watchdog` 恢复/告警数、`merge_train` 次数与成功率 | `harness-metrics.jsonl`（已采集） | `watchdog` 低噪自愈；`merge_train` 零脏合并 | 频繁 `orphan_slice` / `stall` 人工介入；跨树逃逸 |
| **D5 上下文经济学与 ACI 信噪比** (Token & Context) | `step_budget_exceeded`、`tool_guard` deny/rewrite、`totalCostUsd`/`avgCostPerBranchUsd`、`peakContextPct`/`p90ContextPct`（40% 甜点区）、`avgTurnDurationMs` | `harness-metrics.jsonl`（已采集：含 `AgentUsage` 按 `(branch, agentId)` 去重聚合；无样本时诚实 `null`/`UNVERIFIED`） | 步数超限趋零；低误杀 deny 率；P90 上下文 `<=40%`；Token 成本单调下降 | 高 override/误杀率（`>20%`）；无节制大输出灌入上下文 |
| **D6 人类终审杠杆与 Proof-of-Work** (Human Leverage) | `proof-of-work` 生成覆盖率、单 Change 人类审阅耗时、单次终审直通率 | `pipeline-run.mjs proof-of-work` 实时汇编；审阅耗时埋点 **`[PLANNED — Wave 1]`** | `<60s` 可读完证据包；1 Intent 仅 1 次最终交付确认 | 中途反复打断用户确认或凭裸 diff 盲审 |
| **D7 熵增治理与控制面瘦身** (Entropy GC) | `skills/paseo-pipeline/` 生产 LOC（`.mjs/.js/.ts/.sh`，排除 `test/`、`dist/`、`node_modules/`）；orphan workspace 数 | `scorecard` 实时静态扫描 + `pipeline-run.mjs entropy-gc`（W2-A2 已落地；当前 **12,996 LOC**，较 W2-A1 基线 `14,699` 净减 **1,703 LOC**） | 收敛至 `<=7,000` LOC；归档零孤儿 workspace | 连续两个迭代 LOC 净增且未删旧轨；孤儿 workspace 堆积 |
| **D8 离线基准与回归回放** (Golden Eval Replay) | 固定历史缺陷集回放通过率、审查召回率/误报率、路由准确率 | **`[PLANNED — Wave 3]`**（当前状态：`UNVERIFIED`） | 关键回归用例 `100%` 通过、零静默退化 | 调整策略/Prompt 无基准对比即上线 |

## 3. 必须长期恪守的 8 条核心架构设计原则与护城河不变量

1. **1 Intent = 1 `feat/*` Worktree，Continuous Phases，单一最终交付确认：** 同一用户意图的所有 Phase 顺序提交在同一个 `feat/*` 工作树，仅在全部通过外门禁后向人类确认一次合并/推送；上下文压缩用 checkpoint 接力，绝不为省上下文把半成品提前合入 `main`。
2. **Enabling Inner Loop, Strict Outer Gate：** 内循环追求极速反馈与低仪式感；`feat/* -> main` 外门禁绝不妥协——必须经 `tier2-verify --closure`、`risk-scan`、异构 `anchasi` 审查与人类独占 `HUMAN_ACCEPT`（非 reviewer 禁止自签 `PASS`）。
3. **确定性轨优于提示词祈祷：** 凡是 `<500ms` 能通过代码/AST/Git 机械验证的约束（契约结构、`SCEN-*` 追溯、脏树/漂移、测试弱化、租约越界），绝不推给 LLM 后期审查或靠加长 Prompt 祈祷。
4. **Read Parallel (`chanpin`) / Write Cohesive：** 只读调研天然并行且不占 writer 槽位；写入遵循同工作树细粒度文件租约 + 跨任务 DAG 背压队列，紧耦合模块始终保持单一 Owner，禁止将 1–3 文件修复或 review-fix 强拆为并行切片。
5. **收敛式异构温热审查：** 坚持 1+1 审查预算（收敛时硬上限 3）；R2/R3 优先就地 retarget / 温热复用健康异构 `anchasi` 会话，仅传入持久化 P0/P1 findings 与 `prevSha..HEAD` 增量 diff，避免每次冷启动全量重审。
6. **Git-Native 零冲突 Landing 语义：** 使用 `git merge-tree` 预检、稳定 `git patch-id --stable` 漂移保活、dirty-base 安全暂存还原（`stash create` 预演 + `--ff-only` + `apply --index`），以及 red-base 差量基线比对，用原生 Git 语义而非 Agent 绕行脚本解决整合。
7. **严苛遥测隔离：** 测试、fixture、临时目录写入绝不污染生产 `~/.paseo/harness-metrics.jsonl`；嵌套 `node --test` 子进程始终携带隔离开关，历史脏行在 `scorecard` 中显式过滤并报告数量。
8. **反元工程陷阱与 One-In-One-Out 剪枝纪律：** 任何新规则、新脚本或新 Hook 必须证明其对 8 维北极星的净 ROI，并在同一变更中删除被替代的冗余旧轨；牢记控制面瘦身红线（`<=7,000` LOC），拒绝为偶发问题新增 deny hook。

## 4. Burn-in 驱动的后续完善路线图与坚决不做的边界

- **Wave 1 — 观测闭环与 Burn-in 基线（进行中）：** 已落地两阶段分离审查契约、`<500ms` 前馈机械 Linter 以及 D5 真实 `AgentUsage` 上下文/Token/成本埋点（`watchdog.ts` → `scorecard` / `proof-of-work`）；仍待补齐终审耗时/直通率埋点（D6 `[PLANNED]`），持续积累干净遥测并校准 `scheduler.ts` 路由阈值。
- **Wave 2 — 熵增治理与持续流转（W2-A2/W2-A3/DAG）：** W2-A2 已裁撤零使用的 `slice_dispatch`/`slice_land`/`MergeTrain` 旧轨，收敛 `<gitDir>/paseo-change-state.json` 与 `.git/paseo-repo-map.md`，落地 `entropy-gc`，紧凑化 `pipeline-control-state.json`（6h/24h TTL + 消费后清空 `findingsReportSummary`），将 D7 生产 LOC 从 `14,699` 降至 `12,996`；W2-A3 补齐连续多 Change `workflow.continuous`（`auto_ship_local_and_continue`）、`wave_dispatch` 非轮询 `yield_turn` 交接、纯定时忙等拦截、尾部 scoped `STOP_SIGNAL_RE` 与脏树续跑、Wave-DAG 单写者过载软引导（`singleWriterReason`）以及 D2 `wavePlans`（`parallelWaveRate`、`singleWriterOverloadCount`）诚实度量；`dag-vertical-wave-scheduler` 新增确定性 Diamond-DAG `plan-wave` 编译器、运行时 `validateWaveDag`、原子 Wave 0 `Promise.all` 并发启动（共享 dirty baseline + provider 分散）、Critical-Path First + worktree 公平调度队列、上游失败级联 `blocked` 传播、冲突图版 `isWaveConcurrentReady`、串行链过载引导及 `scorecard` 默认当前仓库隔离（`--all-repos` 切全局），并通过 One-In-One-Out 剪枝维持 D7 生产 LOC `<=13,338` 基线；继续向 `<=7,000` LOC 收敛。
- **Wave 3 — 离线基准回放（D8）：** 从真实生产事故沉淀脱敏 Golden Eval 集，在调整 `policy.json`、审查策略或路由器前做离线回归回放与误报/漏报对比。
- **坚决不做的边界：**
  - 不重建重型静态 DAG `Tier 3` 编排器或恢复多套 schema；
  - 不引入常驻外部数据库来替代 Git/JSONL 轻量控制面；
  - 不以拟人化角色扮演仪式替代确定性检查；
  - 不允许自动化流程绕过人类终审直推 `main` 或由 Agent 自签 `HUMAN_ACCEPT` / `PASS`。
