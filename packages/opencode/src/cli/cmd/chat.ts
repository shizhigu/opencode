/**
 * `opencode chat` — inline REPL.
 *
 * Streaming chat in the terminal, no full-screen TUI. Reads a line of input,
 * sends it as one turn to the same persistent session, streams the assistant's
 * response (text + tool calls) inline, then prompts for the next line.
 *
 * Slash commands (typed at the REPL prompt):
 *   /exit, /quit       — leave
 *   /clear             — start a fresh session (drop history)
 *   /help              — list commands
 *   /id                — print current session ID
 *
 * Submission rule:
 *   - one line typed = one turn (default)
 *   - end the line with a backslash `\` to keep typing on the next line
 *   - Ctrl+D on an empty line exits
 *   - Ctrl+C cancels in-flight turn (or exits when idle)
 *
 * UX guarantees (vs raw `run`):
 *   - Pre-flight provider check at startup with a friendly auth hint
 *   - Errors NEVER crash the REPL — they print one inline line and you keep going
 *   - Spinner while waiting for the model so you know something is happening
 *
 * Reuses run.ts' streaming render helpers (run-render.ts) so the visual
 * output matches `opencode run`.
 */

import type { Argv } from "yargs"
import readline from "readline"
import { EOL } from "os"
import { cmd } from "./cmd"
import { UI } from "../ui"
import { bootstrap } from "../bootstrap"
import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/v2"
import { Server } from "../../server/server"
import { Provider } from "../../provider"
import { Permission } from "../../permission"
import { dispatchTool } from "./run-render"
import {
  renderMarkdown,
  renderBanner,
  renderAssistantHeader,
  userPrompt,
  renderStatusFooter,
  slashCompleter,
  renderSlashDropdown,
  SPINNER_FRAMES,
} from "./chat-render"
import { InstallationVersion } from "../../installation/version"

const HELP_LINES = [
  "  /exit, /quit   leave the REPL",
  "  /clear         start a fresh session (drop history)",
  "  /help          show this list",
  "  /id            print current session ID",
  "",
  "  end a line with `\\` to continue on the next line",
  "  Ctrl+C cancels current turn — Ctrl+D on empty line exits",
]

export const ChatCommand = cmd({
  command: "chat",
  describe: "interactive REPL chat — Claude Code-style inline streaming",
  builder: (yargs: Argv) =>
    yargs
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "model to use in the format of provider/model",
      })
      .option("agent", { type: "string", describe: "agent to use" })
      .option("dir", { type: "string", describe: "directory to run in" })
      .option("variant", {
        type: "string",
        describe: "model variant (provider-specific reasoning effort, e.g. high, max)",
      })
      .option("thinking", {
        type: "boolean",
        describe: "show thinking blocks",
        default: false,
      })
      .option("dangerously-skip-permissions", {
        type: "boolean",
        describe: "auto-approve permissions that are not explicitly denied (dangerous!)",
        default: false,
      }) as Argv,
  handler: async (args) => {
    // Resolve target directory in priority: --dir > OC_TARGET_DIR env > current cwd.
    // OC_TARGET_DIR is the escape hatch used by `script/oc-dev.sh`, which has
    // to cd into the repo for bun's workspace resolution but wants the agent
    // to operate against the user's original pwd.
    const targetDir = (args.dir as string | undefined) ?? process.env.OC_TARGET_DIR
    if (targetDir) {
      try {
        process.chdir(targetDir)
      } catch {
        UI.error("Failed to change directory to " + targetDir)
        process.exit(1)
      }
    }

    await bootstrap(process.cwd(), async () => {
      const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        return Server.Default().app.fetch(request)
      }) as typeof globalThis.fetch
      const sdk = createOpencodeClient({ baseUrl: "http://opencode.internal", fetch: fetchFn })
      try {
        await runChat(sdk, args as ChatArgs)
      } catch (err) {
        // Last-ditch: any error that escapes the REPL should print clean and exit non-zero.
        UI.error(friendlyError(err))
        process.exitCode = 1
      }
    })
  },
})

type ChatArgs = {
  model?: string
  agent?: string
  variant?: string
  thinking?: boolean
  "dangerously-skip-permissions"?: boolean
}

