# 12 · Permission / Sandbox / Bash 安全模型

opencode 的"安全"分两层:**Permission(规则匹配 + ask/allow/deny)** 和 **Bash 解析(tree-sitter 找出操作哪些文件)**。但要明白:**它不是真正的 sandbox**——只能拦"模型主动调工具",一旦工具跑起来(尤其 bash),OS 边界已经穿透。

## 1. Ruleset 数据模型(`permission/index.ts:25-66`)

```ts
class Rule {
  permission: string         // "bash" / "edit" / "external_directory" / 自定义
  pattern:    string         // wildcard,如 "/etc/passwd" / "*" / "~/.ssh/*"
  action:     "allow" | "deny" | "ask"
}

type Ruleset = Rule[]

class Request {
  id, sessionID,
  permission,                  // "bash" / "edit" / 自定义
  patterns: string[],          // 这次要询问的多个目标
  metadata: Record<string,any>,
  always: string[],            // 哪些 pattern 用户可"always allow"
  tool?: { messageID, callID } // 关联到具体 tool call(用于 UI 渲染)
}
```

回复:`Reply = "once" | "always" | "reject"` + 可选 `message`(corrected feedback)。

## 2. evaluate 算法(`permission/evaluate.ts`)

```ts
function evaluate(permission, pattern, ...rulesets: Rule[][]): Rule {
  const rules = rulesets.flat()
  const match = rules.findLast(
    (rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern),
  )
  return match ?? { action: "ask", permission, pattern: "*" } // 默认 ask
}
```

要点:

- `findLast` → **后定义优先**(merge 时 user > agent > defaults)
- 双层 wildcard:permission 和 pattern 各自匹
- 不匹配就 fallback "ask"

## 3. 规则的来源与合并

三个来源(在 `agent/agent.ts:108-263` 已展示过):

1. **Defaults**(`agent.ts:87-104`):内置最弱规则(`*: allow`、`doom_loop: ask`、`*.env: ask`、external_directory: ask whitelisted dirs allow ...)
2. **Agent-specific**:每个内置 agent merge defaults(build 加 question/plan_enter,plan 加 plan_exit + edit deny)
3. **User config**(`opencode.json` 的 `permission` 字段):
   ```jsonc
   "permission": {
     "bash": "deny",                          // 全禁
     "edit": {
       "~/.*": "allow",
       "/etc/*": "ask",
       "$HOME/.opencode/*": "deny"
     },
     "github": "ask"
   }
   ```
   `Permission.fromConfig` 把这种结构展开成 `Rule[]`,自动 `expand("~/", "$HOME/", "$env:VAR")`(`permission/index.ts:284-290`)。

`Permission.merge(...rulesets)` 就是简单 concat,**后写优先**(因为 evaluate 是 findLast)。

## 4. ask 流程(`permission/index.ts:180-272`)

```
permission.ask({sessionID, permission, patterns, metadata, always, ruleset})
   ├─ for pattern of patterns:
   │   evaluate(permission, pattern, ruleset, approved)
   │   ├─ deny → 立即 throw DeniedError(ruleset 摘要)
   │   ├─ allow → 跳过
   │   └─ ask  → needsAsk = true
   ├─ if !needsAsk → return                     // 全 allow,直通
   ├─ id = PermissionID.ascending()
   ├─ deferred = Deferred.make()
   ├─ pending.set(id, {info, deferred})
   ├─ Bus.publish(Event.Asked, info)            // ★ UI 弹层
   └─ await Deferred(blocking)

permission.reply({requestID, reply, message?}):
   ├─ entry = pending.get(requestID)
   ├─ pending.delete(requestID)
   ├─ Bus.publish(Event.Replied, ...)
   └─ if "reject":
        Deferred.fail(deferred, message ? CorrectedError(msg) : RejectedError())
        + 级联 reject 同 sessionID 所有 pending(防止用户拒绝后还有其他工具卡着)
      if "once":
        Deferred.succeed(undefined)
      if "always":
        approved.push({permission: entry.info.permission, pattern, action:"allow"})
        + DB persist(走 sync event)
        + 自动同 sessionID 已 pending 的同 permission 一并 succeed
```

