# 09 · TUI 架构(SolidJS + opentui + worker)

opencode 的 TUI 是**业界少见的"用响应式框架渲染终端"**的实现:SolidJS + `@opentui/solid`,跑在主线程,server 跑在 worker 线程,RPC 通信 + SSE 事件订阅。本章拆解:进程模型、状态管理、组件树、渲染管线、键位、主题、插件。

## 1. 双线程拓扑

```
┌──────── Main Thread ────────┐    RPC      ┌──────── Worker Thread ────────┐
│  app.tsx                    │◄────────────►│  worker.ts                    │
│  ├─ createCliRenderer       │              │  ├─ Server.Default().app      │
│  ├─ render(<App/>)          │   EventSrc   │  │  (Hono server in worker)   │
│  └─ keyboard input          │◄─────────────┤  ├─ GlobalBus event forward   │
└─────────────────────────────┘              │  └─ SDK + plugin loading      │
                                             └───────────────────────────────┘
```

**主线程**:`cli/cmd/tui/thread.ts` 启动 worker,创建 worker fetch + EventSource(走 worker 提供的 SSE),然后跑 SolidJS 渲染。

**Worker 线程**:`cli/cmd/tui/worker.ts:46-95` 暴露 RPC:
```ts
{
  fetch(req)           // 转给 server.app.fetch(req)
  server()             // 拿 server URL/listener
  reload(directory)    // Instance.reload(...)
  shutdown()           // Instance.disposeAll
}
```
`GlobalBus.on("event", e => parentPort.postMessage(...))` 把事件转发主线程的 EventSource。

> 🚀 **观察**:这套拓扑让 TUI 启动只需 2 个进程通信开销,而且 server 的所有端点(包括 web UI、远端 attach)和 TUI 用的是**同一个 fetch**。fork 时如果想让 TUI 跑在远端 server(只本地渲染),把 worker.ts 删掉、thread.ts 直接 fetch 远端 URL 即可。

## 2. Effect 集成层(`cli/cmd/tui/layer.ts`)

```ts
CliLayer = Observability.layer + TuiConfig.layer + Npm.defaultLayer
```
TUI 进程并不深度跑 Effect runtime——仅在配置加载、npm 解析等地方用。**业务逻辑的 Effect 全在 worker 的 server 里**。这降低了 TUI 进程的 Effect overhead。

## 3. 全局 Store(`context/sync.tsx:34-106`)

```ts
const [store, setStore] = createStore<SyncState>()

interface SyncState {
  status: "loading" | "partial" | "complete"
  provider:        Provider[]
  agent:           Agent[]
  session:         Session[]
  session_status:  Record<sid, SessionStatus.Info>
  message:         Record<sid, MessageV2.Info[]>
  part:            Record<mid, MessageV2.Part[]>
  permission:      Record<sid, Permission.Request[]>
  question:        Record<sid, Question[]>
  command:         Command[]
  lsp:             LspStatus[]
  mcp:             Record<string, McpStatus>
  todo:            Record<sid, Todo.Info[]>
  vcs:             VcsInfo
  // ...
}
```

`event.subscribe()` 监听服务器事件,switch 到对应 case 用 `produce` / `reconcile` 局部更新。**关键优化**:用 `Binary.search` O(log n) 定位 message/part 的 index 再 reconcile,避免遍历整个数组。

辅助 store:
- `context/local.tsx`     — 本地选择(current agent/model、favorite、recent)
- `context/theme.tsx`     — 主题色 + 亮/暗自适应
- `context/keybind.tsx`   — 键位 + leader key 状态
- `context/kv.tsx`        — 持久化 KV(sidebar 偏好等)
- `context/route.tsx`     — 当前路由 home/session/plugin
- `context/dialog.tsx`    — 对话框栈
- `context/command.tsx`   — slash command 注册
- `context/prompt.tsx` / `context/prompt-history.tsx` / `context/prompt-stash.tsx` — prompt 输入态
- `context/frecency.tsx`  — 频率排序

## 4. Provider 嵌套(`app.tsx:140-201`)

