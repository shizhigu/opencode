# 92 · Fork 改造路线图(M1-M3)

把 91 章的创新机会按"先后依赖 + 单次产出可学到的最多东西"重排,切成 3 个里程碑。每个里程碑是一个**自包含的可演示版本**——完成 M1 你已经有一个"个人能用"的差异化 fork,M2/M3 是把它做成"行业有人想用"的程度。

> **设计思路**:
>
> - **memory + tool + multi-agent harness 三个用户原话方向都覆盖**,但每个方向不全做完,而是按"学到的东西最多 + 单次见效"切片
> - **基础设施(v2 event-sourcing)放 M2**:不是因为它不重要,而是 M1 先用 v1 跑通,你才能体会"为什么需要 v2"
> - **每个里程碑都有一个 north-star feature**:对外宣讲的"差异化卖点"
> - 每个 task 都引用了 91 章的编号,可以反查源头分析

---

## M1:个人增强版(预计 4-6 周)

**North-star**:**带跨 session 项目记忆的 opencode**——开新 session 不用重新解释项目,agent 自动 recall 上次干了啥。

### 1.1 任务清单

| 优先级 | Task                                             | 91 编号      | 工作量 |
| ------ | ------------------------------------------------ | ------------ | ------ | ---- |
| ★★★    | 项目级 memory 层(MEMORY.md + memory_entry table) | M1           | 1 周   |
| ★★★    | Memory 注入 hook(在 system prompt 装配前)        | M8           | 0.5 周 |
| ★★★    | `/memory save / list / forget` slash command     | (新)         | 0.5 周 |
| ★★     | AGENTS.md cache_control 自动化(不重复发)         | M9           | 0.5 周 |
| ★★     | 可并行 read-only tool(Tool.Def 加 `pure` 标记)   | T2           | 0.5 周 |
| ★★     | bash AST 扩展覆盖 `>` `>>` `                     | ` `&&`       | T7     | 1 周 |
| ★★     | dynamic description 静态化(保 prompt cache)      | T8           | 0.5 周 |
| ★      | TUI 加 context budget bar(可视化 token 用量)     | M6           | 0.5 周 |
| ★      | Plugin 拿到 `registry/mcp/skill` readonly 接口   | (11 章 §5.1) | 0.5 周 |

**总计**:5-6 周

### 1.2 学到的东西

- **Memory 系统的数据建模**:type/content/scope/decay 都要想清
- **Effect Service 完整实现一遍**:Memory.Service、layer、defaultLayer、InstanceState 全套
- **SQLite Drizzle 写完整 CRUD + 迁移**
- **prompt engineering**:memory entries 怎么压缩进 system 不爆 cache
- **bash tree-sitter 解析进阶**(为 M2 的 sandbox 打底)
- **plugin hook 全链路实战**

### 1.3 验收

```
新建一个 session,告诉 agent "我喜欢 vitest 不喜欢 jest"
→ agent 调 memory.save tool 写下偏好

关闭 opencode,新建另一个 session
→ agent 自动收到 system prompt 里有这条偏好
→ agent 写测试时直接用 vitest

`/memory list` 显示所有保存的偏好/事实
`/memory forget jest-related` 删除指定条目
```

### 1.4 不做的事

- 不上 embedding(M2 再做)
- 不改 agent loop 结构
- 不做 v2 event-sourcing
- 不动 TUI 大改
- 不做真 sandbox

---

## M2:基础设施升级版(预计 8-12 周)

**North-star**:**支持时光机回放的 opencode**——TUI 上拖 slider 回到任意 step,基于 v2 event-sourcing。

### 2.1 任务清单