**Approved 持久化**:`PermissionTable`,project_id PK 一对一 → JSON Ruleset。启动时 `state.approved = row?.data ?? []`。

**Always 用户体验细节**:用户点"always"针对的不是 LLM 给的 pattern 字面值,而是 `request.always[]`(由调方决定)——例如 bash 工具只把"命令名"加进 always,而不是带参数的整句。

## 5. Bash 命令的细粒度权限(`tool/bash.ts:27-239`)

bash.ts 用 tree-sitter-bash + tree-sitter-powershell **解析命令 AST**:

```
命令字符串 → tree-sitter parse → root node
       ├─ command_name 子节点 → 拿命令名 (rm/cp/mv/...)
       ├─ word/string 子节点 → 拿参数(去掉 -flag)
       └─ 路径展开 (~, $HOME, $env:VAR, env vars)
       ↓
对识别到的"操作文件"型命令(bash.ts:27-51 FILES 集合):
  cd/push-location/set-location/rm/cp/mv/mkdir/touch/chmod/chown/cat/get-content/...
       ↓
permission.ask({
  permission: "external_directory" | "edit",
  patterns: [展开后的绝对路径],
  ...
})
```

`FILES` 集合白名单决定哪些命令需要做"路径权限检查":

```ts
const FILES = new Set([
  "cd",
  "push-location",
  "set-location",
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
])
```

不在白名单的命令(如 `node script.js`):**不检查路径**,默认 allow(整个 bash 执行需要 bash permission allowed)。

> 🧠 **难点**:这是个**白名单制**,意味着:`echo hello > /etc/passwd`(重定向写文件) 完全绕过路径检查!`xargs rm` 也绕过。tree-sitter 解析对管道/重定向/复合语句的支持有限。**这是个安全漏洞**,fork 时应该:要么给 bash 默认 ask,要么扩展解析覆盖 `>` `>>` `|` `&&` 等。

## 6. 自定义 permission 名

permission 名是**任意字符串**,无中央注册:

- 内置:`bash` / `edit` / `read` / `external_directory` / `task` / `todowrite` / `question` / `plan_enter` / `plan_exit` / `doom_loop` / `workflow_tool_approval` / `skill`
- 自定义 plugin 工具自带任意:`github` / `slack` / `<your-tool>`(只要 ask 时填这个 key,evaluate 的 wildcard 就能匹)

> 🚀 **观察**:permission 字符串和 tool id 默认相同(`Permission.evaluate(toolID, inputPattern, ...)`),这让"加新 tool 自动有 permission gate"零成本。fork 应保留并文档化。

## 7. UI 端权限提示(`tui/routes/session/permission.tsx`)

订阅 `Bus.Event.Permission.Asked`,用户在 UI 里看到 modal:

- 标题 = permission name
- 描述 = patterns 列表
- 三个按钮:**Always / Once / Reject**(reject 还可输入 feedback)

如果 permission 是 edit/write,UI 自动 render unified diff(从 `metadata.diff`)。

## 8. 安全模型评估

✅ 已有的:

- 默认 `*: allow` 但 `*.env: ask`、`doom_loop: ask`、外部目录 ask
- 用户可全局 deny(覆盖 LLM 默认)
- 命令级路径解析(白名单内)
- DeniedError / RejectedError / CorrectedError 三种错误清晰
- 会话内 always 持久化到项目级,跨 session 不丢

⚠️ 局限/隐患:

- **不是 sandbox**:许可只是"问问用户",一旦执行就走 OS 权限
- bash 重定向 / 管道 / `&&` 序列**绕过文件检查**
- pattern 不支持 regex(只 wildcard `*`)
- pattern 展开有限(无 glob `*.log`)
- 无 process isolation / cgroup / docker / chroot
- 无网络隔离(webfetch / 用户 bash curl 都能联外网)
- 无 ulimit:bash 工具默认 2 分钟超时,但 RAM/CPU 没限
- **MCP server 子进程的权限完全不在 opencode 的控制下**

