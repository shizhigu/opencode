# 07 · Provider / Model 抽象 + AI SDK 集成

opencode 集成了 17+ 个 AI provider,所有 provider 走同一套 ai SDK,但每家 provider 的怪癖都在 `provider/transform.ts` + `session/llm.ts` 两个文件里集中处理。这是整个项目里**最容易看出"工程上的痛点积累"的地方**。

## 1. Provider 注册:`BUNDLED_PROVIDERS`

`provider/provider.ts:92-117` 维护一张表:每个 provider ID → 一个 lazy 加载函数,把对应 `@ai-sdk/*` 包的 factory 拉进来。

```ts
const BUNDLED_PROVIDERS = {
  "@ai-sdk/anthropic": () => import("@ai-sdk/anthropic"),
  "@ai-sdk/openai": () => import("@ai-sdk/openai"),
  "@ai-sdk/google": () => import("@ai-sdk/google"),
  "@ai-sdk/google-vertex": () => import("@ai-sdk/google-vertex"),
  "@ai-sdk/google-vertex/anthropic": () => import("@ai-sdk/google-vertex/anthropic"),
  "@ai-sdk/amazon-bedrock": () => import("@ai-sdk/amazon-bedrock"),
  "@ai-sdk/azure": () => import("@ai-sdk/azure"),
  "@ai-sdk/mistral": () => import("@ai-sdk/mistral"),
  "@ai-sdk/groq": () => import("@ai-sdk/groq"),
  "@ai-sdk/cerebras": () => import("@ai-sdk/cerebras"),
  "@ai-sdk/cohere": () => import("@ai-sdk/cohere"),
  "@ai-sdk/deepinfra": () => import("@ai-sdk/deepinfra"),
  "@ai-sdk/togetherai": () => import("@ai-sdk/togetherai"),
  "@ai-sdk/perplexity": () => import("@ai-sdk/perplexity"),
  "@ai-sdk/xai": () => import("@ai-sdk/xai"),
  "@ai-sdk/vercel": () => import("@ai-sdk/vercel"),
  "@ai-sdk/alibaba": () => import("@ai-sdk/alibaba"),
  "@ai-sdk/openai-compatible": () => import("@ai-sdk/openai-compatible"),
  "@ai-sdk/gateway": () => import("@ai-sdk/gateway"),
  "@openrouter/ai-sdk-provider": () => import("@openrouter/ai-sdk-provider"),
  "gitlab-ai-provider": () => import("gitlab-ai-provider"),
  "venice-ai-sdk-provider": () => import("venice-ai-sdk-provider"),
  // GitHub Copilot 用 custom adapter
}
```

不在 BUNDLED 表里的 provider(用户自定义)会通过 `Npm.add(npmName)` **运行时动态安装** + import,典型场景:用户写 `opencode.json` 里 provider.x.npm = "@some/new-provider",首次用就拉下来。

## 2. 模型元数据:`models.dev`

`provider/models.ts:122-150` 的 `Data()` lazy:

```
1. 检查 ~/.opencode/cache/models.json (5 分钟 TTL)
2. fallback 到 build-time snapshot models-snapshot.js
3. 最后才 fetch https://models.dev/api.json (10s timeout)
```

每个 model schema(`provider/provider.ts:864-878`):

```ts
{
  id, providerID,
  api: { id, url, npm },           // npm 决定用哪个 BUNDLED loader
  name, status, // active|alpha|beta|deprecated
  cost: { input, output, cache: {read,write}, experimentalOver200K? },
  limit: { context, output, input? },
  capabilities: {
    temperature, reasoning, attachment, toolcall,
    input:  {text,audio,image,video,pdf},
    output: {text,audio,image,video,pdf},
    interleaved: boolean | { field: "reasoning_content" | "reasoning_details" }
  },
  variants: Record<string, Record<string, any>>   // 推理强度变体
}
```

## 3. 用户自定义层

`opencode.json`:

```jsonc
{
  "provider": {
    "anthropic": {
      "options": { "apiKey": "sk-ant-...", "headers": {"anthropic-beta":"..."} }
    },
    "my-litellm": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://litellm.local/v1", "apiKey": "..." },
      "models": {
        "my-tuned-llama": {
          "name": "Tuned Llama", "cost": {"input":0,"output":0},
          "limit": {"context":131072,"output":4096},
          "modalities": {"input":["text"],"output":["text"]}
        }
      }
    },
    "anthropic-via-aws-bedrock": {
      "options": { ... },
      "whitelist": ["claude-sonnet-4-6"]      // 只用这一个
    }
  },
  "model": "anthropic/claude-sonnet-4-6"        // 选默认模型
}
```