| 优先级 | Task                                                | 91 编号 | 工作量 |
| ------ | --------------------------------------------------- | ------- | ------ |
| ★★★    | 完成 v2 SessionService(`create/prompt/fromID` 实现) | V1      | 3 周   |
| ★★★    | 在 runLoop 内同写 v1 + v2 events(双写期)            | V1      | 1 周   |
| ★★★    | Event-driven 重构 SessionProcessor 的事件处理       | V1      | 1 周   |
| ★★★    | TUI time-travel slider(基于 stepWith replay)        | V2      | 1 周   |
| ★★     | Embedding-based 跨 session 检索(sqlite-vec + onnx)  | M2      | 2 周   |
| ★★     | Tool 输出深度档案 + FTS5 索引                       | M3      | 1 周   |
| ★★     | Snapshot of state 每 100 events 快照(replay 加速)   | V10     | 0.5 周 |
| ★★     | NDJSON 流式协议替换"双通道"(prompt + event 合一)    | A6, Q1  | 1 周   |
| ★      | Session 用户偏好长期记忆 profile.md                 | M5      | 0.5 周 |

**总计**:10-12 周

### 2.2 学到的东西

- **Event sourcing 完整实战**:appendOnly + projection + snapshot + replay
- **CRDT 思想入门**(为 M3 collab 铺路)
- **本地 embedding pipeline**:onnx-runtime / `@xenova/transformers` 在 Bun 跑通
- **SQLite FTS5 + sqlite-vec 联合查询**
- **协议设计**:NDJSON 增量流的 framing / backpressure
- **TUI 复杂状态的 time-travel UI**

### 2.3 验收

```
跑一个有 50 步的 session(让 agent 重构一个文件夹)
→ TUI 底部出现 slider
→ 拖到第 25 步,UI 显示当时的状态
→ 文件回到第 25 步对应的 snapshot
→ 拖回最新状态,文件恢复

写代码:打开任意旧 session,问 "我们之前怎么调那个 stripe webhook 的"
→ agent 调 recall(query) 拿到旧 session 的相关片段
→ 直接给出答案,无需用户翻历史
```

### 2.4 不做的事

- 不做真正的 multi-device collab(M3)
- 不做 v1 完全淘汰(双写期保留)
- 不动 sandbox / 安全相关

---

## M3:行业差异化版(预计 12-16 周)

**North-star**:**真·并行 multi-agent + 真 sandbox**——主 session 同时跑 5 个 explore subagent,每个在 firecracker 沙箱内,共享 blackboard memory,reviewer agent 自动 review implementer agent。

### 3.1 任务清单

| 优先级 | Task                                                        | 91 编号 | 工作量     |
| ------ | ----------------------------------------------------------- | ------- | ---------- | --- | ---- |
| ★★★    | 真·并行 subagent(Bus event + SyntheticPart inject)          | H1      | 3 周       |
| ★★★    | Shared blackboard memory(N 个 subagent 共享 working memory) | H3      | 2 周       |
| ★★★    | Agent-to-agent dialogue 抽象(reviewer ↔ implementer)       | H2      | 2 周       |
| ★★★    | Subagent DAG 编排(task 间依赖)                              | H9      | 2 周       |
| ★★     | 真 sandbox(firecracker / gVisor 跑 bash)                    | S1      | 3 周       |
| ★★     | bash AST 全覆盖(redirect/pipe/&&/                           |         | /...)      | S2  | 1 周 |
| ★★     | 网络白名单(webfetch/bash 限定域名)                          | S3      | 0.5 周     |
| ★★     | MCP server 隔离                                             | S5      | 1 周       |
| ★      | AST-aware edit tool(基于 ts-morph / tree-sitter rewrite)    | T1      | 3 周(选做) |
| ★      | CRDT 多客户端协作(Y.js + 现有 SyncEvent)                    | V3      | 3 周(选做) |

**总计**:14-16 周(选做项另计)

### 3.2 学到的东西

- **并发 subagent 的同步原语**:Bus pub/sub + Deferred + 状态合并
- **firecracker / gVisor 真 sandbox 实战**
- **multi-agent 设计模式**:blackboard / DAG / dialogue
- **AST 操作的工程化**(选做)
- **CRDT 实战**(选做)

### 3.3 验收

```
"@general 用 5 个并行 subagent 把 packages/opencode/src 的所有 service 列出来"
→ 主 session 同时 spawn 5 个 explore subagent
→ TUI 显示 5 个并行进度条
→ 任一完成,SyntheticPart 自动注入主 session
→ 5 分钟全部完成,主 agent 自动 summary

"实现 dark mode 切换 → reviewer agent 必须 approve"
→ implementer agent 写 PR
→ 自动 spawn reviewer agent 看 diff
→ reviewer 提 feedback
→ implementer 修
→ 来回 3 轮收敛
→ 最终 PR 提交

任意 bash 命令(包括 `rm -rf /` / `curl evil.com`)
→ 默认在 firecracker microVM 跑
→ rm 只能动 worktree mount
→ curl 只能联白名单域名
```