## 9. 与现成 sandbox 方案对比

| 方案                   | opencode       | Cursor | Devin     | Claude Code |
| ---------------------- | -------------- | ------ | --------- | ----------- |
| ask/allow/deny ruleset | ✅             | ✅     | —         | ✅          |
| bash 命令路径解析      | ✅ tree-sitter | ✅     | —         | ✅          |
| process isolation      | ❌             | ❌     | ✅ docker | ❌          |
| network isolation      | ❌             | ❌     | ✅        | ❌          |
| ulimit / cgroup        | ❌             | ❌     | ✅        | ❌          |

## 🔍 关键文件索引

| 文件                                          | 作用                                                |
| --------------------------------------------- | --------------------------------------------------- |
| `permission/index.ts`                         | Service + ask/reply + Bus events + persist          |
| `permission/evaluate.ts`                      | wildcard match + findLast + 默认 ask                |
| `permission/schema.ts`                        | PermissionID schema                                 |
| `permission/arity.ts`                         | per-tool 默认权限 arity 元数据                      |
| `tool/bash.ts:27-239`                         | tree-sitter 解析 + 路径展开 + permission.ask        |
| `agent/agent.ts:87-263`                       | defaults / build / plan / general / explore ruleset |
| `tui/routes/session/permission.tsx`           | UI 弹层                                             |
| `session/session.sql.ts` 中 `PermissionTable` | DB 持久                                             |

## 🧠 本节难点

1. **白名单解析的覆盖率**:重定向/管道/复合 → 漏检。
2. **always 误用**:用户被反复 ask 烦了一律按 always,等同于 ALL allow,安全门完全废。
3. **MCP 子进程不可控**:第三方 MCP server 拿到 stdio + spawn 权限,基本就是给 LLM 一个 shell。
4. **网络全开**:webfetch / curl / git fetch 都能联外网,exfiltration 风险。
5. **多 instance 并发同步**:permission DB 是 project_id 主键 1:1,两个 session 同时改同一行有冲突,需要确认 lock。
6. **plugin 注入恶意权限规则**:plugin 可以改 config,等于改 ruleset。

## 🚀 可创新点(安全是 fork 的硬战场)

1. **真正的 sandbox**:把每个 instance 跑在 firecracker / gVisor / docker 内,filesystem mount 限定到 worktree,bash 默认无网络。
2. **bash AST 解析全覆盖**:扩展到 `>` `>>` `|` `&&` `||` `;` `command_substitution` `process_substitution`,识别 `xargs/find -exec/...`。
3. **网络白名单**:webfetch + bash 网络限制为白名单域名(类似 Hosts hosts.deny)。
4. **per-tool ulimit**:bash 工具加 RAM/CPU 限制(systemd-run scope or cgroup v2)。
5. **MCP server 隔离**:每个 MCP 子进程单独 user/namespace,通信只走指定 socket。
6. **机密文件自动检测**:不光 `*.env`,还检测包含 `BEGIN PRIVATE KEY`、`AWS_SECRET_*` 的文件 → 自动 ask。
7. **审计日志**:所有 permission 决策(allow/deny/ask 都记)写入 `audit.log`,便于事后回溯"哪条 LLM 输出导致了这次操作"。
8. **policy as code**:让用户写 OPA / Rego 规则,而不是 JSON wildcard。
9. **运行时偏离检测**:对 bash 工具,跑时实时监控 syscall(strace),发现异常(突然连接外网)就 kill。
10. **per-agent 严格模式**:把 plan agent 现在的"edit deny"模式发扬光大,每个用户自定义 agent 自带 sandbox 配置。

## ❓ 遗留问题

- `permission/arity.ts` 的具体作用(per-tool 默认权限元数据?)
- bash 解析对 `set -x` / `eval` / `source` 的处理
- workflow_tool_approval 这种"远端工具的权限"在 ruleset 里如何被精确表达
- 用户写 `permission` config 时如果两条规则冲突,UI 是否能提示
