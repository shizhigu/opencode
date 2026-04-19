# 10 · Storage / Snapshot / Sync

数据持久化和"项目快照"是 opencode 区别于其他 agent 的硬实力之一。本章拆 SQLite 全 schema、git-bare snapshot、share、sync(event-sourcing 雏形)。

## 1. SQLite + Drizzle 全 schema

| 表                 | 主键                        | 关键字段                                                                                                                                                                 | 关系                    | 说明                                       |
| ------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- | ------------------------------------------ |
| **project**        | id (ProjectID)              | worktree, vcs, name, icon_url, icon_color, time_initialized, sandboxes(JSON), commands(JSON)                                                                             | —                       | VCS 项目根                                 |
| **session**        | id (SessionID)              | project*id (FK→project, cascade), workspace_id, parent_id (FK→session), slug, directory, title, version, share_url, summary*\*, **revert** (JSON), **permission** (JSON) | project, parent_session | 一次会话(可 fork、可压缩、可分享)          |
| **message**        | id (MessageID)              | session_id (FK), data (JSON: MessageV2.Info)                                                                                                                             | session cascade         | 一条消息(壳)                               |
| **part**           | id (PartID)                 | message_id (FK), session_id, data (JSON: MessageV2.Part)                                                                                                                 | message cascade         | 消息原子单元(text/tool/reasoning/file/...) |
| **todo**           | (session_id, position) 复合 | content, status, priority                                                                                                                                                | session cascade         | TodoWrite 列表                             |
| **session_entry**  | id                          | session_id, type ("user"\|"assistant"\|"synthetic"\|"compaction"), data (JSON)                                                                                           | session                 | **v2 event-sourcing 表**(待用)             |
| **session_share**  | session_id (PK)             | id, secret, url                                                                                                                                                          | 1:1                     | 分享元数据                                 |
| **permission**     | project_id (PK)             | data (JSON: Permission.Ruleset)                                                                                                                                          | 1:1                     | 项目级累积的 always-allow/deny             |
| **event_sequence** | aggregate_id (PK)           | seq                                                                                                                                                                      | —                       | sync 用聚合根序列号                        |
| **event**          | id                          | aggregate_id (FK), seq, type, data (JSON)                                                                                                                                | aggregate cascade       | sync 事件日志(可 replay)                   |

所有表统一时间字段:`time_created`(默认 `Date.now()`)、`time_updated`(onUpdate 触发)。session 还有 `time_compacting`、`time_archived`。

Drizzle 配置(`storage/db.ts:89-94`):

```sql
PRAGMA journal_mode  = WAL;          -- 多 reader + 1 writer
PRAGMA synchronous   = NORMAL;       -- 性能/安全平衡
PRAGMA busy_timeout  = 5000;         -- 等锁 5s
PRAGMA cache_size    = -64000;       -- 64MB 内存缓存
PRAGMA foreign_keys  = ON;           -- 完整 FK
```

## 2. JsonMigration(老版本迁移)

`storage/json-migration.ts:73-406`:从 `Global.Path.data/storage/{project,session,message,part,todo,permission,session_share}/*.json` 整体搬到 SQLite。

**做的事**:

- 全局 `glob` 一次性扫所有 JSON,构建 `projectIds/sessionIds/messageSessions` 索引
- 4 并发读 + 1000 条/事务批量插
- 顺序:project → session → message → part → todo → permission → session_share
- 跳过孤立行(无父级)
- 写入前临时 `synchronous = OFF` + 大 cache + 内存 temp store,完了恢复

**触发时机**:`src/index.ts:118-153` 检测 `Global.Path.data/opencode.db` 不存在就跑。

**进度展示**:CLI 进度条(orange unicode block)给 TTY,JSON line 给 non-TTY(给脚本/CI 监听)。

> 🚀 **观察**:这是个**一次性**迁移,fork 时如果完全重做存储模型,可以保留这套迁移基础设施给"v3 → v4"用,套路已经有了。

## 3. Snapshot:git-bare per-instance

`snapshot/index.ts`(778 行)。每个 instance 一个 bare git repo:

```
$Global.Path.data/snapshot/{project.id}/{Hash.fast(worktree)}/.git/
                                                              ├── HEAD
                                                              ├── refs/
                                                              ├── objects/  (tree/blob)
                                                              ├── info/exclude
                                                              └── config (autocrlf=false, longpaths=true)
```

注意:**bare repo,没有 working tree**。git 通过 `--git-dir <path>/.git --work-tree <real worktree>` 把这个 repo 嵌进真实代码目录,但**所有写操作只动这个 bare repo**,不污染用户的 .git。

### 3.1 API

