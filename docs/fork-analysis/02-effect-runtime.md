# 02 · Effect 服务架构与运行时

opencode 整套核心是 Effect 4 beta(预发布版)写的,用了一套**自研的 Service Locator**(`makeRuntime` + `InstanceState` + `Instance` ALS)。这一套是它最先进、也最劝退的一面。本章把它解剖清楚,然后说明 fork 时是保留、简化还是替换。

## 1. 三个层次的 runtime / state

| 抽象                          | 文件                           | 作用域                                                         |
| ----------------------------- | ------------------------------ | -------------------------------------------------------------- |
| `makeRuntime(svc, layer)`     | `src/effect/run-service.ts`    | **进程内单例**,所有目录共享                                    |
| `InstanceState.make<T>(init)` | `src/effect/instance-state.ts` | **per-directory**,ScopedCache 缓存,自动清理                    |
| `Instance`                    | `src/project/instance.ts`      | **AsyncLocalStorage**,把"当前目录上下文"绑到 Promise/Effect 链 |

> 三者关系:**Service 用 makeRuntime 去 run**,**Service 内部用 InstanceState 持有 per-directory 状态**,**Instance ALS 决定"现在是哪个目录"**。

## 2. `makeRuntime`(`run-service.ts:38-52`)

```ts
export function makeRuntime<I, S, E>(service: Context.Service<I, S>, layer: Layer.Layer<I, E>) {
  let rt: ManagedRuntime.ManagedRuntime<I, E> | undefined
  const getRuntime = () => (rt ??= ManagedRuntime.make(Layer.provideMerge(layer, Observability.layer), { memoMap }))
  return {
    runSync,
    runPromise,
    runPromiseExit,
    runFork,
    runCallback,
  }
}
```

要点:

- **lazy 初始化**:第一次调用 `runX()` 才装配 ManagedRuntime,后续复用。
- **共享 `memoMap`**(`src/effect/memo-map.ts`):一个进程内全局的 Layer 去重表,**确保`Config.Service`、`Auth.Service` 等共享依赖只构造一次**。
- 自动 `provideMerge(Observability.layer)`:每个 Service 都自动接入 OpenTelemetry tracer。
- `attach(...)`(`run-service.ts:26-36`):每次 run 都自动把当前 ALS 的 `Instance.current` + `WorkspaceContext.workspaceID` 注入成 `InstanceRef` / `WorkspaceRef`,这样 Effect 内部 `yield* InstanceRef` 就能拿到。

> 🚀 **观察**: `memoMap` 是性能关键。如果 fork 想让"两个目录跑两个 runtime",直接 `makeRuntime` 复用 memoMap 会让全局 service 也共享(其实期望)。一旦想做"完全隔离的两个 instance"(比如沙箱),就要给每个 instance 一个独立 memoMap。

## 3. `InstanceState`(`instance-state.ts`)

形状:

```ts
interface InstanceState<A, E, R> {
  cache: ScopedCache<string, A, E, R>      // key = directory
}

const make = (init: (ctx: InstanceContext) => Effect<A, E, R | Scope>) =>
  Effect.gen(function*() {
    const cache = yield* ScopedCache.make({
      capacity: Number.POSITIVE_INFINITY,
      lookup: () => init(yield* context),    // 第一次访问才算
    })
    const off = registerDisposer((dir) =>     // 注册全局清理 hook
      Effect.runPromise(ScopedCache.invalidate(cache, dir).pipe(Effect.provide(EffectLogger.layer)))
    )
    yield* Effect.addFinalizer(() => Effect.sync(off))
    return { [TypeId], cache }
  })
```

精髓:

