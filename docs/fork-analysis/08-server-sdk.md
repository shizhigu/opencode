# 08 · Server / SDK / 客户端解耦

opencode 的"任意客户端 attach 同一台 server"模式由 Hono + hono-openapi + 自动生成的 TypeScript SDK 三件事组成。本章拆掉这套机制,标出装配链、路由分层、SSE/WS、SDK 生成、加新端点的最小步骤。

## 1. 装配链(`server/server.ts:36-71`)

```ts
const app = new Hono()
  .onError(ErrorMiddleware) // ① 全局错误 → JSON
  .use(AuthMiddleware) // ② Basic Auth(可选)
  .use(LoggerMiddleware) // ③ 请求日志 + 计时
  .use(CompressionMiddleware) // ④ gzip(部分路径排除)
  .use(CorsMiddleware(opts)) // ⑤ CORS
  .route("/global", GlobalRoutes()) // ⑥ 全局路由

const runtime = adapter
  .create(app) // #hono → bun 或 node adapter,顺便取 upgradeWebSocket

  // 模式 A:工作区固定模式(Flag.OPENCODE_WORKSPACE_ID 已设)
  .use(InstanceMiddleware(workspaceID)) // ⑦ Instance.provide(directory, fn)
  .use(FenceMiddleware) // ⑧ x-opencode-sync 同步栅栏
  .route("/", InstanceRoutes(upgradeWebSocket))

  // 模式 B:多工作区模式
  .route("/", ControlPlaneRoutes()) // ⑨ /auth/* 等
  .route(
    "/",
    new Hono()
      .use(InstanceMiddleware())
      .route("/experimental/workspace", WorkspaceRoutes())
      .use(WorkspaceRouterMiddleware(upgradeWebSocket)),
  ) // ⑩ 跨机器路由
  .route("/", InstanceRoutes(upgradeWebSocket))
  .route("/", UIRoutes()) // ⑪ web UI 静态
```

> 🚀 **观察**:整个 server 在 `Flag.OPENCODE_WORKSPACE_ID` 这一个开关下分两种部署形态——单工作区和多工作区。**fork 时如果只想做"个人工具",可以直接砍掉 ControlPlane / WorkspaceRouter 两层,代码量减半**。

## 2. 三层路由的边界

| 层               | 是否需要 Instance ALS           | 典型路由                                                                                  | 文件                                 |
| ---------------- | ------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------ |
| **Global**       | ❌                              | `/global/health`、`/global/event`、`/global/config`、`/global/dispose`、`/global/upgrade` | `server/routes/global.ts`            |
| **ControlPlane** | ❌                              | `/auth/{providerID}` (PUT/DELETE)、`/doc` (OpenAPI JSON)                                  | `server/routes/control/index.ts`     |
| **Instance**     | ✅(InstanceMiddleware 装好 ALS) | 所有 `/session/*` `/file/*` `/pty/*` `/project/*` `/permission/*` `/event`                | `server/routes/instance/*.ts`        |
| **Workspace**    | ✅ + 路由选择                   | `/experimental/workspace/*`                                                               | `server/routes/control/workspace.ts` |

## 3. 完整 REST 端点速查

### 3.1 Session 管理(`instance/session.ts`)