```ts
interface Snapshot.Interface {
  init():    Effect<void>
  cleanup(): Effect<void>
  track():   Effect<string|undefined>          // 当前文件状态 → tree hash
  patch(hash):  Effect<{hash, files[]}>
  restore(snapshot):  Effect<void>             // 整个状态回到 snapshot
  revert(patches):    Effect<void>             // 回滚指定 patch 列表
  diff(hash): Effect<string>                   // unified patch 文本
  diffFull(from, to): Effect<FileDiff[]>       // 含 file/patch/+/-/status
}
```

### 3.2 track() 的内部巧思

`snapshot/index.ts:293-316` 大致:

1. `git diff-files --name-only -z` + `git ls-files --others --exclude-standard -z`(并发) 拿到所有变化的 + 未追踪文件
2. `git check-ignore --no-index --stdin -z` 应用源 repo 的 `.gitignore`(因为我们的 bare repo 不会自动用源 ignore)
3. **新被 ignored 的文件主动 `rm --cached`** 清出索引(防止之前不 ignore 时塞进的旧 blob 残留)
4. 大于 2MB 的文件加进 `info/exclude`
5. `git add --all --pathspec-from-file=- --pathspec-file-nul`
6. `git write-tree` → 拿 tree hash → 返回作为 snapshot id

每个 gitdir 一个 `Semaphore.makeUnsafe(1)` 锁(`index.ts:70-79`),防多个 tool 并发改 staging。

### 3.3 revert(`session/revert.ts`)

```
revert({sessionID, messageID, partID?}):
  1. 倒着扫消息,定位回滚目标
  2. 若 session.revert 已存在 → snap.restore(session.revert.snapshot)  恢复基线
     否则 snap.track() 保存当前状态作为基线
  3. 对所有"回滚目标之后的"patches 逐文件 git checkout {hash} -- {files}
  4. snap.diff() 算新 patch text
  5. computeDiff() 算 +/- 行数
  6. 持久化 session.revert = {messageID, partID?, snapshot, diff, additions, deletions}
  7. 发布 Session.Event.Diff
```

`unrevert`:`snap.restore(session.revert.snapshot)` + 清空 revert 字段。

### 3.4 cleanup / prune

```ts
const prune = "7.days"
git gc --prune=7.days       // 7 天未引用对象删
                             // reflog 压缩
```

## 4. Share(`share/share-next.ts` 373 行)

向 opencode.ai 同步 session 内容。流程:

```
create(sessionID):
  └─ POST https://opencode.ai/api/{shares|share}
        ← { id, url, secret }
  └─ 写 SessionShareTable
  └─ 启动 1s debounce 队列

sync(sessionID, items[]):
  items.forEach(item => queue.push(key:sessionItemKey(item)))
  flush() (1s debounce):
    └─ POST /api/{shares}/{shareID}/sync
       body: queue 内所有 items
    └─ 失败 → 指数退避重试

session.unshare:
  └─ DELETE /api/shares/{shareID}
```

数据形态:

- `SDK.Session` / `SDK.Message` / `SDK.Part` / `SDK.SnapshotFileDiff[]` / `SDK.Model[]`
- 全部经 zod schema 校验

> 🧠 **难点**:share 是**单向上传**,接收方在 opencode.ai 渲染,无法本地 verify 与服务器是否一致。如果用户回滚后再 share,能否清掉旧版?目前看起来没有,潜在隐私问题。