19 层 Provider 嵌套(非常 React-style):
```
ErrorBoundary
└─ ArgsProvider                  // CLI args
  └─ ExitProvider                // 优雅退出
    └─ KVProvider                // 持久 KV
      └─ ToastProvider           // 通知
        └─ RouteProvider         // 路由
          └─ TuiConfigProvider   // tui.json 配置
            └─ SDKProvider       // OpencodeClient + EventSource
              └─ ProjectProvider // 项目/工作区
                └─ SyncProvider  // ★ 中央 store
                  └─ ThemeProvider
                    └─ LocalProvider     // 当前选择
                      └─ KeybindProvider
                        └─ PromptStashProvider
                          └─ DialogProvider
                            └─ CommandProvider
                              └─ FrecencyProvider
                                └─ PromptHistoryProvider
                                  └─ PromptRefProvider
                                    └─ <App/>
```

> 🚀 **观察**:这 19 层完全可以用 Solid 的 `createSimpleContext`(`context/helper.tsx`)合成、或者引入 nanostores 这类 atomic store。fork 时简化的空间很大。

## 5. Session 视图组件树(`routes/session/index.tsx:1024-1217`)

```
Session
└─ box (row, flexGrow:1)
   ├─ box (col)                          // 主区
   │  ├─ scrollbox (sticky bottom)        // 消息列表
   │  │  └─ <For each={messages()}>
   │  │      <Switch>
   │  │        Match user => UserMessage
   │  │        Match assistant => AssistantMessage
   │  │      </Switch>
   │  └─ Prompt sessionID={...}           // 输入框
   ├─ Sidebar (可选)
   ├─ PermissionPrompt (modal)
   └─ QuestionPrompt (modal)
```

**消息渲染**(`session/index.tsx:1418-1422`):
```ts
const PART_MAPPING = {
  text:      TextPart,
  tool:      ToolPart,
  reasoning: ReasoningPart,
}
```

**ToolPart 分发**(`session/index.tsx:1529-1575`):每个 tool 一个组件
```
Switch:
  bash    => Bash
  read    => Read
  edit    => Edit
  glob    => Glob
  grep    => Grep
  webfetch=> WebFetch
  ...
  (default) => GenericTool
```

`InlineTool`(行内紧凑):图标 + 名 + 简短参数 + 状态 spinner;`BlockTool`(块级):标题 + 输出 + 折叠按钮。

**Bash 详情**(`session/index.tsx:1765-1830`):命令简写、cwd 提示、output 截断 10 行可展开、metadata(exit code、耗时)。

## 6. opentui 渲染细节

opentui 是个**面向 SolidJS 的终端渲染器**。原生组件:`<box>`, `<text>`, `<scrollbox>`, `<code>`, `<markdown>`, `<diff>`, `<input>`, `<spinner>`, `<separator>`。

**streaming 组件**:`<code streaming={true}>` 和 `<markdown streaming={true}>` 是关键,它们**不重新渲染整棵子树,只 append 新 token**——这就是流式渲染高效的来源。

**虚拟化**:scrollbox 内置,`<For>` 是 keyed list,SolidJS 自动 diff,`virtua` 库没用上(在 catalog 里但 TUI 没引)。

## 7. 事件→渲染管线

```
1. server emit GlobalEvent (via Bus)
       ↓
2. SDK.eventSource on /global/event (SSE)
       ↓
3. context/sdk.tsx:60-96 收到 → 16ms 队列批处理 → emitter.emit("event", evt)
       ↓
4. context/sync.tsx 的 useEvent() 订阅:
     case "message.part.updated":
       parts = store.part[messageID]
       idx = Binary.search(parts, partID, p => p.id)
       setStore("part", messageID, idx, reconcile(part))
       ↓
5. SolidJS reactive: 任何 createMemo 依赖 store.part[mid] 自动重算
       ↓
6. <For> 检测 keyed list 变化 → 对应 PartComponent props 更新
       ↓
7. <code streaming={true}> 接收新 text → opentui 增量重绘终端
       ↓
8. 终端显示新 token (sticky scroll 自动滚到底)
```

**16ms 批处理**:防止高频事件引起 SolidJS 多次脏检查。

## 8. 键位系统(`context/keybind.tsx`)

```ts
keybinds = createMemo(() => 
  pipe(config.keybinds ?? {}, mapValues(v => Keybind.parse(v)))
)
state = { leader: false }
```

**Leader key**:类 vim 模式。按下 leader → `state.leader = true` 2 秒,再按下一个键触发组合键(比如 `<leader>q` = quit)。

