/**
 * 加载 .opencode/living/<name>.md 文件并 parse 成 Rule[]。
 *
 * 搜索路径(优先级,后覆盖前):
 *   - $XDG_CONFIG_HOME/opencode/living/*.md   (Global.Path.config)
 *   - <directory>/<...>/.opencode/living/*.md (向上递归扫,直到 worktree)
 *
 * 用 fsys.up + Glob.scanSync 直接读 fs,**不走 config.directories() 的 cache**,
 * 这样 reload() 能拿到运行时新添加的规则。
 */

import path from "path"
import { Effect } from "effect"
import { AppFileSystem } from "@opencode-ai/shared/filesystem"
import { Glob } from "@opencode-ai/shared/util/glob"
import { Log } from "@/util"
import { Global } from "@/global"
import { Instance } from "@/project/instance"
import { parse, type Rule } from "./rule"

const log = Log.create({ service: "living.loader" })

export const loadAll = Effect.fn("LivingLoader.loadAll")(function* (deps: {
  fs: AppFileSystem.Interface
}) {
  const dirs = new Set<string>()
  dirs.add(Global.Path.config)
  const upDirs = yield* deps.fs
    .up({ targets: [".opencode"], start: Instance.directory, stop: Instance.worktree })
    .pipe(Effect.catch(() => Effect.succeed([] as string[])))
  for (const d of upDirs) dirs.add(d)

  const files: string[] = []
  for (const dir of dirs) {
    const matches = Glob.scanSync("living/*.md", { cwd: dir, absolute: true, dot: true, symlink: true })
    files.push(...matches)
  }

  const seen = new Map<string, Rule>()
  for (const file of files) {
    const raw = yield* deps.fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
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