```
GET    /session                              → Session.Info[]
GET    /session/status                       → Record<sid, SessionStatus.Info>
GET    /session/:id                          → Session.Info
GET    /session/:id/children                 → Session.Info[]
GET    /session/:id/todo                     → Todo.Info[]
GET    /session/:id/diff                     → FileDiff[]
GET    /session/:id/message                  → MessageV2.Info[] (paginated)
GET    /session/:id/message/:mid             → { info, parts }
POST   /session                              → Session.Info  (create)
POST   /session/:id/init                     → boolean (生成 AGENTS.md)
POST   /session/:id/fork                     → Session.Info
POST   /session/:id/abort                    → boolean        ★ 中断当前 prompt
POST   /session/:id/share                    → Session.Info   (开启分享)
POST   /session/:id/summarize                → boolean
POST   /session/:id/revert                   → Session.Info
POST   /session/:id/unrevert                 → Session.Info
POST   /session/:id/message                  → AssistantMessage  ★ 主入口
POST   /session/:id/prompt_async             → 204
POST   /session/:id/command                  → { info, parts } (slash command)
POST   /session/:id/shell                    → { info, parts }
POST   /session/:id/permissions/:pid         → boolean (回 ask)
PATCH  /session/:id                          → Session.Info
PATCH  /session/:id/message/:mid/part/:pid   → MessageV2.Part
DELETE /session/:id                          → boolean
DELETE /session/:id/share                    → Session.Info
DELETE /session/:id/message/:mid             → boolean
DELETE /session/:id/message/:mid/part/:pid   → boolean
```

### 3.2 其他实例路由

```
GET  /project   /project/current   /project/reload
GET  /config    PATCH /config
GET  /permission   POST /permission/:id/reply
GET  /question     POST /question/:id/reply
GET  /provider     POST /provider/:id/oauth/{authorize,callback}
GET  /pty   POST /pty   GET/PUT/DELETE /pty/:id   WS /pty/:id   ★
GET  /file/*  POST /file/*  PATCH /file/*  DELETE /file/*
POST /instance/dispose
GET  /path
GET  /event                                     ★ SSE 实例事件流
```

### 3.3 Global 路由

```
GET   /global/health                       → { healthy, version }
GET   /global/event                        → SSE GlobalEvent stream
GET   /global/config                       → Config.Info
PATCH /global/config                       → Config.Info
POST  /global/dispose                      → boolean
POST  /global/upgrade                      → { success, version|error }
```

### 3.4 ControlPlane

```
PUT   /auth/:providerID                    → boolean (写凭证)
DELETE /auth/:providerID                   → boolean
GET   /doc                                 → OpenAPI JSON
```

> 🚀 **观察**:**`prompt_async` 与 `message` 同时存在**——前者只 ack 立返(204),客户端通过 `/event` SSE 等结果;后者返回完整 Message。fork 时可以只保留 async 一种,简化协议(见 03-session-loop §7 的"NDJSON 流式化"提议)。

## 4. WebSocket 与 SSE 双通道

**WebSocket 当前主要用于** PTY 交互(`/pty/:id`)。还有一个内部用的 `/__workspace_ws` 给跨工作区代理用。

**SSE 才是"事件流"主通道**:`/global/event` 和 `/event`。每 10s 心跳。订阅源是 `Bus.subscribeAll()`(实例级)和 `GlobalBus`(进程级)。

事件 schema:

```ts
GlobalEvent {
  directory, project, workspace,
  payload: {
    type: "message.updated" | "message.part.updated"
        | "permission.asked" | "permission.replied"
        | "session.idle" | "session.busy" | "server.instance.disposed"
        | ...
    properties: <type-specific>
  }
}
```

> 🧠 **难点**:WS 和 SSE 并存是历史包袱(PTY 必须 WS 全双工,事件单向)。用 GraphQL Subscriptions(over WS) 或 NDJSON(over fetch) 可以统一,但都要重写客户端。

## 5. SDK 自动生成(`packages/sdk/js/script/build.ts`)

```bash
1. 生成 OpenAPI spec:
   $ bun --cwd packages/opencode dev generate > ../sdk/openapi.json
   # 内部:server.ts:openapi() → 重新建一个 app(避免 errorHandler 吞掉描述符)
   #          → hono-openapi:generateSpecs(app, {info, openapi: "3.1.1"})

2. 用 @hey-api/openapi-ts 把 spec → ts 代码:
   createClient({
     input: ./openapi.json,
     output: { path: ./src/v2/gen },
     plugins: [
       @hey-api/typescript,    # types
       @hey-api/sdk,           # OpencodeClient class
       @hey-api/client-fetch   # fetch-backed transport
     ]
   })

3. prettier + tsc
```

