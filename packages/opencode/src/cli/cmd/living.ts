/**
 * `opencode living ...` — manual control over the legacy rule-driven path.
 *
 *   opencode living rules                — list discovered .opencode/living/*.md
 *   opencode living trigger <file>       — manually fire a TaskSpawned for a file
 *   opencode living run <rule> <file>    — bypass rule matching, run named rule on file directly
 *   opencode living suggest list/...     — inspect/accept/reject pending suggestions
 *
 * The intended user-facing entry-point is now the `speculate` and `living_accept`
 * tools inside the chat agent (TUI). These CLI commands remain for demos,
 * scripting, and debugging the file-watcher → rule → speculation pipeline
 * without going through the LLM.
 */

import { Effect } from "effect"
import path from "path"
import type { Argv } from "yargs"
import { cmd } from "./cmd"
import { AppRuntime } from "@/effect/app-runtime"
import { UI } from "../ui"
import { Instance } from "@/project/instance"
import { LivingWatcher } from "@/living/watcher"
import { LivingSpec } from "@/living/spec"
import { LivingSuggestions } from "@/living/suggestions"
import { FileWatcher } from "@/file/watcher"
import { TaskID, RuleName, BranchID, SuggestionID } from "@/living/schema"
import { LivingEvent } from "@/living/event"
import { Bus } from "@/bus"
import { EOL } from "os"

const RulesCommand = cmd({
  command: "rules",
  describe: "list living rules discovered in .opencode/living/*.md",
  handler: async () => {
    await Instance.provide({
      directory: process.env.OC_TARGET_DIR || process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const watcher = yield* LivingWatcher.Service
            const rules = yield* watcher.rules()
            if (rules.length === 0) {
              process.stdout.write("no living rules found." + EOL)
              process.stdout.write("create one at .opencode/living/<name>.md (see src/living/README.md)" + EOL)
              return
            }
            for (const r of rules) {
              process.stdout.write(`${r.name as string}` + EOL)
              process.stdout.write(`  source:      ${r.source}` + EOL)
              process.stdout.write(`  agent:       ${r.agent}` + EOL)
              process.stdout.write(`  fileGlob:    ${r.match.fileGlob}` + EOL)
              if (r.match.contentIncludes !== undefined)
                process.stdout.write(`  needs text:  "${r.match.contentIncludes}"` + EOL)
              process.stdout.write(`  speculation: ${r.speculation}` + EOL)
              process.stdout.write(`  timeout:     ${r.timeoutMs} ms` + EOL)
              process.stdout.write(`  debounce:    ${r.debounceMs} ms` + EOL)
              process.stdout.write(EOL)
            }
          }),
        )
      },
    })
  },
})

const TriggerCommand = cmd({
  command: "trigger <file>",
  describe: "manually emit a file-change for <file>; matching rules will fire",
  builder: (yargs: Argv) =>
    yargs
      .positional("file", { type: "string", demandOption: true, describe: "absolute or relative path to the file" })
      .option("event", {
        type: "string",
        choices: ["add", "change", "unlink"] as const,
        default: "change" as const,
      }),
  handler: async (args) => {
    const file = path.resolve(process.env.OC_TARGET_DIR || process.cwd(), args.file as string)
    await Instance.provide({
      directory: process.env.OC_TARGET_DIR || process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const watcher = yield* LivingWatcher.Service
            yield* attachLogger
            yield* watcher.evaluate({ file, event: args.event as "add" | "change" | "unlink" })
            UI.println("triggered. press Ctrl+C to stop watching for events.")
            yield* Effect.never
          }),
        )
      },
    })
  },
})