- ScopedCache 是 Effect 自带的"每个 key 一个 scope"缓存,scope close 时自动跑 finalizers。
- key 是 `directory`,从当前 fiber 上的 `InstanceRef` 解出来(`context = (yield* InstanceRef) ?? Instance.current`)。
- **`Effect.addFinalizer` + `registerDisposer`** 双保险:Service 整体释放时清掉自己的 cache;另外一个 directory 被 dispose 时(比如用户关闭这个项目),全局 disposer 把所有 InstanceState 里这个 dir 的项都 invalidate。
- `init` 闭包里跑的 effect 可以有 Scope(依赖):比如 watcher、background fiber、daemon 都在 init 里 fork 出来,`InstanceState.make` 自动把它们绑到 cache scope 上,**目录关闭→fiber 自动 interrupt**。这是 opencode 优雅之处。

API:

- `InstanceState.get(state)` → 拿值(首次调用触发 init)
- `InstanceState.use(state, fn)` / `useEffect(state, fn)` → 等价 map / flatMap
- `InstanceState.has(state)` → 不触发 init 探测是否已有
- `InstanceState.invalidate(state)` → 主动 invalidate 当前 directory(典型场景:配置文件改动 → 重建 ToolRegistry)

## 4. `Instance` ALS(`project/instance.ts:57-190`)

```ts
const context = LocalContext.create<InstanceContext>("instance")
const cache = new Map<string, Promise<InstanceContext>>()

export const Instance = {
  async provide({directory, init?, fn}) {
    // 1. 解析 abs 路径
    // 2. 若 cache 没这个目录的 ctx → boot()(从 disk 读 project + worktree)
    // 3. context.provide(ctx, fn)   ← 把 ctx 装进 ALS 跑 fn()
  },
  get current()   { return context.use() },
  get directory() { return context.use().directory },
  get worktree()  { return context.use().worktree },
  get project()   { return context.use().project },
  containsPath(p) { ... },                       // 路径是否在 instance 边界内
  bind(fn)        { const ctx = context.use(); return ((...a)=>context.provide(ctx,()=>fn(...a))) },
  restore(ctx,fn) { return context.provide(ctx, fn) },
  reload({...})   { 整体 dispose + boot 一遍 },
  dispose()       { disposeInstance(directory); cache.delete(directory); GlobalBus.emit('server.instance.disposed') },
  disposeAll()    { 关闭所有 instance },
}
```

`boot(...)`:

1. 读 `Project.fromDirectory`(扫 `.git` / package manager / opencode.json)→ 拿 `{project, worktree}`
2. 装进 `InstanceContext = {directory, worktree, project}`
3. 调用 `init?.()` 在 ALS 内做 setup(典型:启动 fileWatcher、bus subscribers)

`Instance.bind` 是关键(`instance.ts:107-110`):

- 把 `context.use()` 当下值快照
- 返回的 wrapper 函数被调用时,先 `context.provide(snapshot, ...)` 再调真函数
- **用法**:把回调传给 native addon(parcel-watcher / node-pty)、setTimeout、EventEmitter 等"会跳出 ALS"的边界,让它们仍然能读到 `Instance.directory`

> 🧠 **难点**:ALS 在 Effect fiber 之间的传递不是天然的。`run-service.ts` 的 `attach(...)` 显式把 `Instance.current` 装进 InstanceRef,InstanceState 再从 InstanceRef 读 → 这样 Effect 内部代码就**和 ALS 完全解耦**。维护这条"ALS → InstanceRef → ScopedCache key"的链需要纪律,新人贡献容易在异步边界丢上下文。

## 5. 三个 runtime 的不同(待 agent 报告确认)

`src/effect/` 里看到 3 个 runtime 文件名:

- `bootstrap-runtime.ts` — 启动期(读配置、装 logger、迁移 DB)
- `app-runtime.ts` — 应用主 runtime
- `runtime.ts` — 通用导出

它们大概率是 "init phase / steady-state phase" 的分层(bootstrap 完才能跑业务)。等 agent 详细回报。

## 6. EffectBridge(`session/llm.ts:269` 用)

`bridge.ts` 暴露 `EffectBridge.make()`,提供:

```ts
bridge.promise(effect) // 把 Effect 同步桥接成 Promise
```

关键场景:**给 GitLab Workflow 的 native callback 用**。`approvalHandler` 是 native call,内部要等 `permission.ask`(Effect)的结果。Bridge 做的是"在 ALS 边界外把 Effect 跑掉,把 Promise 给回去",同时还配合 `Instance.bind` 让 Effect 内部能读 ALS。

## 7. observability / logger / cross-spawn-spawner

- `observability.ts` — 把 OpenTelemetry tracer 装成 Layer,所有 `Effect.fn("Domain.method")` 自动产生 span
- `logger.ts` — 把全局 `Log` 配成 Effect Logger
- `cross-spawn-spawner.ts` — 把 cross-spawn 包装成 `ChildProcessSpawner` 服务实现(给 effect/unstable/process 用),原因是 native bun spawn 在某些 Windows/MCP 场景下不可靠

## 8. Service 的标准形状(本仓库的"模式")

```ts
// src/foo/foo.ts
import { Context, Effect, Layer } from "effect"
import { InstanceState } from "@/effect"

export interface Interface {
  readonly doX: (...) => Effect.Effect<...>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Foo") {}

export const layer: Layer.Layer<Service, never, /*依赖*/> = Layer.effect(
  Service,
  Effect.gen(function*() {
    const dep1 = yield* Dep1.Service     // 依赖
    const state = yield* InstanceState.make<State>(
      Effect.fn("Foo.state")(function*(ctx) { ... return state })
    )
    const doX = Effect.fn("Foo.doX")(function*(...) { ... })
    return Service.of({ doX })
  })
)

export const defaultLayer = layer.pipe(
  Layer.provide(Dep1.defaultLayer),
  Layer.provide(Dep2.defaultLayer),
  ...
)

export * as Foo from "./foo"   // ← 模块自再导出(替代 namespace)
```

> 🧠 **难点**:每加一个 Service 都要 `Service` class、`layer`、`defaultLayer` 三件套 + 决定 global 还是 InstanceState。新贡献者门槛大。

## 9. 进程级 InstanceState 数量(从 02-overview §5 列表):

19 个 InstanceState-bound service:Agent / Bus / Command / Config / File / FileWatcher / Format / LSP / MCP / Permission / Plugin / ProviderAuth / Pty / Question / SessionStatus / Skill / Snapshot / ToolRegistry / Vcs。

7 个全局:Account / Auth / AppFileSystem / Installation / Truncate / Worktree(+ 还有可能的少数)。

## 10. 一次"打开新目录"的服务装配序列

```
1. CLI 进程启动 → bootstrap-runtime.runPromise(initOpencode)
2. user 执行 `opencode .` → SessionRoutes 的 handler 拿到 directory 参数
3. Instance.provide({directory}, async () => { ...service 调用... })
   ├─ context.provide(ctx, fn)             ← ALS 装入
   └─ 跑 service 调用,例如 ToolRegistry.tools(...)
        └─ ToolRegistry.layer 已被 makeRuntime 装在进程级 ManagedRuntime
        └─ runPromise 调用 attach(svc.use(fn))
            └─ attach 把 Instance.current 注入 InstanceRef
        └─ Effect 内部 yield* InstanceState.get(state)
            └─ ScopedCache.get(cache, directory)         ← key=当前目录
                ├─ cache miss → init(ctx) 跑一遍 (扫 .opencode/tool/, 装 plugin tools, ...)
                └─ cache hit  → 直接返回缓存
4. 关闭目录 → Instance.dispose() → disposeInstance(directory)
   ├─ 全局 disposer 通知所有 InstanceState invalidate(directory)
   ├─ ScopedCache 触发该 key 的 finalizers (kill watcher / unsubscribe / close pty)
   └─ Bus 广播 server.instance.disposed
```

## 11. 多 instance 共存