`describeRoute({summary, operationId, responses})` 在每个路由声明里,被 `generateSpecs` 摘出来变成 OpenAPI;`validator("json", zodSchema)` 自动转 schema。这套**约定大于配置**让 SDK 始终和路由同步。

## 6. 客户端 attach 流程

启动 `opencode serve --port 4096` 后:

```
TUI:    bun dev → worker.ts 起 server → 主线程 RPC + EventSource attach
TUI 远程: opencode attach http://host:4096 → SDK + EventSource
Web:    bun --cwd packages/app dev → SDK + fetch
Tauri:  packages/desktop → webview 内跑 packages/app
ACP:    opencode acp → JSON-RPC over stdio,内部还是 SDK
```

每个 HTTP 请求带 `x-opencode-directory: <abs path>` header,`InstanceMiddleware` 据此 `Instance.provide(directory, fn)`,后续 service 走 InstanceState 隔离。

## 7. proxy / fence(`server/proxy.ts`、`server/fence.ts`)

**Fence**:多客户端写 → 同一 SQLite 行的并发问题。`x-opencode-sync` 头里带"我看到的最新事件序号",server 处理写之后等 `Fence.wait()` 把后续事件 flush 出去再回响应,客户端就能保证看到自己的写已经反映在事件流。

**Proxy**:多机器场景,`WorkspaceRouterMiddleware` 检测目标 workspaceID 不在本地→把请求/WS 透传到远端 server。`/__workspace_ws` 是内部 WS proxy 桥。

> 🚀 **观察**:fork 后如果不打算做云端协作,可以**整体砍掉 proxy/fence/workspace 三套**。这样 single-user single-machine 部署的代码量能再瘦一圈。

## 8. mDNS(`server/mdns.ts`)

`bonjour-service` 把 server 注册成 `opencode-{port}._http._tcp.local.`,前提是 `--mdns` 开了 + hostname 不是 localhost。**用途**:同一局域网另一台机器(手机/平板)零配置发现 server。

## 9. 加一个新 REST 端点的最小步骤

1. **写 service**(`src/foo/foo.ts`):`Service` class + `layer` + `defaultLayer`
2. **挂到 AppLayer**(`src/effect/app-runtime.ts`):`Layer.mergeAll(..., Foo.defaultLayer)`
3. **写路由**(`src/server/routes/instance/foo.ts`):
   ```ts
   import { describeRoute, resolver, validator } from "hono-openapi"
   export const FooRoutes = () => new Hono().post("/",
     describeRoute({summary:"...", operationId:"foo.do", responses:{200:{...}}}),
     validator("json", zodSchema),
     async (c) => jsonRequest("FooRoutes.do", c, function*() {
       const svc = yield* Foo.Service
       return yield* svc.do(c.req.valid("json"))
     })
   )
   ```
4. **挂到 InstanceRoutes**(`src/server/routes/instance/index.ts`):`.route("/foo", FooRoutes())`
5. **重新生成 SDK**:`./script/generate.ts`
6. 客户端就有了 `client.fooDo(...)` 类型安全方法

## 10. 加一个新 Effect 服务的最小步骤

```ts
// src/foo/foo.ts
export interface Interface { do: () => Effect<void> }
export class Service extends Context.Service<Service, Interface>()("@opencode/Foo") {}
export const layer: Layer<Service, never, Dep1.Service | Dep2.Service> = Layer.effect(
  Service,
  Effect.gen(function*() {
    const dep1 = yield* Dep1.Service
    // 如果是 per-instance:
    const state = yield* InstanceState.make<State>(Effect.fn("Foo.state")(function*(ctx) { ... }))
    return Service.of({ do: Effect.fn("Foo.do")(function*() { ... }) })
  })
)
export const defaultLayer = layer.pipe(
  Layer.provide(Dep1.defaultLayer),
  Layer.provide(Dep2.defaultLayer),
)
export * as Foo from "./foo"   // 自再导出
```