const RunCommand = cmd({
  command: "run <rule> <file>",
  describe: "run a named rule on a file (bypasses matching, useful for demos)",
  builder: (yargs: Argv) =>
    yargs
      .positional("rule", { type: "string", demandOption: true })
      .positional("file", { type: "string", demandOption: true })
      .option("speculation", { type: "number", describe: "override rule.speculation" })
      .option("accept", {
        type: "string",
        choices: ["worktree", "branch"] as const,
        describe: "auto-accept the winning suggestion in this same process (worktree=git apply, branch=new git branch)",
      }),
  handler: async (args) => {
    const dir = process.env.OC_TARGET_DIR || process.cwd()
    const file = path.resolve(dir, args.file as string)
    UI.println(`[living] working dir: ${dir}`)
    UI.println(`[living] target file: ${file}`)
    await Instance.provide({
      directory: dir,
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const watcher = yield* LivingWatcher.Service
            const spec = yield* LivingSpec.Service
            const suggestions = yield* LivingSuggestions.Service
            yield* suggestions.init() // arm subscriber so SuggestionReady gets recorded
            const rule = yield* watcher.getRule(args.rule as string)
            if (!rule) {
              UI.error(`rule "${args.rule as string}" not found. run \`opencode living rules\` to list available.`)
              return
            }
            yield* attachLogger
            UI.println(`running rule ${args.rule as string} on ${file} ...`)
            yield* spec.run({
              taskID: TaskID.ascending(),
              ruleName: RuleName.make(rule.name),
              agent: rule.agent,
              targetFile: file,
              speculation: (args.speculation as number | undefined) ?? rule.speculation,
            })
            yield* Effect.sleep("300 millis")

            // optional auto-accept(让 demo 一个 process 跑完整的 propose → accept 闭环)
            if (args.accept) {
              const list = yield* suggestions.list()
              if (list.length === 0) {
                UI.println(`[living] no suggestion produced — nothing to accept`)
                return
              }
              const head = list[0]
              UI.println(
                `[living] auto-accepting ${head.id as string} as ${args.accept} (top suggestion of ${list.length})`,
              )
              const result = yield* suggestions.accept(head.id, {
                commitToBranch: args.accept === "branch",
              })
              if (result.applied) {
                if (result.branch) {
                  UI.println(`✅ committed to branch ${result.branch} (${result.commit?.slice(0, 8)})`)
                } else {
                  UI.println(`✅ applied to worktree`)
                }
              } else {
                UI.error(`❌ accept failed: ${result.error}`)
              }
            }
          }),
        )
      },
    })
  },
})

/**
 * 监听 LivingEvent.* 把进度打到 stderr,demo 友好。
 */
const attachLogger = Effect.gen(function* () {
  const bus = yield* Bus.Service
  yield* bus.subscribeCallback(LivingEvent.Event.TaskSpawned, (e) =>
    UI.println(`[living] task spawned  ${e.properties.ruleName as string} → ${e.properties.targetFile}`),
  )
  yield* bus.subscribeCallback(LivingEvent.Event.BranchStarted, (e) =>
    UI.println(`[living] branch ${e.properties.index + 1} started  ${e.properties.branchID as string}`),
  )
  yield* bus.subscribeCallback(LivingEvent.Event.BranchCompleted, (e) => {
    const verifierLine =
      e.properties.verifiers.length === 0
        ? ""
        : ` verifiers: ${e.properties.verifiers.map((v) => `${v.name}=${v.pass ? "pass" : "fail"}`).join(", ")}`
    UI.println(
      `[living] branch ${e.properties.branchID as string} ${e.properties.status}${verifierLine}` +
        (e.properties.errorMessage ? ` (${e.properties.errorMessage})` : ""),
    )
  })
  yield* bus.subscribeCallback(LivingEvent.Event.SuggestionReady, (e) => {
    UI.println(`[living] ✨ suggestion ready  ${e.properties.suggestionID as string}`)
    UI.println(`-- diff -------------------------------------`)
    process.stdout.write(e.properties.diff + EOL)
    UI.println(`---------------------------------------------`)
  })
  yield* bus.subscribeCallback(LivingEvent.Event.TaskFinished, (e) => {
    UI.println(
      `[living] task finished  status=${e.properties.status}` +
        (e.properties.reason ? ` (${e.properties.reason})` : ""),
    )
  })
})

const SuggestListCommand = cmd({
  command: "list",
  describe: "list pending suggestions",
  handler: async () => {
    await Instance.provide({
      directory: process.env.OC_TARGET_DIR || process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const store = yield* LivingSuggestions.Service
            yield* store.init()
            const all = yield* store.list()
            if (all.length === 0) {
              UI.println("no pending suggestions.")
              return
            }
            for (const s of all) {
              process.stdout.write(`${s.id as string}` + EOL)
              process.stdout.write(`  task:     ${s.taskID as string}` + EOL)
              process.stdout.write(`  branch:   ${s.branchID as string}` + EOL)
              process.stdout.write(`  age:      ${Math.round((Date.now() - s.createdAt) / 1000)}s` + EOL)
              process.stdout.write(`  diff:     ${s.diff.split("\n").length} lines` + EOL)
              process.stdout.write(
                `  verifiers: ${s.verifiers.map((v) => `${v.name}=${v.pass ? "pass" : "fail"}`).join(", ")}` + EOL,
              )
              process.stdout.write(EOL)
            }
          }),
        )
      },
    })
  },
})