Server 进程可以同时 attach 多个 directory(`opencode serve` 起一个,然后远端 N 个客户端各 `opencode attach <url>`,每个客户端可能在不同 cwd)。

每个请求中间件 `InstanceMiddleware`(`server/routes/instance/middleware.ts`)做的是:

- 读请求里的 directory header → `Instance.provide({directory}, () => next())`
- 整个 hono handler 在该 ALS 下运行

**关键性质**:同一个 makeRuntime 出来的 Service,被两个不同 directory 用,会:

- ManagedRuntime 共享(memoMap)
- InstanceState 各持各的 cache 项(per-key)

这就是"server-first"架构能高效跑多目录的原因。

## 🔍 关键文件索引

| 文件                                | 作用                                         |
| ----------------------------------- | -------------------------------------------- |
| `src/effect/run-service.ts`         | makeRuntime + attach                         |
| `src/effect/instance-state.ts`      | InstanceState.make/get/use/invalidate + bind |
| `src/effect/instance-registry.ts`   | 全局 disposer 注册                           |
| `src/effect/instance-ref.ts`        | Effect Context 注入位点                      |
| `src/effect/memo-map.ts`            | 全局 Layer dedupe 表                         |
| `src/effect/observability.ts`       | OpenTelemetry Layer                          |
| `src/effect/logger.ts`              | Logger Layer                                 |
| `src/effect/cross-spawn-spawner.ts` | 子进程 spawner 实现                          |
| `src/effect/bridge.ts`              | Effect→Promise 桥                            |
| `src/project/instance.ts`           | Instance ALS + boot/dispose                  |
| `src/util/local-context.ts`         | LocalContext (AsyncLocalStorage 包装)        |

## 🧠 本节难点

1. **Effect 4 beta 的 API 还在变**(`Effect.fork` / `forkDaemon` 已删,只有 `forkIn(scope)`)。fork 我们必须 pin Effect 版本或者准备好跟着 upgrade。
2. **ALS + Effect Context 的双重身份**:同样的"当前目录"信息,在 Promise 链里靠 ALS,在 Effect 链里靠 InstanceRef,两条线必须严格同步。`attach` 是手动的,新人加新入口容易忘。
3. **ScopedCache 的 capacity = ∞**:理论上每个开过的目录都留住,直到 dispose。多 instance server 长时间跑,内存可能膨胀。
4. **memoMap 全局共享**:你**不能**让两个目录用不同版本的 Config 服务(它们必然共享一份)。沙箱化场景需要重新设计。
5. **学习曲线**:对没用过 Effect 的贡献者基本天书。即使用过 Effect 3.x,这里 4 beta 的 Schema、Service、ManagedRuntime 也都不一样。

## 🚀 可创新点

1. **简化层**:写一个 `Service.create(name, deps, fn)` 高阶函数,把 `Service class + layer + defaultLayer + InstanceState.make` 三件套压缩成一个声明,降低新人贡献门槛。
2. **InstanceState LRU**:把 `capacity = ∞` 改成 LRU,长开 IDE 不至于无限攒目录。
3. **dispose 钩子可观测化**:UI/CLI 暴露"哪些目录还活着、占多少内存、有多少 fiber",方便诊断。
4. **DevTools**:Effect 的 trace + memoMap 状态做成 web UI(类比 React DevTools)。已经有 OpenTelemetry,加个本地 Jaeger UI 直接看 span tree 就够用。
5. **Effect 替换可能性评估**:用 mitata 跑一下 Effect runtime 的 hot path overhead,看看是否值得把超热的 session loop 用纯 Promise + 自定义 lightweight DI 重写。

## ❓ 遗留问题

- `bootstrap-runtime` vs `app-runtime` vs `runtime` 三者具体差异(等并行 agent 报告)
- `instance-registry` 的全局 disposer 注册细节
- `memoMap` 的实现是否真的全局唯一,或者按 Workspace 分组
- `WorkspaceRef` 在本地单用户场景到底有没有作用