然后:

- 加到 `src/effect/app-runtime.ts` 的 `AppLayer.mergeAll(...)`
- 任何 service 内 `const foo = yield* Foo.Service` 即可用

## 🔍 关键文件索引

| 文件                                   | 作用                                 |
| -------------------------------------- | ------------------------------------ |
| `server/server.ts`                     | 装配 + listen + openapi()            |
| `server/middleware.ts`                 | Auth/Logger/Compression/CORS/Error   |
| `server/fence.ts`                      | x-opencode-sync 同步栅栏             |
| `server/workspace.ts`                  | 多工作区路由选择                     |
| `server/proxy.ts`                      | HTTP/WS 跨工作区转发                 |
| `server/mdns.ts`                       | mDNS 公布                            |
| `server/projectors.ts`                 | 把 Effect Service 注入 c.var(请求级) |
| `server/routes/global.ts`              | 全局路由                             |
| `server/routes/control/*`              | ControlPlane + Workspace             |
| `server/routes/instance/*`             | 实例路由(session/file/pty/...)       |
| `server/routes/instance/middleware.ts` | InstanceMiddleware                   |
| `server/routes/ui.ts`                  | web UI 静态托管                      |
| `packages/sdk/js/script/build.ts`      | SDK 生成入口                         |

## 🧠 本节难点

1. **OpenAPI 元数据丢失**:`hono-openapi` 在子 sub-app 有自定义 errorHandler 时,`describeRoute` 的 metadata 会被 `route(...)` 包装吃掉,所以 `openapi()` 必须**重新装配一次完整 app**(server.ts 注释)。这是个隐性约束,改路由结构容易踩。
2. **Fence 与重试 race**:同一 session 同时被多客户端 prompt 时,fence 必须保证后到的请求看到先到请求的事件,否则历史顺序错乱。
3. **WS upgrade 在 Hono 里要手动适配**:`runtime = adapter.create(app)` 才能拿到 `upgradeWebSocket`,这一段 bun/node 适配在 `#hono`(import alias)切换。
4. **跨工作区代理时认证如何透传**:Auth header 要原样转发还是重签名是个安全决策。

## 🚀 可创新点

1. **NDJSON 全局流式协议**:把所有"实时事件 + prompt response"合并成一种 NDJSON 流,客户端只订阅一个端点。
2. **GraphQL/tRPC 替换 Hono+OpenAPI**:类型推断更原生,不用走 OpenAPI 中转。
3. **Server 完全用 Rust/Go 重写**:Effect runtime overhead 在每个请求都要装配 Layer,server 用低开销语言写一遍,客户端兼容协议。
4. **WebTransport / HTTP/3**:替代 WS+SSE 双通道。
5. **多目录的内存共享分析器**:开个 admin 端点 `/global/instances` 显示当前 attached 目录、各自占多少内存、ScopedCache 命中率。
6. **API 版本化**:目前一个 `1.0.0`,以后破坏性改动没法兼容老 client。引入 `/v2/...` 路径或 `Accept: application/vnd.opencode.v2+json`。
7. **可插拔的 Auth backend**:Basic Auth 太弱,加 OIDC/SSO/team auth 让多人共享一台 server 安全可控。
8. **fence 改成 vector clock**:多写者真要协作时栅栏不够,要更强的 CRDT 模型。

## ❓ 遗留问题

- `projectors.ts:initProjectors()` 到底干啥(server 启动时跑一次,可能是把 service 注入 hono 的 `c.var`)
- `share-next.ts`(373 行)和老 `share/session.ts` 的关系
- WebSocket 协议升级在远程 attach + session prompt streaming 是否真的用到(还是只 PTY)
- packages/sdk/js 里 `v2/` 目录(自动生成)和 `client.ts`(手写)如何分工