function friendlyError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (/no providers? found|no models? found/i.test(msg)) {
    return [
      "no AI provider configured for this directory.",
      "  → run `opencode auth login` to add credentials, OR",
      "  → set --model provider/model on the command line, OR",
      "  → put a provider config in opencode.json / opencode.jsonc",
    ].join(EOL)
  }
  return msg
}

async function preflight(sdk: OpencodeClient, args: ChatArgs) {
  // If the user explicitly passed --model, trust them — don't pre-resolve.
  if (args.model) return
  try {
    const res = await sdk.config.providers()
    const providers = res.data?.providers ?? []
    if (providers.length === 0) {
      throw new Error("no providers found")
    }
  } catch (err) {
    throw new Error(friendlyError(err))
  }
}

async function createSession(sdk: OpencodeClient) {
  const rules: Permission.Ruleset = [
    { permission: "question", action: "deny", pattern: "*" },
    { permission: "plan_enter", action: "deny", pattern: "*" },
    { permission: "plan_exit", action: "deny", pattern: "*" },
  ]
  const result = await sdk.session.create({ title: "chat", permission: rules })
  if (!result.data?.id) throw new Error("failed to create session")
  return result.data.id
}

/** Lightweight braille spinner so the user knows the model is working. */
function spinner(label: string) {
  if (!process.stdout.isTTY) {
    // Non-TTY: just print one line, no animation.
    process.stdout.write(`${label}${EOL}`)
    return { stop: () => {} }
  }
  const frames = SPINNER_FRAMES.braille
  let i = 0
  const dim = UI.Style.TEXT_DIM
  const reset = UI.Style.TEXT_NORMAL
  const render = () => {
    process.stdout.write(`\r${dim}${frames[i % frames.length]} ${label}${reset}`)
    i++
  }
  render()
  const t = setInterval(render, 90)
  return {
    stop: () => {
      clearInterval(t)
      // Erase the spinner line.
      process.stdout.write(`\r\x1b[2K`)
    },
  }
}