> 🚀 **创新观察**:开源版 share 后端(类似 https://transfer.sh 或自托管)非常受用户欢迎,可以让团队/个人完全本地化的"会话分享"。

## 5. Sync(`sync/index.ts` 278 行)

这是 **opencode 的 event-sourcing 基础设施**,目前主要给 sync 服务用,但它就是 v2 session 演进的载体。

### 5.1 Event 定义

```ts
type Event = {
  id: string // EventID.ascending() (ULID 时间序)
  seq: number // aggregate 内自增
  aggregateID: string // sessionID / projectID / etc.
  data: Record<string, unknown> // 业务数据
}
```

### 5.2 API

```ts
SyncEvent.define({type, version, aggregate, schema})    // 注册事件类型
SyncEvent.project(type, projector: (tx, data) => void)  // 注册投影
SyncEvent.run(event)                                    // 触发:跑 projector + Bus.publish + 写 EventTable
SyncEvent.replay(event)                                 // 单 event 重放(校验 seq)
SyncEvent.replayAll(events)                             // 批 events 按 seq 顺序重放
SyncEvent.init()                                        // 启动:装载所有 projector + freeze registry
```

### 5.3 publish 全链路

```
SyncEvent.run({type, data, aggregateID}):
   1. 在 DB transaction 内:
        a. registered projector(tx, data)   ← 写 SQL 表
        b. INSERT INTO event(...)
        c. UPDATE event_sequence SET seq = seq+1
   2. convertEvent hook (向后兼容版本)
   3. ProjectBus.publish(...)             ← Effect Bus
   4. GlobalBus.emit("event", ...)        ← Node EventEmitter,SSE/WS 客户端
```

> 🚀 **创新方向**:这套基建已经够,**v2 session loop**(session-entry-stepper)对接 SyncEvent 之后,就能 native time-travel/collaborative editing。详 13 章。

## 6. Bus(`bus/index.ts`)

```ts
state = {
  wildcard: PubSub<Payload>,
  typed:    Map<type, PubSub<Payload>>
}

publish(def, properties):
  payload = { type, properties }
  typed[def.type]?.publish(payload)
  wildcard.publish(payload)
  GlobalBus.emit("event", ...)
```

订阅:

- `Bus.subscribe(def)` → `Stream<Payload>`(typed)
- `Bus.subscribeCallback(def, fn)`
- `Bus.subscribeAll()` / `subscribeAllCallback()`

`GlobalBus`(`bus/global.ts`)是 Node `EventEmitter`,跨 instance/进程边界(server worker → TUI 主线程就走它)。

## 7. Storage 适配点(`#db`)

```jsonc
"#db": {
  "bun":  "./src/storage/db.bun.ts",
  "node": "./src/storage/db.node.ts",
  "default": "./src/storage/db.bun.ts"
}
```

- bun:用 `bun:sqlite`(原生 binding,极快)
- node:用 `better-sqlite3`(npm 包)

`Database.use((db) => ...)`(`storage/db.ts:129-141`)用 LocalContext 绑定当前 transaction,嵌套调用自动复用同一 tx(`TxReentrantLock`)。

## 🔍 关键文件索引

| 文件                                                                     | 作用                             |
| ------------------------------------------------------------------------ | -------------------------------- |
| `storage/db.bun.ts` / `db.node.ts` / `index.ts`                          | DB 客户端 + tx                   |
| `storage/json-migration.ts`                                              | 旧 JSON → SQLite                 |
| `session/session.sql.ts`                                                 | session/message/part/todo schema |
| `session/revert.ts`                                                      | 回滚 + 撤销回滚                  |
| `project/project.sql.ts`                                                 | project schema                   |
| `share/share.sql.ts`、`share-next.ts`、`share/session.ts`                | 分享                             |
| `permission/index.ts` 中 `PermissionTable`                               | 项目级权限                       |
| `sync/index.ts`、`sync/event.sql.ts`、`sync/schema.ts`、`sync/README.md` | 事件 sourcing 基建               |
| `snapshot/index.ts`                                                      | git-bare snapshot                |
| `bus/index.ts` + `bus/global.ts` + `bus/bus-event.ts`                    | 内部事件总线                     |

## 🧠 本节难点

1. **WAL + 多 reader**:理论 OK,实操在 NFS/Dropbox 同步盘上 WAL 文件混乱。
2. **bare snapshot 与源 .gitignore 同步**:用户改了 .gitignore 就要 sync exclude,落后会塞进不该塞的东西。代码里专门处理了"check-ignore + drop"。
3. **大文件 2MB 阈值**:对二进制项目(图片/媒体) 太低,binary diff 也无意义。
4. **revert 的 patch 顺序**:多人协作场景下,patch 顺序可能和文件系统真实顺序不一致。
5. **share 单向上传 + 无 ack**:本地知道"已发出"但不知道"已落库",debug 困难。
6. **Sync replay 的乱序**:多客户端同时写不同 aggregate 时,event seq 是 per-aggregate,跨 aggregate 的全局顺序丢失。

## 🚀 可创新点

1. **本地 self-hosted share**:fork 自带一个简易 share server(Hono + SQLite),让团队内私有分享。
2. **snapshot 也走 sync 事件**:把每个 `snap.track()` 包成事件写 EventTable,所有客户端可重建 snapshot 索引。
3. **revert 多步 undo/redo 栈**:目前 revert 是单点的,fork 可以堆栈化(Cmd+Z 回到上一个 revert 之前的状态)。
4. **partial replay**:从 EventTable replay 出"只看 user prompt"或"只看 tool error"的过滤视图。
5. **跨 session embedding 索引层**:把 message + part 的 text 做 SQLite-VEC 索引,实现项目级语义搜索(配合 06 章 memory)。
6. **collab CRDT**:把 SyncEvent 套上 Y.js / Automerge,真正的多人同时改一个 session。
7. **sync 接到外部存储**:S3 / R2 / Supabase 当 EventTable 后端,支持设备间漫游。
8. **snapshot 大文件用 git-lfs 风格 pointer**:大于阈值的不存 blob,只记 hash + 路径 + 大小。
9. **storage 完全可插拔**:抽象 `StorageBackend` interface,允许 SQLite/Postgres/Tigris 等替换。

## ❓ 遗留问题

- `share-next.ts` 与 `share/session.ts` 同时存在的原因(似乎在做协议升级)
- Sync 事件目前真的只给 share 用?还是已经被 SessionEntryTable 用?
- `event_sequence.seq` 在 sync 事件被丢弃时如何回收/清零
- bare snapshot 跨平台路径分隔(Windows backslash vs unix slash)的处理细节
