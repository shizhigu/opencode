/**
 * 加载 .opencode/living/<name>.md 文件并 parse 成 Rule[]。
 *
 * 搜索路径(优先级,后覆盖前):
 *   1. ~/.config/opencode/living/*.md (XDG 全局)
 *   2. <repo>/.opencode/living/*.md   (项目级,可向上递归找)
 *
 * MVP:不支持远程 url、git submodule。后续可加。
 */

import path from "path"
import { Effect } from "effect"
import { AppFileSystem } from "@opencode-ai/shared/filesystem"
import { Glob } from "@opencode-ai/shared/util/glob"
import { Log } from "@/util"
import { Config } from "@/config"
import { parse, type Rule } from "./rule"

const log = Log.create({ service: "living.loader" })

export const loadAll = Effect.fn("LivingLoader.loadAll")(function* () {
  const config = yield* Config.Service
  const fs = yield* AppFileSystem.Service
  const dirs = yield* config.directories()
  const files: string[] = []
  for (const dir of dirs) {
    const matches = Glob.scanSync("living/*.md", { cwd: dir, absolute: true, dot: true, symlink: true })
    files.push(...matches)
  }

  const seen = new Map<string, Rule>()
  for (const file of files) {
    const raw = yield* fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
    if (raw === undefined) continue
    try {
      const rule = parse(file, raw)
      if (seen.has(rule.name)) {
        log.warn("duplicate living rule, later overrides earlier", {
          name: rule.name,
          earlier: seen.get(rule.name)!.source,
          later: rule.source,
        })
      }
      seen.set(rule.name, rule)
    } catch (err) {
      log.error("failed to parse living rule", { file, error: err instanceof Error ? err.message : String(err) })
    }
  }

  const result = [...seen.values()]
  log.info("loaded living rules", { count: result.length, files: result.map((r) => path.basename(r.source)) })
  return result
})

export * as LivingLoader from "./loader"