async function runChat(sdk: OpencodeClient, args: ChatArgs) {
  await preflight(sdk, args)

  let sessionID = await createSession(sdk)
  const events = await sdk.event.subscribe()
  let approxChars = 0

  let currentTurn: { resolve: () => void; spin: { stop: () => void } | null } | undefined
  const turnDone = () => {
    const t = currentTurn
    currentTurn = undefined
    if (!t) return
    t.spin?.stop()
    t.resolve()
  }
  const turnError = (msg: string) => {
    const t = currentTurn
    if (t) t.spin?.stop()
    UI.error(msg)
    turnDone()
  }
  const onFirstAssistantOutput = () => {
    // Stop the spinner the moment any assistant content appears.
    if (currentTurn?.spin) {
      currentTurn.spin.stop()
      currentTurn.spin = null
    }
  }

  // goal_driven progress tracker. The tool fires bus events for every
  // attempt transition (multiagent.goal.attempt.{started,completed} +
  // multiagent.goal.finished). When one fires we stop the regular
  // "thinking" spinner and start a goal_driven-specific progress line.
  // When goal_driven finishes the regular spinner resumes — the LLM is
  // probably still composing the final reply.
  const goalDrivenState = new Map<
    string,
    { startedAt: number; maxIterations: number; lastAttempt: number; lastStatus: string }
  >()
  const renderGoalProgress = (taskID: string) => {
    const s = goalDrivenState.get(taskID)
    if (!s) return
    const elapsedSec = Math.floor((Date.now() - s.startedAt) / 1000)
    const min = Math.floor(elapsedSec / 60)
    const elapsed = min > 0 ? `${min}m${elapsedSec % 60}s` : `${elapsedSec}s`
    const label =
      `goal_driven · attempt ${s.lastAttempt}/${s.maxIterations} · ${elapsed} · ${s.lastStatus}`
    if (process.stdout.isTTY) {
      process.stdout.write(`\r\x1b[2K${UI.Style.TEXT_DIM}◐ ${label}${UI.Style.TEXT_NORMAL}`)
    } else {
      process.stdout.write(`◐ ${label}${EOL}`)
    }
  }
  let goalProgressTimer: ReturnType<typeof setInterval> | undefined
  const stopGoalProgressTimer = () => {
    if (goalProgressTimer) {
      clearInterval(goalProgressTimer)
      goalProgressTimer = undefined
    }
    if (process.stdout.isTTY) process.stdout.write(`\r\x1b[2K`)
  }
  const startGoalProgressTimer = (taskID: string) => {
    stopGoalProgressTimer()
    if (!process.stdout.isTTY) return // non-TTY only prints on event boundaries
    goalProgressTimer = setInterval(() => renderGoalProgress(taskID), 1000)
  }

  const consumer = (async () => {
    const printedAssistantHeader = new Set<string>()
    try {
      for await (const event of events.stream) {
        try {
          if (event.type === "session.status" && event.properties.status.type === "idle") {
            if (event.properties.sessionID === sessionID) turnDone()
            continue
          }

          if (event.type === "session.error") {
            const props = event.properties
            if (props.sessionID !== sessionID || !props.error) continue
            let msg = String(props.error.name)
            if ("data" in props.error && props.error.data && "message" in props.error.data) {
              msg = String(props.error.data.message)
            }
            turnError(friendlyError(new Error(msg)))
            continue
          }

          // ── goal_driven progress events (from MultiAgentEvent bus) ──
          // The chat session that called the goal_driven tool is the one we
          // care about; the subagent sessions' events flow on the same bus
          // but those are internal noise. We don't have a direct sessionID
          // on these events (taskID is the orchestrator's identity), so we
          // track based on whether we have an in-flight turn.
          if ((event.type as string) === "multiagent.goal.started") {
            if (!currentTurn) continue
            const taskID = (event.properties as { taskID: string }).taskID
            const maxIterations = (event.properties as { maxIterations: number }).maxIterations
            goalDrivenState.set(taskID, {
              startedAt: Date.now(),
              maxIterations,
              lastAttempt: 0,
              lastStatus: "starting",
            })
            // Stop the regular spinner — replace with goal-driven progress.
            if (currentTurn?.spin) {
              currentTurn.spin.stop()
              currentTurn.spin = null
            }
            UI.empty()
            startGoalProgressTimer(taskID)
            renderGoalProgress(taskID)
            continue
          }
          if ((event.type as string) === "multiagent.goal.attempt.started") {
            const taskID = (event.properties as { taskID: string }).taskID
            const index = (event.properties as { index: number }).index
            const s = goalDrivenState.get(taskID)
            if (s) {
              s.lastAttempt = index + 1
              s.lastStatus = "subagent running"
              renderGoalProgress(taskID)
            }
            continue
          }
          if ((event.type as string) === "multiagent.goal.attempt.completed") {
            const taskID = (event.properties as { taskID: string }).taskID
            const status = (event.properties as { status: string }).status
            const s = goalDrivenState.get(taskID)
            if (s) {
              s.lastStatus = status
              renderGoalProgress(taskID)
            }
            continue
          }
          if ((event.type as string) === "multiagent.goal.finished") {
            const taskID = (event.properties as { taskID: string }).taskID
            const status = (event.properties as { status: string }).status
            stopGoalProgressTimer()
            goalDrivenState.delete(taskID)
            UI.println(
              `${UI.Style.TEXT_DIM}● goal_driven ${status}${UI.Style.TEXT_NORMAL}`,
            )
            // Resume the regular spinner so the user knows the chat LLM is
            // still composing its reply with the tool result.
            if (currentTurn) {
              currentTurn.spin = spinner("thinking")
            }
            continue
          }

          if (event.type === "permission.asked") {
            const permission = event.properties
            if (permission.sessionID !== sessionID) continue
            if (args["dangerously-skip-permissions"]) {
              await sdk.permission.reply({ requestID: permission.id, reply: "once" })
            } else {
              UI.println(
                UI.Style.TEXT_WARNING_BOLD + "!",
                UI.Style.TEXT_NORMAL +
                  `permission requested: ${permission.permission} (${permission.patterns.join(
                    ", ",
                  )}); auto-rejecting (use --dangerously-skip-permissions to auto-allow)`,
              )
              await sdk.permission.reply({ requestID: permission.id, reply: "reject" })
            }
            continue
          }

          if (
            event.type === "message.updated" &&
            event.properties.info.role === "assistant" &&
            event.properties.info.sessionID === sessionID &&
            !printedAssistantHeader.has(event.properties.info.id)
          ) {
            printedAssistantHeader.add(event.properties.info.id)
            onFirstAssistantOutput()
            UI.empty()
            UI.println(
              renderAssistantHeader({
                agent: event.properties.info.agent,
                modelID: event.properties.info.modelID,
              }),
            )
            UI.empty()
            continue
          }

          if (event.type === "message.part.updated") {
            const part = event.properties.part
            if (part.sessionID !== sessionID) continue

            if (part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")) {
              onFirstAssistantOutput()
              if (part.state.status === "completed") {
                dispatchTool(part)
                continue
              }
              UI.println(UI.Style.TEXT_DANGER_BOLD + "✗", UI.Style.TEXT_NORMAL + `${part.tool} failed`)
              UI.error(part.state.error)
              continue
            }

            if (part.type === "text" && part.time?.end) {
              const text = part.text.trim()
              if (!text) continue
              approxChars += text.length
              onFirstAssistantOutput()
              UI.empty()
              UI.println(renderMarkdown(text))
              UI.empty()
              continue
            }

            if (part.type === "reasoning" && part.time?.end && args.thinking) {
              const text = part.text.trim()
              if (!text) continue
              onFirstAssistantOutput()
              UI.empty()
              UI.println(`${UI.Style.TEXT_DIM}\u001b[3mThinking: ${text}\u001b[0m${UI.Style.TEXT_NORMAL}`)
              UI.empty()
              continue
            }
          }
        } catch (inner) {
          // Never let a single bad event poison the whole stream.
          turnError(friendlyError(inner))
        }
      }
    } catch (outer) {
      turnError(friendlyError(outer))
    }
  })()

  // Big startup banner — gradient logo + meta + rotating tip.
  UI.println(
    renderBanner({ version: InstallationVersion, sessionID, model: args.model, cwd: process.cwd() }),
  )

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY ?? false,
    historySize: 200,
    completer: slashCompleter,
  })

  // ── Live slash-command dropdown ─────────────────────────────────────
  // When the user types `/`, render a popup of matching commands one
  // line below the cursor. Repaint after every keystroke (debounced via
  // queueMicrotask so we read rl.line AFTER readline finishes
  // updating it).
  //
  // The dropdown is purely visual; selection is still by typing the
  // command + Enter (or Tab-completion via the completer above). Arrow
  // navigation could be added later but would need taking over readline's
  // own arrow handling, which fights its history feature.
  let dropdownHeight = 0
  const eraseDropdown = () => {
    if (dropdownHeight === 0 || !process.stdout.isTTY) return
    // Save cursor, drop to first dropdown line, clear from there to
    // end of screen, restore cursor.
    process.stdout.write("\x1b[s")
    process.stdout.write("\n")
    process.stdout.write("\x1b[J")
    process.stdout.write("\x1b[u")
    dropdownHeight = 0
  }
  const drawDropdown = (prefix: string) => {
    if (!process.stdout.isTTY) return
    eraseDropdown()
    const { lines, height } = renderSlashDropdown(prefix)
    process.stdout.write("\x1b[s") // save cursor (still on prompt line)
    process.stdout.write("\n")
    for (const ln of lines) {
      process.stdout.write(ln + "\n")
    }
    process.stdout.write("\x1b[u") // restore cursor back to prompt line
    dropdownHeight = height
  }
  if (process.stdin.isTTY) {
    process.stdin.on("keypress", () => {
      // Defer one microtask so readline has committed the keystroke into rl.line.
      queueMicrotask(() => {
        const buf = (rl as unknown as { line?: string }).line ?? ""
        if (buf.startsWith("/")) drawDropdown(buf)
        else if (dropdownHeight > 0) eraseDropdown()
      })
    })
  }

  let rlClosed = false
  const lineQueue: string[] = []
  let waiter: ((v: string | null) => void) | undefined
  rl.on("line", (line) => {
    eraseDropdown()
    if (waiter) {
      const w = waiter
      waiter = undefined
      w(line)
      return
    }
    lineQueue.push(line)
  })
  rl.once("close", () => {
    rlClosed = true
    if (waiter) {
      const w = waiter
      waiter = undefined
      w(null)
    }
  })

  // SIGINT: cancel in-flight turn if any, otherwise exit.
  rl.on("SIGINT", () => {
    if (currentTurn) {
      currentTurn.spin?.stop()
      process.stdout.write(EOL + UI.Style.TEXT_DIM + "(cancelling…)" + UI.Style.TEXT_NORMAL + EOL)
      sdk.session.abort({ sessionID }).catch(() => {})
      // turnDone will be triggered by session.status idle event from server.
      return
    }
    rl.close()
  })

  const nextRawLine = (): Promise<string | null> => {
    if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift()!)
    if (rlClosed) return Promise.resolve(null)
    return new Promise((resolve) => {
      waiter = resolve
    })
  }

  const askLine = async (): Promise<string | null> => {
    const buf: string[] = []
    while (true) {
      if (process.stdin.isTTY) process.stdout.write(userPrompt(buf.length > 0))
      const line = await nextRawLine()
      if (line === null) return buf.length === 0 ? null : buf.join("\n")
      if (line.endsWith("\\")) {
        buf.push(line.slice(0, -1))
        continue
      }
      buf.push(line)
      return buf.join("\n")
    }
  }

  const printFooter = () => {
    if (!process.stdout.isTTY) return
    // ~4 chars per token is a rough heuristic — fine for UX vibes, not billing.
    const tokens = Math.round(approxChars / 4)
    const footer = renderStatusFooter({
      sessionID,
      cwd: process.cwd(),
      model: args.model,
      tokens: tokens > 0 ? tokens : undefined,
    })
    if (footer) UI.println(footer)
  }

  while (true) {
    printFooter()
    const raw = await askLine()
    if (raw === null) break
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue

    if (trimmed.startsWith("/")) {
      const c = trimmed.toLowerCase()
      if (c === "/exit" || c === "/quit") break
      if (c === "/help") {
        UI.empty()
        for (const ln of HELP_LINES) UI.println(ln)
        UI.empty()
        continue
      }
      if (c === "/id") {
        UI.println(`${UI.Style.TEXT_DIM}session ${sessionID}${UI.Style.TEXT_NORMAL}`)
        continue
      }
      if (c === "/clear") {
        try {
          sessionID = await createSession(sdk)
          UI.println(`${UI.Style.TEXT_DIM}new session ${sessionID}${UI.Style.TEXT_NORMAL}`)
        } catch (err) {
          UI.error(friendlyError(err))
        }
        continue
      }
      UI.println(`${UI.Style.TEXT_DIM}unknown command: ${trimmed} (try /help)${UI.Style.TEXT_NORMAL}`)
      continue
    }

    // ── send a turn ──
    const spin = spinner("thinking")
    const turnPromise = new Promise<void>((res) => {
      currentTurn = { resolve: res, spin }
    })

    const model = args.model ? Provider.parseModel(args.model) : undefined
    const sendPromise = sdk.session
      .prompt({
        sessionID,
        agent: args.agent,
        model,
        variant: args.variant,
        parts: [{ type: "text", text: trimmed }],
      })
      .then(() => undefined)
      .catch((err) => {
        // Most LLM/provider errors will also surface via session.error events,
        // but the prompt promise itself can reject (e.g. validation, server 5xx).
        // Either way, terminate the turn cleanly.
        turnError(friendlyError(err))
      })

    // Wait for whichever resolves later. turnPromise is resolved by either
    // session.status.idle OR turnError() from any path.
    await Promise.race([Promise.all([sendPromise, turnPromise]), turnPromise])
    currentTurn = undefined
  }

  if (!rlClosed) {
    try {
      rl.close()
    } catch {
      /* already closed */
    }
  }
  void consumer // process.exit() in index.ts will tear it down
  UI.println(`${UI.Style.TEXT_DIM}bye${UI.Style.TEXT_NORMAL}`)
}