`provider/provider.ts:1104-1199`:三种来源(env vars / config / OAuth)按优先级合并到 `database`,然后应用 whitelist/blacklist。

## 4. opencode zen 特殊保护(`provider.ts:163-168`)

```ts
const ok = hasKey || Boolean(yield * dep.auth(input.id))
if (!ok) {
  // 未认证情况下,所有 cost.input === 0 的免费模型直接从可见列表移除
  for (const [k, v] of Object.entries(input.models)) {
    if (v.cost.input === 0) continue
    delete input.models[k]
  }
}
```

防 "未付费用户白嫖免费模型 quota"。

## 5. 认证体系(`src/auth/`、`src/account/`)

三种 schema(`auth/index.ts`):

```ts
Oauth     { type:"oauth", refresh, access, expires, accountId?, enterpriseUrl? }
Api       { type:"api",   key,   metadata? }
WellKnown { type:"wellknown", key, token }
```

存 `~/.opencode/data/auth.json`,文件权限 `0o600`。

`Provider auth hook`(`provider/auth.ts`):每个 provider 通过 plugin 注册可用的认证方式:

```ts
hooks[providerID] = {
  methods: [
    { type:"oauth", label:"Connect with OAuth", authorize: async (...) => ... },
    { type:"api",   label:"API Key", prompts: [{type:"text", key:"apiKey"}] }
  ]
}
```

`Account.Service`(`account/account.ts`):**只给 opencode zen 用**——管理多 organization、自动刷新 token(5 分钟阈值)、为多 client 共享。

## 6. Provider Transform(`provider/transform.ts`)

这是 1000+ 行的"差异桥"。主要函数:

| 函数                                                       | 干啥                                               |
| ---------------------------------------------------------- | -------------------------------------------------- |
| `message(msgs, model, opts)`                               | provider 特定的消息规范化                          |
| `options(model, sessionID, providerOptions)`               | 基础 SDK options(promptCacheKey 等)                |
| `smallOptions(model)`                                      | small model 用的精简 options                       |
| `variants(model)`                                          | 生成 reasoning_effort 的所有变体配置               |
| `providerOptions(model, options)`                          | 把 options 路由到正确的 SDK key                    |
| `temperature(model)` / `topP` / `topK` / `maxOutputTokens` | 默认值(qwen=0.55, claude=undefined, gemini=1.0...) |

### 6.1 normalizeMessages(各家修复)

`transform.ts:48-214`:

| Provider                  | 修复                                                            |
| ------------------------- | --------------------------------------------------------------- | ------------- |
| **Anthropic / Bedrock**   | 去除空内容、过滤空 text/reasoning part                          |
| **Claude**                | scrub tool call IDs(只保留 `[a-zA-Z0-9_-]`)                     |
| **Anthropic**             | 重新排:tool-use 必须紧跟 tool-result                            |
| **Mistral**               | scrub IDs(9 字符必字母数字)、修复 tool→user 序列                |
| **Interleaved reasoning** | reasoning parts 从 `content[]` 移到 `providerOptions.{anthropic | openai}` 字段 |

### 6.2 Cache control(`transform.ts:216-265`)

```ts
const providerOptions = {
  anthropic: { cacheControl: { type: "ephemeral" } },
  bedrock: { cachePoint: { type: "default" } },
  openaiCompatible: { cache_control: { type: "ephemeral" } },
  alibaba: { cacheControl: { type: "ephemeral" } },
}
// 给最后 2 个 user msg 和前 2 个 system msg 打 cache 标记
```

### 6.3 reasoning effort(`transform.ts:389-790`)

每家不同字段:

| 模型族                           | 字段                                                           | levels                                       |
| -------------------------------- | -------------------------------------------------------------- | -------------------------------------------- |
| **GPT-5 (OpenAI/Copilot/Azure)** | `reasoningEffort`                                              | none / minimal / low / medium / high / xhigh |
| **Claude Opus/Sonnet**           | `thinking: {type:"adaptive", display:"summarized"}` + `effort` | low / medium / high / xhigh / max            |
| **Gemini 3**                     | `thinkingConfig.thinkingLevel`                                 | low / high                                   |
| **Gemini 2.5**                   | `thinkingConfig.thinkingBudget`                                | high / max                                   |
| **Bedrock Nova**                 | `reasoningConfig.maxReasoningEffort`                           | low / medium / high                          |