**键位作用域**:`useKeyboard()` hook 在组件内监听,传 keybind id 到 `useKeybind().match(...)`。
- 全局键(在 `app.tsx` 注册):agent/model/session/theme cycle、help、exit
- 局部键(在组件):messages_next/prev、input_undo/del/autocomplete...

## 9. 主题系统(`context/theme.tsx:88-120`)

35+ 内置主题(`context/theme/*.json`):dracula、nord、gruvbox、catppuccin、tokyonight、everforest、kanagawa、rosepine、…

JSON schema:
```ts
{
  theme: {
    background, text, primary, secondary, accent,
    success, warning, error, info,
    selectedListItemText?, thinkingOpacity?,
    ...
  }
}
```

**亮/暗模式**:`app.tsx:123` 的 `getTerminalBackgroundColor()` 探测终端背景,自动切对应主题。可锁定(`theme.mode.lock` command)。

**Nerd Font**:opentui 探测终端能力;无 Nerd Font fallback ASCII。logo 是 27KB Unicode 艺术(`component/logo.tsx`)。

## 10. TUI 配置(`config/tui.ts:92-148`)

3 层 merge(后覆盖前):
```
1. ~/.config/opencode/tui.json       (user 全局)
2. $OPENCODE_TUI_CONFIG              (临时覆盖)
3. <repo>/.opencode/tui.json + 父目录链 (project)
```

字段:`keybinds, theme, plugin[], mouse, diff_style, ...`。

## 11. TUI 插件系统(`plugin/runtime.ts` + `plugin/api.tsx`)

**`feature-plugins/`**:**内置 first-party 插件**(硬编码,但通过插件接口注册):
- `home/`(logo / tips / footer)
- `sidebar/`(agent / files / lsp / mcp / context / todo / footer)
- `system/`(plugins 管理界面)
通过 `TuiPluginRuntime.Slot()`(`app.tsx:868`)在 UI 中插入。

**`plugin/`**:**第三方 / 用户插件**(动态加载):
- 读 `tui.json.plugin[]`
- 调用 `plugin.tui({api: TuiPluginApi})` 注册路由/命令/keybind/slot

`TuiPluginApi`(`plugin/api.tsx`):
```ts
{
  route:    { register, navigate, current }
  state:    { ready, config, provider, session, ... }    // 只读
  sdk:      { client, fetch, event }
  sync:     { data, ready }
  kv:       { get, set }
  dialog:   { show, replace, clear }
  theme:    { theme, mode, locked }
  command:  { register, trigger }
  keybind:  { all, match }
  toast:    { show, error }
  renderer: opentui renderer (低层 access)
}
```

> 🚀 **观察**:TUI 的插件 API 已经设计得不错。fork 时直接保留这套 API,但**底层实现(opentui+SolidJS → 例如 ratatui+Rust)可以全换**——只要 TuiPluginApi 兼容,生态就保。

## 12. 完整链路:按 Enter 发消息 → token 出现在终端

```
1. Prompt 组件(component/prompt/index.tsx:200+)
   ├─ textarea Enter listener
   ├─ 收集 parts: text + files + agents
   └─ sdk.client.session.message({sessionID, parts, ...})

2. SDK fetch → worker RPC → worker server
   └─ Server.Default().app.fetch(req)

3. Server SessionRoutes.prompt → SessionPrompt.prompt → runLoop
   └─ 流式产 message + parts events
   └─ Bus.publish(MessageV2.Event.PartDelta) ...

4. worker GlobalBus.on("event", e => postMessage)

5. 主线程 EventSource 收事件 → context/sdk.tsx:60-96 16ms 批处理

6. context/sync.tsx 的 case 处理 → setStore(reconcile)

7. createMemo(messages()) 重算 → <For> diff

8. <code streaming={true}> append token → opentui 增量 paint

9. 终端显示 token(sticky scroll 自动追底)

10. 完成 → finish event → permission/question 弹层(若有)
```

## 🔍 关键文件索引

