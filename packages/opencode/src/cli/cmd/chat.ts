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
import fs from "fs"
import path from "path"
import os from "os"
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
  renderAtDropdown,
  matchSlashCommands,
  renderHelp,
  renderWelcome,
  SPINNER_FRAMES,
  SLASH_COMMANDS,
  PALETTE_ANSI as PA,
} from "./chat-render"
import { InstallationVersion } from "../../installation/version"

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
  const dim = PA.dim
  const reset = PA.reset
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
      process.stdout.write(`\r\x1b[2K${PA.dim}◐ ${label}${PA.reset}`)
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
              `${PA.dim}● goal_driven ${status}${PA.reset}`,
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
                PA.reset +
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
              UI.println(UI.Style.TEXT_DANGER_BOLD + "✗", PA.reset + `${part.tool} failed`)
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
              UI.println(`${PA.dim}\u001b[3mThinking: ${text}\u001b[0m${PA.reset}`)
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
    historySize: 500,
    completer: slashCompleter,
  })

  // ── Persistent history ──────────────────────────────────────────────
  // readline keeps history in memory per-process. Load from a file so
  // ↑/↓ and Ctrl+R work across sessions, and write new lines back.
  const HISTORY_FILE = path.join(os.homedir(), ".opencode", "chat_history")
  try {
    fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true })
    const prev = fs.readFileSync(HISTORY_FILE, "utf8").split("\n").filter(Boolean)
    // readline expects most-recent-first.
    ;(rl as unknown as { history: string[] }).history = prev.slice(-500).reverse()
  } catch {
    /* first run or file unreadable — fine */
  }
  const saveHistoryLine = (line: string) => {
    if (!line || line.startsWith("/")) return // slash commands skipped — noise
    try {
      fs.appendFileSync(HISTORY_FILE, line + "\n")
    } catch {
      /* disk full / permission — silently skip */
    }
  }

  // ── Live slash-command dropdown with arrow navigation ───────────────
  //
  // When the user types `/`, render a popup of matching commands one
  // line below the cursor. Up/Down highlight a row; Enter inserts the
  // highlighted command into the buffer (and submits, since slash
  // commands are atomic); Esc dismisses; any other character lets
  // readline update the buffer and we re-filter.
  //
  // Implementation note: we override readline's internal `_ttyWrite` so
  // we can swallow ↑/↓/Enter/Esc when the dropdown is open without them
  // reaching readline's own history / submission handlers.
  // Unified dropdown state — single popup that's either slash or @-file
  // based on what the cursor is sitting on. Only one active at a time.
  type DropdownMode =
    | { kind: "none" }
    | { kind: "slash"; matches: ReturnType<typeof matchSlashCommands>; highlight: number }
    | { kind: "at"; matches: string[]; highlight: number; token: string; tokenStart: number }
  let dropdownMode: DropdownMode = { kind: "none" }
  let dropdownHeight = 0

  const eraseDropdown = () => {
    if (!process.stdout.isTTY || dropdownHeight === 0) return
    process.stdout.write("\x1b[s")
    process.stdout.write("\n\x1b[J")
    process.stdout.write("\x1b[u")
    dropdownHeight = 0
  }

  const repaintDropdown = () => {
    if (!process.stdout.isTTY || dropdownMode.kind === "none") return
    eraseDropdown()
    const { lines, height } =
      dropdownMode.kind === "slash"
        ? renderSlashDropdown(dropdownMode.matches, dropdownMode.highlight)
        : renderAtDropdown(dropdownMode.matches, dropdownMode.highlight)
    process.stdout.write("\x1b[s")
    process.stdout.write("\n")
    for (const ln of lines) process.stdout.write(ln + "\n")
    process.stdout.write("\x1b[u")
    dropdownHeight = height
  }

  // File completion — glob the @-token against cwd relative paths.
  // Cheap: reads the current directory tree up to a bounded depth.
  const MAX_FILE_MATCHES = 20
  const fileWalkCache: { ts: number; files: string[] } = { ts: 0, files: [] }
  const loadFiles = (): string[] => {
    const now = Date.now()
    if (now - fileWalkCache.ts < 5000 && fileWalkCache.files.length > 0) return fileWalkCache.files
    const root = process.cwd()
    const files: string[] = []
    const walk = (dir: string, rel: string, depth: number) => {
      if (depth > 4 || files.length > 2000) return
      let entries: fs.Dirent[] = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name === "node_modules") continue
        const child = path.join(dir, e.name)
        const childRel = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) walk(child, childRel, depth + 1)
        else files.push(childRel)
      }
    }
    walk(root, "", 0)
    fileWalkCache.ts = now
    fileWalkCache.files = files
    return files
  }
  const matchAtFiles = (token: string): string[] => {
    const t = token.toLowerCase()
    const all = loadFiles()
    const hits = all.filter((p) => p.toLowerCase().includes(t))
    // Sort: exact prefix first, then basename-prefix, then substring.
    hits.sort((a, b) => {
      const aP = a.toLowerCase().startsWith(t) ? 0 : path.basename(a).toLowerCase().startsWith(t) ? 1 : 2
      const bP = b.toLowerCase().startsWith(t) ? 0 : path.basename(b).toLowerCase().startsWith(t) ? 1 : 2
      return aP - bP || a.localeCompare(b)
    })
    return hits.slice(0, MAX_FILE_MATCHES)
  }

  const updateDropdownFromBuffer = () => {
    const rli = rl as unknown as { line?: string; cursor?: number }
    const buf = rli.line ?? ""
    const cur = rli.cursor ?? buf.length

    // Slash: buffer starts with /
    if (buf.startsWith("/")) {
      const prevH = dropdownMode.kind === "slash" ? dropdownMode.highlight : 0
      const matches = matchSlashCommands(buf)
      dropdownMode = { kind: "slash", matches, highlight: Math.min(prevH, Math.max(0, matches.length - 1)) }
      repaintDropdown()
      return
    }

    // @-file: find the last @token containing the cursor.
    // Walk back from cursor looking for @ before whitespace.
    let tokenStart = -1
    for (let i = cur - 1; i >= 0; i--) {
      const ch = buf[i]
      if (ch === "@") {
        tokenStart = i
        break
      }
      if (/\s/.test(ch)) break
    }
    if (tokenStart >= 0) {
      const token = buf.slice(tokenStart + 1, cur)
      const prevH = dropdownMode.kind === "at" ? dropdownMode.highlight : 0
      const matches = matchAtFiles(token)
      dropdownMode = {
        kind: "at",
        matches,
        highlight: Math.min(prevH, Math.max(0, matches.length - 1)),
        token,
        tokenStart,
      }
      repaintDropdown()
      return
    }

    // Nothing triggered — close.
    if (dropdownMode.kind !== "none") {
      eraseDropdown()
      dropdownMode = { kind: "none" }
    }
  }

  if (process.stdin.isTTY) {
    type RlInternal = {
      line: string
      cursor: number
      _ttyWrite: (s: unknown, k: { name?: string; ctrl?: boolean } | undefined) => void
      _refreshLine: () => void
    }
    const rli = rl as unknown as RlInternal
    const original = rli._ttyWrite.bind(rli)
    rli._ttyWrite = (s, k) => {
      if (dropdownMode.kind !== "none" && dropdownMode.matches.length > 0) {
        const name = k?.name
        if (name === "up") {
          const m = dropdownMode
          m.highlight = (m.highlight - 1 + m.matches.length) % m.matches.length
          repaintDropdown()
          return
        }
        if (name === "down") {
          const m = dropdownMode
          m.highlight = (m.highlight + 1) % m.matches.length
          repaintDropdown()
          return
        }
        if (name === "return") {
          if (dropdownMode.kind === "slash") {
            const chosen = dropdownMode.matches[dropdownMode.highlight]
            rli.line = chosen.name
            rli.cursor = chosen.name.length
            eraseDropdown()
            dropdownMode = { kind: "none" }
            rli._refreshLine()
            return original(s, k) // submit
          } else if (dropdownMode.kind === "at") {
            // Replace the @-token with the selected file path; stay in the
            // buffer so the user can keep typing their request.
            const chosen = dropdownMode.matches[dropdownMode.highlight]
            const before = rli.line.slice(0, dropdownMode.tokenStart)
            const after = rli.line.slice(rli.cursor)
            const replacement = `@${chosen}`
            rli.line = before + replacement + after
            rli.cursor = before.length + replacement.length
            eraseDropdown()
            dropdownMode = { kind: "none" }
            rli._refreshLine()
            return
          }
        }
        if (name === "escape") {
          eraseDropdown()
          dropdownMode = { kind: "none" }
          return
        }
      }
      // Default path: let readline handle it, then re-filter.
      original(s, k)
      queueMicrotask(updateDropdownFromBuffer)
    }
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
      process.stdout.write(EOL + PA.dim + "(cancelling…)" + PA.reset + EOL)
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
    saveHistoryLine(trimmed)

    if (trimmed.startsWith("/")) {
      const [head, ...rest] = trimmed.split(/\s+/)
      const c = head.toLowerCase()
      const arg = rest.join(" ").trim()
      if (c === "/exit" || c === "/quit") break
      if (c === "/help") {
        UI.println(renderHelp())
        continue
      }
      if (c === "/welcome") {
        UI.println(renderWelcome())
        continue
      }
      if (c === "/id") {
        UI.println(`${PA.dim}session ${sessionID}${PA.reset}`)
        continue
      }
      if (c === "/clear") {
        try {
          sessionID = await createSession(sdk)
          approxChars = 0
          UI.println(`${PA.dim}new session ${sessionID}${PA.reset}`)
        } catch (err) {
          UI.error(friendlyError(err))
        }
        continue
      }
      if (c === "/cost") {
        const tokens = Math.round(approxChars / 4)
        // Rough heuristic: $0.005 / 1K tokens (chat completions ballpark for gpt-5.4)
        const usd = (tokens / 1000) * 0.005
        UI.println(`${PA.dim}~${tokens} tok · ~$${usd.toFixed(4)} (heuristic, not billing)${PA.reset}`)
        continue
      }
      if (c === "/model") {
        if (!arg) {
          // List available providers + models
          try {
            const res = await sdk.config.providers()
            const providers = res.data?.providers ?? []
            UI.empty()
            for (const p of providers) {
              UI.println(`${PA.brandBold}${p.id}${PA.reset}`)
              const models = Object.values(p.models ?? {}).slice(0, 8)
              for (const m of models) {
                UI.println(`  ${PA.dim}${p.id}/${(m as { id: string }).id}${PA.reset}`)
              }
            }
            UI.empty()
            UI.println(`${PA.dim}/model <provider/id> to switch · current: ${args.model ?? "(default)"}${PA.reset}`)
          } catch (err) {
            UI.error(friendlyError(err))
          }
          continue
        }
        // Live switch — applies to subsequent turns.
        args.model = arg
        UI.println(`${PA.dim}model → ${arg}${PA.reset}`)
        continue
      }
      if (c === "/agent") {
        if (!arg) {
          // Hardcoded common agents (full list would need an SDK call we don't have).
          UI.empty()
          for (const a of ["build", "plan", "general", "explore"]) {
            const cur = a === (args.agent ?? "build") ? `${PA.brandBold}* ${PA.reset}` : "  "
            UI.println(`${cur}${a}`)
          }
          UI.empty()
          UI.println(`${PA.dim}/agent <name> to switch · current: ${args.agent ?? "build"}${PA.reset}`)
          continue
        }
        args.agent = arg
        UI.println(`${PA.dim}agent → ${arg}${PA.reset}`)
        continue
      }
      if (c === "/sessions") {
        try {
          const res = await sdk.session.list()
          const list = (res.data ?? []).filter((s) => !s.parentID).slice(0, 10)
          UI.empty()
          if (list.length === 0) UI.println(`${PA.dim}(no recent sessions)${PA.reset}`)
          for (const s of list) {
            const isCur = s.id === sessionID ? `${PA.brandBold}* ${PA.reset}` : "  "
            const short = s.id.split("_").pop()?.slice(0, 12) ?? s.id
            const title = s.title ?? "(untitled)"
            UI.println(`${isCur}${PA.dim}${short}${PA.reset}  ${title}`)
          }
          UI.empty()
          UI.println(`${PA.dim}/resume <id-prefix> to switch · current: ${sessionID.split("_").pop()?.slice(0, 12)}${PA.reset}`)
        } catch (err) {
          UI.error(friendlyError(err))
        }
        continue
      }
      if (c === "/resume") {
        if (!arg) {
          UI.println(`${PA.dim}usage: /resume <id-prefix>  (try /sessions first)${PA.reset}`)
          continue
        }
        try {
          const res = await sdk.session.list()
          const all = (res.data ?? []).filter((s) => !s.parentID)
          // Match against full id, the short suffix, or the title.
          const want = arg.toLowerCase()
          const hits = all.filter((s) => {
            const short = (s.id.split("_").pop() ?? "").toLowerCase()
            return s.id.toLowerCase().includes(want) || short.startsWith(want) || (s.title ?? "").toLowerCase().includes(want)
          })
          if (hits.length === 0) {
            UI.println(`${PA.warn}no session matches "${arg}"${PA.reset}`)
            continue
          }
          if (hits.length > 1) {
            UI.println(`${PA.warn}ambiguous: ${hits.length} sessions match "${arg}"${PA.reset}`)
            for (const s of hits.slice(0, 5)) {
              const short = s.id.split("_").pop()?.slice(0, 12) ?? s.id
              UI.println(`  ${PA.dim}${short}${PA.reset}  ${s.title ?? "(untitled)"}`)
            }
            UI.println(`${PA.dim}narrow the prefix${PA.reset}`)
            continue
          }
          const target = hits[0]
          sessionID = target.id
          approxChars = 0 // reset our local counter; we don't have history-token counts
          UI.println(`${PA.brand}↳ resumed${PA.reset}  ${PA.dim}${target.id.split("_").pop()?.slice(0, 12)}${PA.reset}  ${target.title ?? "(untitled)"}`)
        } catch (err) {
          UI.error(friendlyError(err))
        }
        continue
      }
      // Unknown command — friendly suggestion.
      const known = SLASH_COMMANDS.map((c2) => c2.name)
      const close = known.find((k) => k.startsWith(c.slice(0, 3)))
      const hint = close ? ` did you mean ${close}?` : ` (/help to list)`
      UI.println(`${PA.dim}unknown command: ${trimmed}${hint}${PA.reset}`)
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
  UI.println(`${PA.dim}bye${PA.reset}`)
}