> 🧠 **难点**:这个表会随每家 provider 升级再变化,维护成本高。fork 时应该把它**抽象成 capability 描述符**(让 models.dev 包含 `reasoning.field` 和 `reasoning.levels`),而不是硬编码 if-else。

### 6.4 多模态 fallback(`transform.ts:267-303`)

`unsupportedParts(msgs, model)`:遍历每个 user msg,每个 file/image part 看 `model.capabilities.input[modality]`。**不支持就替换成文本错误**:

```
ERROR: Cannot read "X" (this model does not support pdf input).
```

这样 LLM 看到错误自己道歉/换方法,不会因为 SDK 报错崩。

## 7. 特殊 hack(`session/llm.ts`)

### 7.1 OpenAI OAuth(`llm.ts:97-145`)

- 检测 `item.id === "openai" && info?.type === "oauth"`
- 把 system prompts 整段塞 `options.instructions`(不作 system msg)
- `messages` 只发 user/assistant,不发 system
- 同时强制 `store: false`(OpenAI OAuth 端点要求)

### 7.2 GitLab Workflow(`llm.ts:233-315`)

仅当 `language instanceof GitLabWorkflowLanguageModel`:

- 注入 `toolExecutor` 回调,让 GitLab 远端 workflow 调本地 tool
- `sessionPreapprovedTools` = 当前 ruleset 不需 ask 的工具集
- `approvalHandler` = 异步通过 `permission.ask("workflow_tool_approval", ...)` 询问用户,Effect→Promise 桥接走 `EffectBridge`

### 7.3 LiteLLM proxy / GitHub Copilot(`llm.ts:204-228`)

检测 `litellmProxy === true || providerID 含 "litellm" || api.id 含 "litellm" || providerID 含 "github-copilot"`:

- 当 message 历史有 tool_call 但当前 tools 为空(典型:压缩中)→ 注入 `_noop` dummy tool 满足 API validation
- description: "Do not call this tool. It exists only for API compatibility..."

### 7.4 Bedrock 5xx

依赖 ai SDK 的 `maxRetries` + retry-after 头。opencode 自己的 `session/retry.ts` 在外层兜底。

## 8. wrapLanguageModel + middleware(`llm.ts:387-401`)

```ts
model: wrapLanguageModel({
  model: language, // 真正的 LanguageModelV3
  middleware: [
    {
      specificationVersion: "v3",
      async transformParams(args) {
        if (args.type === "stream") {
          // 在每次调 SDK 之前应用 normalizeMessages
          args.params.prompt = ProviderTransform.message(args.params.prompt, model, options)
        }
        return args.params
      },
    },
  ],
})
```

用 ai SDK 自带的 middleware 机制,而不是 hack `streamText` 调用前的参数。这样 wrap 后的 model 可以传给任何 ai SDK API。

## 9. cost / usage 跟踪

模型元数据自带 cost(`models.dev`):

```
cost: {
  input: 0.003, output: 0.009,                 // $/1k token
  cache: { read: 0.0003, write: 0.0009 },
  experimentalOver200K?: { input, output, cache } // > 200K 上下文不同价
}
```

ai SDK 的 stream 完成后给 usage:

```
usage: {
  prompt: { total, cacheRead },
  completion: { total, reasoning }
}
```

opencode 在 SessionProcessor `finish-step` 事件累积:

```
cost = prompt.total*cost.input
     + prompt.cacheRead*cost.cache.read
     + completion.total*cost.output
```

存到 `Message.cost` 和 `Message.tokens`。

> 🚀 **创新点**:可以做"会话总成本预测"——在用户发消息前根据当前上下文预估这一轮花费,大手笔时弹确认。

## 10. 完整数据流:用户配 anthropic key → llm.stream