### 3.4 不做的事

- 不做 enterprise SSO(自家工具不需要)
- 不做 cloud share(本地够)
- 不做 web/mobile 客户端(TUI 优先)

---

## 顺序依赖图

```
M1 (memory + tool 优化 + bash 安全前哨)
   └─► M2 (v2 event-sourcing + embedding + time-travel)
        └─► M3 (multi-agent 并行 + sandbox + AST edit)
```

**为什么这个顺序**:

- M1 不动核心架构,先**学会 opencode 的写法**——Service / InstanceState / Tool / Plugin / Permission 全都摸过
- M2 上 v2,**真正读懂 runLoop**——这是 opencode 最深的代码,改完你就懂顶级 agent 是怎么写的
- M3 在 v2 之上做并行 agent,**这是 fork 的真正差异化**

## 跨阶段贯穿的事

**做 M1 之前**:

- 在 fork 仓库建 `docs/`(可以基于本系列继续记)
- 跑通 `bun dev`、`bun typecheck`
- 写一个最小 hello-world plugin(熟悉 plugin 写法)
- 给自己开一个 issue tracker(github project)

**每个 M 之后**:

- 写一篇博客记录(对外讲 + 自我复盘)
- 把可独立提交的 改动 PR 回上游 opencode(贡献顶级项目的票)
- 做一次性能 profile(bun --inspect / observability)对比改动前后

## 上游贡献候选(每个 M 都会产生)

可单独拿去给 opencode 提 PR 的(不破坏向后兼容):

- M1.bash AST 扩展覆盖 redirect/pipe(填漏洞,接受度高)
- M1.AGENTS.md cache_control(性能优化)
- M1.Plugin 互操作 readonly 接口(别人也想要)
- M2.NDJSON 协议(协议设计需要 RFC 化)
- M2.Snapshot of state(性能优化)
- M3.Sandbox 模式(可能需要 issue 讨论先)

## ROI 总结

| 维度         | M1     | M2      | M3       |
| ------------ | ------ | ------- | -------- |
| 工作量       | 4-6 周 | 8-12 周 | 12-16 周 |
| 学习收益     | ★★★★   | ★★★★★   | ★★★★★    |
| 演示效果     | ★★★    | ★★★★    | ★★★★★    |
| 上游贡献机会 | ★★★    | ★★★     | ★★       |
| 可独立 ship  | ✅     | ✅      | ✅       |

**总耗时 6-9 个月**,是非全职情况下"边学边写"的合理节奏。

## 完成 M3 之后

你将拥有:

- 一个**带项目记忆 + 时光机 + 真并行 multi-agent + sandbox** 的 opencode fork
- 对**Effect / CRDT / event sourcing / sandbox / multi-agent / RAG** 这 6 大块都有实战
- 至少 5-10 个上游 PR 经验(贡献顶级项目的硬通货)
- 一系列博客 / 演讲材料(对外影响力)
- **完全有能力贡献到任何顶级 coding agent 项目**(Aider/Claude Code/Cline/Cursor 任何一家)

如果还想继续:

- 把 fork 改成商业化产品(虽然你说了不商业化,但路径是顺的)
- 投身 multi-agent research(MIT/Stanford/Anthropic 等机构都有相关组)
- 写一本"现代 coding agent 架构"的书

## 致用户

这套路线图基于本系列 13 篇深度分析(00-13 + 90/91)的所有发现。每一项任务背后都能在前 13 章找到具体的源码引用、设计原因、和"为什么这样改"的论证。

**最重要的一条建议**:**不要先想"我要怎么实现",而要先想"我做完这一项,能写一篇怎样的文章"**。文章是对外的,但写文章的过程会逼你把每个细节理清,这就是顶级工程师的成长方式。

完毕。本系列文档到此结束。