const SuggestShowCommand = cmd({
  command: "show <id>",
  describe: "show full diff for suggestion <id>",
  builder: (yargs: Argv) => yargs.positional("id", { type: "string", demandOption: true }),
  handler: async (args) => {
    await Instance.provide({
      directory: process.env.OC_TARGET_DIR || process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const store = yield* LivingSuggestions.Service
            yield* store.init()
            const s = yield* store.get(SuggestionID.make(args.id as string))
            if (!s) {
              UI.error(`suggestion "${args.id as string}" not found`)
              return
            }
            process.stdout.write(s.diff + EOL)
          }),
        )
      },
    })
  },
})

const SuggestAcceptCommand = cmd({
  command: "accept <id>",
  describe: "apply the suggestion's diff (default: to current worktree; --branch: to a new git branch)",
  builder: (yargs: Argv) =>
    yargs
      .positional("id", { type: "string", demandOption: true })
      .option("feedback", { type: "string", describe: "optional note (logged)" })
      .option("branch", {
        type: "boolean",
        default: false,
        describe: "commit to a new git branch (worktree stays clean) instead of applying to worktree",
      })
      .option("branch-prefix", {
        type: "string",
        default: "living/",
        describe: "prefix for the auto-created branch name",
      }),
  handler: async (args) => {
    await Instance.provide({
      directory: process.env.OC_TARGET_DIR || process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const store = yield* LivingSuggestions.Service
            yield* store.init()
            const result = yield* store.accept(SuggestionID.make(args.id as string), {
              feedback: args.feedback as string | undefined,
              commitToBranch: args.branch as boolean,
              branchPrefix: args["branch-prefix"] as string,
            })
            if (result.applied) {
              if (result.branch) {
                UI.println(`✅ committed to branch ${result.branch} (${result.commit?.slice(0, 8)})`)
                UI.println(`   to merge:    git merge ${result.branch}`)
                UI.println(`   to checkout: git checkout ${result.branch}`)
                UI.println(`   to discard:  git branch -D ${result.branch}`)
              } else {
                UI.println(`✅ suggestion ${args.id as string} applied to worktree`)
              }
            } else {
              UI.error(`❌ failed: ${result.error ?? "unknown"}`)
            }
          }),
        )
      },
    })
  },
})

const SuggestRejectCommand = cmd({
  command: "reject <id>",
  describe: "discard a suggestion (and optionally record feedback)",
  builder: (yargs: Argv) =>
    yargs
      .positional("id", { type: "string", demandOption: true })
      .option("feedback", { type: "string", describe: "why you're rejecting (logged)" }),
  handler: async (args) => {
    await Instance.provide({
      directory: process.env.OC_TARGET_DIR || process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const store = yield* LivingSuggestions.Service
            yield* store.init()
            const result = yield* store.reject(
              SuggestionID.make(args.id as string),
              args.feedback as string | undefined,
            )
            if (result.removed) {
              UI.println(`suggestion ${args.id as string} rejected`)
            } else {
              UI.error(`suggestion "${args.id as string}" not found`)
            }
          }),
        )
      },
    })
  },
})

const SuggestCommand = cmd({
  command: "suggest",
  describe: "manage pending suggestions",
  builder: (yargs: Argv) =>
    yargs
      .command(SuggestListCommand)
      .command(SuggestShowCommand)
      .command(SuggestAcceptCommand)
      .command(SuggestRejectCommand)
      .demandCommand(1)
      .strict() as never,
  handler: () => {},
})

const WatchCommand = cmd({
  command: "watch",
  describe: "arm file watcher; auto-trigger rules on file changes (Ctrl+C to stop)",
  handler: async () => {
    await Instance.provide({
      directory: process.env.OC_TARGET_DIR || process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            // Ensure all the moving pieces are alive in this CLI session
            const watcher = yield* LivingWatcher.Service
            const fileWatcher = yield* FileWatcher.Service
            const spec = yield* LivingSpec.Service
            const suggestions = yield* LivingSuggestions.Service
            yield* fileWatcher.init()
            yield* watcher.init()
            yield* spec.init()
            yield* suggestions.init()

            yield* attachLogger
            const rules = yield* watcher.rules()
            UI.println(
              `[living] watching ${rules.length} rule(s): ${rules
                .map((r) => r.name as string)
                .join(", ")}. Ctrl+C to stop.`,
            )
            yield* Effect.never
          }),
        )
      },
    })
  },
})

export const LivingCommand = cmd({
  command: "living",
  describe: "Living Spec — continuous + speculative agent system",
  builder: (yargs: Argv) =>
    yargs
      .command(RulesCommand)
      .command(TriggerCommand)
      .command(RunCommand)
      .command(SuggestCommand)
      .command(WatchCommand)
      .demandCommand(1)
      .strict() as never,
  handler: () => {},
})

// silence unused exports
void BranchID
void SuggestionID