```
cli/cmd/tui/
├── worker.ts                    # Worker server 入口
├── thread.ts                    # 主线程 + worker 启动 + EventSource
├── app.tsx                      # render() 入口 + 19 层 Provider
├── attach.ts                    # opencode attach <url> 命令
├── win32.ts                     # Windows 控制台兼容
├── event.ts                     # 事件订阅 hook
├── layer.ts                     # Effect Layer
├── context/
│   ├── sync.tsx                 ★ 中央 store
│   ├── sdk.tsx                  # SDK + Event 订阅 + 16ms batch
│   ├── route.tsx
│   ├── local.tsx
│   ├── theme.tsx + theme/*.json # 主题(35+)
│   ├── keybind.tsx              # 键位 + leader
│   ├── kv.tsx                   # 持久 KV
│   ├── helper.tsx               # createSimpleContext
│   └── plugin-keybinds.ts
├── routes/
│   ├── home.tsx
│   └── session/
│       ├── index.tsx            ★ 主体 (1900+ 行)
│       ├── footer.tsx
│       ├── sidebar.tsx
│       ├── permission.tsx
│       ├── question.tsx
│       ├── dialog-*.tsx
│       └── subagent-footer.tsx
├── component/
│   ├── prompt/                  # Prompt 输入子系统
│   ├── dialog-*.tsx             # model/agent/provider/theme dialogs
│   ├── border.tsx, spinner.tsx, logo.tsx
│   └── ...
├── ui/
│   ├── dialog.tsx, dialog-select.tsx, dialog-alert.tsx
│   ├── toast.tsx
│   └── spinner.ts
├── config/tui.ts                # TUI 配置 schema + loader
├── util/
│   ├── clipboard.ts, editor.ts, terminal.ts
│   ├── scroll.ts, selection.ts, signal.ts
│   ├── model.ts, transcript.ts, sound.ts, revert-diff.ts
├── plugin/
│   ├── runtime.ts, api.tsx, slots.ts, internal.ts
└── feature-plugins/
    ├── home/, sidebar/, system/
```

## 🧠 本节难点

1. **opentui 是个小众生态**,bug fix 全靠自己改(repo 里 catalog 钉死版本 0.1.99,还有 patch 补丁)。
2. **19 层 Provider 嵌套**让追踪 prop 流动困难,新人改 UI 容易在 Provider 顺序上踩雷。
3. **Solid Store 的 mutation 边界**:`reconcile` 和 `produce` 用错就触发整个组件重渲。
4. **键位冲突**:全局 vs 局部 keybind 没有强制优先级机制,容易互相吃。
5. **流式 markdown 解析**:`<markdown streaming={true}>` 部分的解析容错对未闭合 code block 表现?(具体看 opentui)
6. **dialog 栈管理**:DialogProvider 的 `replace/clear/show` 看着是栈,但被多个组件同时操作时易乱。

## 🚀 可创新点

1. **TUI 完全替换为 ratatui + Rust**:opentui 性能好,但启动延迟和 Bun + SolidJS 整体 cold start 比 Rust 慢一截。fork 的"差异化卖点"之一可以是"启动 < 50ms 的 Rust TUI"。
2. **TUI 替换为 web/electron-only**:对终端不那么 hardcore 的用户,放弃终端,做高质量 PWA / Tauri,屏幕利用率更高。
3. **简化 Provider 嵌套**:用 nanostores / atomic state 重构,把 19 层压成 3 层。
4. **TUI 插件 API 稳定化 + 文档化**:把 `TuiPluginApi` 文档写好+加版本号,让外部贡献插件。
5. **Sidebar 自由组合**:目前 sidebar 是固定的 (agent/files/lsp/mcp/context/todo/footer),fork 可以改成"用户拖拽自定义 panel"。
6. **多窗格(tmux-like)**:一个 session 内开多个 panel,左侧聊天右侧实时 file viewer / log tail。
7. **可视化 step replay**:基于 v2 event-sourcing,加一个"slider 拖到任意 step"的回放面板。
8. **TUI 与 GUI 共享视图**:把 SolidJS 组件抽象到能跑 web 也能跑 opentui,一套 UI 双端渲染。
9. **streaming 渲染对象化**:让 tool 卡片在执行过程中可以"局部展示进度"(bash 跑了 50% 了 / read 已读 N/M 行)。tool 的 `metadata()` 已经支持,UI 还没充分利用。
10. **彻底重写**——基于 textual(Python) 或 Charm Bracelet bubbletea(Go),如果你正想学习这两个生态的话。

## ❓ 遗留问题

- worker → 主线程的 EventSource 协议(直接传 SSE 字节还是结构化 message?)
- DialogProvider 的栈/锚点机制具体长啥样
- prompt-history / prompt-stash / frecency 三者怎么协同(prompt 历史 + 草稿箱 + 频率排序)
- TUI 端如何处理 `prompt_async`(异步消息接口)
