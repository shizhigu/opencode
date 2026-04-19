/**
 * `opencode living ...` — manual control over the Living Spec system.
 *
 *   opencode living rules                — list discovered .opencode/living/*.md
 *   opencode living trigger <file>       — manually fire a TaskSpawned for a file
 *   opencode living run <rule> <file>    — bypass rule matching, run named rule on file directly
 *
 * Useful for demos and debugging without waiting for file-watcher events.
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
import { TaskID, RuleName, BranchID, SuggestionID } from "@/living/schema"
import { LivingEvent } from "@/living/event"
import { Bus } from "@/bus"
import { EOL } from "os"

const RulesCommand = cmd({
  command: "rules",
  describe: "list living rules discovered in .opencode/living/*.md",
  handler: async () => {
    await Instance.provide({
      directory: process.cwd(),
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
    const file = path.resolve(process.cwd(), args.file as string)
    await Instance.provide({
      directory: process.cwd(),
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
      .option("speculation", { type: "number", describe: "override rule.speculation" }),
  handler: async (args) => {
    const file = path.resolve(process.cwd(), args.file as string)
    await Instance.provide({
      directory: process.cwd(),
      fn: async () => {
        await AppRuntime.runPromise(
          Effect.gen(function* () {
            const watcher = yield* LivingWatcher.Service
            const spec = yield* LivingSpec.Service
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
      `[living] task finished  status=${e.properties.status}` + (e.properties.reason ? ` (${e.properties.reason})` : ""),
    )
  })
})

export const LivingCommand = cmd({
  command: "living",
  describe: "Living Spec — continuous + speculative agent system",
  builder: (yargs: Argv) =>
    yargs
      .command(RulesCommand)
      .command(TriggerCommand)
      .command(RunCommand)
      .demandCommand(1)
      .strict() as never,
  handler: () => {},
})

// silence unused exports
void BranchID
void SuggestionID