```
[启动期]
1. config.provider.anthropic.options.apiKey = "sk-ant-..."
2. Provider.Service init:
   ├─ models.dev → {anthropic: {models: {claude-sonnet-4-6: {...}}}}
   ├─ mergeProvider("anthropic", config_overrides)
   ├─ custom("anthropic"): 加载 custom loader (autoload, headers, ...)
   └─ providers["anthropic"] 完整状态
3. config.model = "anthropic/claude-sonnet-4-6"

[运行期 — runLoop 内一次 LLM 调用]
session.llm.stream({user, model: <Model>, agent, system, messages, tools, abort})
  └─ LLM.run(input):
     1. 并发: getLanguage / getProvider / config.get / auth.get
     2. 检测 isOpenaiOauth = false
     3. system = [agent.prompt || provider base prompt, ...input.system, user.system]
     4. variant = model.variants[user.model.variant]      // 比如 "high"
     5. options = pipe(
          ProviderTransform.options(model, sessionID, item.options),
          mergeDeep(model.options),
          mergeDeep(agent.options),
          mergeDeep(variant)                              // {thinking:{type:"adaptive"}}
        )
     6. messages = [{role:"system", content:system}, ...input.messages]
     7. plugin.trigger("chat.params", ..., {temperature, topP, topK, maxOutputTokens, options})
     8. plugin.trigger("chat.headers", ..., {headers:{}})
     9. tools = resolveTools(input)  + 可能注入 _noop
     10. streamText({
            model: wrapLanguageModel({language, middleware:[transformParams]}),
            messages, tools, temperature, topP, topK, maxOutputTokens,
            providerOptions: ProviderTransform.providerOptions(model, options),
                            // → {anthropic: {...options, thinking:{type:"adaptive"}}}
            headers: {...headers, "x-session-affinity": sessionID, "x-parent-session-id": ...},
            maxRetries: 0, abortSignal: abort,
          })
     11. 返回 fullStream → SessionProcessor.handleEvent 消费
```

## 🔍 关键文件索引

| 文件                               | 作用                                   |
| ---------------------------------- | -------------------------------------- |
| `provider/provider.ts` (1700+ 行)  | Provider 注册 + getLanguage + 配置合并 |
| `provider/transform.ts` (1000+ 行) | 各家 provider 适配的核心地             |
| `provider/models.ts`               | models.dev 拉取 + 缓存                 |
| `provider/auth.ts`                 | provider auth hook + OAuth flow        |
| `auth/index.ts`                    | 凭证持久化(Oauth/Api/WellKnown)        |
| `account/account.ts`               | opencode zen multi-org                 |
| `session/llm.ts` (465 行)          | streamText 集成 + special hacks        |
| `config/provider.ts`               | opencode.json 的 provider schema       |

## 🧠 本节难点

1. **17+ provider 的"长尾差异"全都堆在 transform.ts**:msg scrub、cache control、reasoning effort、auth token format、tool result encoding 各家都不同,无法干净抽象。
2. **`@ai-sdk/openai-compatible` 是个潘多拉盒子**:一堆"自称兼容 OpenAI"的端点,实际怪癖各异,LiteLLM 的 noop tool 就是这么逼出来的。
3. **OAuth 的 token 自动刷新边界**:5 分钟阈值是合理的,但如果同时多个 service 在 stream,第一个触发 refresh 时另几个会 401。
4. **多模态判定靠 mime → modality 简单映射**:边界情况(图片是 video frame、PDF 是 OCR'd image)没处理。
5. **prompt cache 与 system 数组的两段约束**:为了 cache 命中,只能允许 2 段 system,plugin 的 system transform 必须保持这个结构。
6. **GitLab Workflow 的"远端 agent"和本地 multi-agent harness 是两套并行系统**——逻辑割裂。

## 🚀 可创新点

1. **把 reasoning effort 抽成 capability 描述符**(`models.dev` 端配合改),消灭 transform.ts 里几百行 if-else。
2. **prompt cache 自动化**:让框架根据 system + 历史段长度自动决定哪几段打 cache_control,而不是固定"前 2 + 后 2"。
3. **本地模型一等公民**:加 `@ai-sdk/ollama` / mlx / llamacpp 的 BUNDLED loader,让用户不用配置就跑本地。
4. **provider plugin 系统**:把 transform.ts 里的特殊 hack 全拆成 provider plugin,新 provider 加一个 npm 包就能注册自己的 quirks。
5. **响应缓存**:工具结果 + 模型输出做 content-addressed 缓存(同 prompt+同 tools+同 messages → 直接返回),省钱。
6. **多模型并行投票/diff**:同一个 prompt 同时打 N 个模型,把结果给用户看,选最好的。教学价值极高。
7. **细粒度成本控制**:per-agent / per-session 预算,超就自动降模型或要求确认。
8. **本地 token counter**:用 tiktoken/anthropic-tokenizer 在本地预算,不依赖 ai SDK 后报。
9. **Custom adapter for new providers**(已有 GitHub Copilot)抽象化:让用户用 markdown DSL 描述端点结构。

## ❓ 遗留问题

- `ProviderAuth.Service`(InstanceState 服务)和全局 `Auth.Service` 的边界
- GitHub Copilot custom adapter 的入口在哪
- `mcp-exa.ts` 的具体 MCP-as-tool 实现细节(11 章会详)
- ai SDK 6.0.168 的 `wrapLanguageModel` middleware spec 是否完整支持所有 provider
