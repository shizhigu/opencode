/**
 * Visual layer for the chat REPL.
 *
 * Beyond plain ANSI: 24-bit gradients, multi-line ASCII logo, tool-type
 * color coding, animated spinner frames, status footer with token + cost
 * meters, rotating welcome tips. All gracefully degrades on non-TTY
 * (everything passes through as plain text so piped output stays
 * grep-friendly).
 *
 * No external deps — all styling is hand-rolled ANSI for full control
 * over the brand palette.
 */

import { UI } from "../ui"

const RESET = UI.Style.TEXT_NORMAL
const isTTY = () => process.stdout.isTTY === true

// ────────────────────────── brand palette ──────────────────────────
//
// 4-stop forest sequence — every visible color in the chat REPL maps
// into this palette. Semantic names below are aliases so callers don't
// have to think about hex.
//
//   #468432  moss      — dim / borders / meta
//   #9AD872  leaf      — success / brand / multi-agent
//   #FFEF91  pollen    — info / highlight / code-chip text
//   #FFA02E  ember     — warn / action / errors / user
//
const fg24 = (r: number, g: number, b: number) => `\x1b[38;2;${r};${g};${b}m`
const bg24 = (r: number, g: number, b: number) => `\x1b[48;2;${r};${g};${b}m`

const PALETTE = {
  moss:   [0x46, 0x84, 0x32] as [number, number, number],
  leaf:   [0x9a, 0xd8, 0x72] as [number, number, number],
  pollen: [0xff, 0xef, 0x91] as [number, number, number],
  ember:  [0xff, 0xa0, 0x2e] as [number, number, number],
}

const C = {
  // semantic aliases (forest palette only)
  dim:        fg24(...PALETTE.moss),
  brand:      fg24(...PALETTE.leaf),
  brandBold:  `\x1b[1m${fg24(...PALETTE.leaf)}`,
  model:      fg24(...PALETTE.pollen),
  ok:         fg24(...PALETTE.leaf),
  warn:       fg24(...PALETTE.ember),
  err:        `\x1b[1m${fg24(...PALETTE.ember)}`,
  user:       `\x1b[1m${fg24(...PALETTE.ember)}`,
  sand:       fg24(...PALETTE.pollen),
  hi:         `\x1b[1m${fg24(...PALETTE.pollen)}`,    // bright highlight (yellow bold)
  // backgrounds — pair with a dark text so glyphs stay legible
  bgBrand:    `${bg24(...PALETTE.leaf)}\x1b[38;5;235m`,
  bgWarn:     `${bg24(...PALETTE.ember)}\x1b[38;5;235m`,
  reset: RESET,
}

/** Public palette aliases for callers that need to print in-palette text outside the renderer module. */
export const PALETTE_ANSI = {
  dim: C.dim,
  brand: C.brand,
  brandBold: C.brandBold,
  hi: C.hi,
  warn: C.warn,
  reset: RESET,
}

/** Linearly interpolate between two RGB triplets at t∈[0,1]. */
function lerpRGB(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)]
}

/**
 * Apply a horizontal color gradient across a string with N stops.
 * Each character interpolates within whichever pair of stops it falls
 * between. With N=2 this is identical to a simple linear gradient.
 */
export function gradient(text: string, stops: Array<[number, number, number]>): string {
  if (!isTTY() || stops.length === 0) return text
  if (stops.length === 1) return fg24(...stops[0]) + text + RESET
  const chars = [...text]
  const n = Math.max(1, chars.length - 1)
  const segs = stops.length - 1
  return (
    chars
      .map((ch, i) => {
        const t = i / n
        const seg = Math.min(segs - 1, Math.floor(t * segs))
        const local = t * segs - seg
        return fg24(...lerpRGB(stops[seg], stops[seg + 1], local)) + ch
      })
      .join("") + RESET
  )
}

/** Logo color palette (forest → sun → ember). */
const LOGO_GRADIENT: Array<[number, number, number]> = [
  [0x46, 0x84, 0x32], // #468432  deep moss
  [0x9a, 0xd8, 0x72], // #9AD872  light leaf
  [0xff, 0xef, 0x91], // #FFEF91  pale yellow
  [0xff, 0xa0, 0x2e], // #FFA02E  orange
]

// ────────────────────────── markdown renderer ──────────────────────────

/** Bold/italic/code inline replacements. Order matters (code first to protect markup inside backticks). */
function renderInline(line: string): string {
  let out = line.replace(/`([^`\n]+)`/g, (_, code) => `${C.dim}\x1b[7m ${code} \x1b[27m${RESET}`)
  out = out.replace(/\*\*([^*\n]+)\*\*/g, (_, t) => `\x1b[1m${t}\x1b[22m`)
  out = out.replace(/(?<![*])\*([^*\n]+)\*(?![*])/g, (_, t) => `\x1b[3m${t}\x1b[23m`)
  out = out.replace(/~~([^~\n]+)~~/g, (_, t) => `\x1b[9m${t}\x1b[29m`)
  return out
}

const HEADER_PREFIX: Record<number, string> = {
  1: `${C.brandBold}# `,
  2: `${C.brandBold}## `,
  3: `${C.brandBold}### `,
}

/**
 * Render a Markdown string to ANSI. Handles the subset that shows up in
 * LLM replies (bold/italic/inline-code/fenced/headers/lists/quotes/hr).
 * Pass-through on non-TTY.
 */
export function renderMarkdown(input: string): string {
  if (!isTTY()) return input

  const lines = input.split("\n")
  const out: string[] = []
  let inFence = false
  let fenceLang = ""
  let fenceBuf: string[] = []

  const flushFence = () => {
    if (fenceBuf.length === 0 && !fenceLang) return
    const head = fenceLang
      ? `${C.dim}╭─ ${C.model}${fenceLang}${C.dim} ${"─".repeat(Math.max(0, 56 - fenceLang.length))}${RESET}`
      : `${C.dim}╭${"─".repeat(60)}${RESET}`
    out.push(head)
    const isDiff = fenceLang === "diff" || fenceLang === "patch"
    for (const ln of fenceBuf) {
      let bodyColor = C.sand
      if (isDiff) {
        // +/- lines in forest palette: leaf for adds, ember for removes,
        // pollen bold for hunk headers. Keep context lines dim.
        if (ln.startsWith("@@")) bodyColor = C.hi
        else if (ln.startsWith("+++") || ln.startsWith("---")) bodyColor = C.dim
        else if (ln.startsWith("+")) bodyColor = C.ok
        else if (ln.startsWith("-")) bodyColor = C.warn
        else bodyColor = C.dim
      }
      out.push(`${C.dim}│${RESET} ${bodyColor}${ln}${RESET}`)
    }
    out.push(`${C.dim}╰${"─".repeat(60)}${RESET}`)
    fenceBuf = []
    fenceLang = ""
  }

  for (const raw of lines) {
    if (inFence) {
      if (/^```\s*$/.test(raw)) {
        flushFence()
        inFence = false
      } else fenceBuf.push(raw)
      continue
    }
    const fenceOpen = /^```\s*([A-Za-z0-9_+-]*)\s*$/.exec(raw)
    if (fenceOpen) {
      inFence = true
      fenceLang = fenceOpen[1] ?? ""
      continue
    }
    const header = /^(#{1,3})\s+(.*)$/.exec(raw)
    if (header) {
      const prefix = HEADER_PREFIX[header[1].length] ?? `${C.brandBold}`
      out.push(`${prefix}${renderInline(header[2])}${RESET}`)
      continue
    }
    if (/^>\s/.test(raw)) {
      out.push(`${C.dim}│${RESET} ${renderInline(raw.slice(2))}`)
      continue
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw)
    if (bullet) {
      out.push(`${bullet[1]}${C.brandBold}•${RESET} ${renderInline(bullet[2])}`)
      continue
    }
    const numbered = /^(\s*)(\d+)\.\s+(.*)$/.exec(raw)
    if (numbered) {
      out.push(`${numbered[1]}${C.brandBold}${numbered[2]}.${RESET} ${renderInline(numbered[3])}`)
      continue
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) {
      out.push(`${C.dim}${"─".repeat(48)}${RESET}`)
      continue
    }
    out.push(renderInline(raw))
  }
  if (inFence) flushFence()
  return out.join("\n")
}

// ────────────────────────── banner / chrome ──────────────────────────

/** Multi-line block-letter logo for the startup banner. */
const LOGO_LINES = [
  "░█▀█░█▀█░█▀▀░█▀█░█▀▀░█▀█░█▀▄░█▀▀",
  "░█░█░█▀▀░█▀▀░█░█░█░░░█░█░█░█░█▀▀",
  "░▀▀▀░▀░░░▀▀▀░▀░▀░▀▀▀░▀▀▀░▀▀░░▀▀▀",
]

const TIPS = [
  "ask me to use the speculate tool to try N approaches in parallel",
  "use the goal_driven tool for ambiguous tasks with concrete acceptance criteria",
  "/clear starts a fresh session — context-free new chat",
  "Ctrl+C aborts an in-flight turn without exiting the REPL",
  "end an input line with \\ to keep typing on the next line",
  "speculate is breadth-first; goal_driven is depth — pick by task shape",
  "every winning attempt lands on its own goal-driven/<short> branch — your worktree stays clean",
]

function pickTip(): string {
  return TIPS[Math.floor(Math.random() * TIPS.length)]
}

/** Strip ANSI escapes so visible width can be measured for box alignment. */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "")
}

function abbreviateHome(p: string): string {
  const home = process.env.HOME
  return home && p.startsWith(home) ? "~" + p.slice(home.length) : p
}

/**
 * Big startup banner: gradient logo + meta rows + rotating tip + box.
 * On non-TTY emits a 1-line plain summary for grep-friendly piped output.
 */
export function renderBanner(input: { version: string; sessionID: string; model?: string; cwd: string }): string {
  if (!isTTY()) {
    return [
      `opencode chat ${input.version} — session ${input.sessionID}${input.model ? " — " + input.model : ""}`,
      "type /help for commands",
    ].join("\n")
  }

  const cwd = abbreviateHome(input.cwd)
  const sessionShort = (input.sessionID.split("_").pop() ?? input.sessionID).slice(0, 12)
  const tip = pickTip()
  const W = 64

  // Border tint: brand color, but use the leaf shade so the box visually
  // ties into the logo gradient.
  const lines: string[] = []
  lines.push(`${C.brand}╭${"─".repeat(W)}╮${RESET}`)
  lines.push(`${C.brand}│${" ".repeat(W)}│${RESET}`)

  // Gradient logo, centered
  for (const logoLine of LOGO_LINES) {
    const padTotal = W - logoLine.length
    const padLeft = Math.max(0, Math.floor(padTotal / 2))
    const padRight = Math.max(0, padTotal - padLeft)
    const grad = gradient(logoLine, LOGO_GRADIENT)
    lines.push(`${C.brand}│${RESET}${" ".repeat(padLeft)}${grad}${" ".repeat(padRight)}${C.brand}│${RESET}`)
  }
  // Subtitle under logo
  const subtitle = `chat · ${input.version}`
  const subPad = Math.max(0, Math.floor((W - subtitle.length) / 2))
  lines.push(
    `${C.brand}│${RESET}${" ".repeat(subPad)}${C.dim}${subtitle}${RESET}${" ".repeat(W - subPad - subtitle.length)}${C.brand}│${RESET}`,
  )
  lines.push(`${C.brand}│${" ".repeat(W)}│${RESET}`)

  // Meta rows: ⚡ session, 🧠 model, 📁 cwd
  const rowFmt = (icon: string, label: string, value: string) => {
    const labelStyled = `${icon}  ${C.dim}${label.padEnd(8)}${RESET}${C.brand}·${RESET} ${value}`
    const visible = stripAnsi(labelStyled)
    const pad = Math.max(0, W - visible.length - 4)
    return `${C.brand}│${RESET}  ${labelStyled}${" ".repeat(pad)}${C.brand}│${RESET}`
  }
  lines.push(rowFmt("⚡", "session", `${C.hi}${sessionShort}${RESET}`))
  lines.push(rowFmt("🧠", "model", `${C.model}${input.model ?? "(default)"}${RESET}`))
  lines.push(rowFmt("📁", "cwd", `${C.sand}${cwd}${RESET}`))
  lines.push(`${C.brand}│${" ".repeat(W)}│${RESET}`)

  // Tip
  const tipStr = `✨  ${C.dim}tip${RESET}     ${C.brand}·${RESET} ${C.warn}${tip}${RESET}`
  const tipVisible = stripAnsi(tipStr)
  // Soft-truncate so it fits, with ellipsis
  let tipFinal = tipStr
  if (tipVisible.length > W - 4) {
    const truncated = tip.slice(0, Math.max(10, W - 4 - 12)) + "…"
    tipFinal = `✨  ${C.dim}tip${RESET}     ${C.brand}·${RESET} ${C.warn}${truncated}${RESET}`
  }
  const tipPad = Math.max(0, W - stripAnsi(tipFinal).length - 4)
  lines.push(`${C.brand}│${RESET}  ${tipFinal}${" ".repeat(tipPad)}${C.brand}│${RESET}`)
  lines.push(`${C.brand}│${" ".repeat(W)}│${RESET}`)

  // Hotkey hint at bottom
  const hotkeys = `${C.dim}/help · /clear · /id · /exit  ${C.brand}·${C.dim}  ${C.warn}^C${C.dim} cancel · ${C.warn}^D${C.dim} quit${RESET}`
  const hkPad = Math.max(0, W - stripAnsi(hotkeys).length - 4)
  lines.push(`${C.brand}│${RESET}  ${hotkeys}${" ".repeat(hkPad)}${C.brand}│${RESET}`)
  lines.push(`${C.brand}│${" ".repeat(W)}│${RESET}`)

  // Bottom border
  lines.push(`${C.brand}╰${"─".repeat(W)}╯${RESET}`)
  return lines.join("\n")
}

/**
 * Header that announces a new assistant turn. Renders as a colored
 * background tag with the agent name, then dim model name.
 */
export function renderAssistantHeader(input: { agent: string; modelID: string }): string {
  if (!isTTY()) return `> ${input.agent} · ${input.modelID}`
  return `${C.bgBrand} ${input.agent.toUpperCase()} ${RESET}  ${C.model}${input.modelID}${RESET}`
}

/** The text printed before user input. */
export function userPrompt(continuation = false): string {
  if (!isTTY()) return continuation ? "… " : "» "
  return continuation ? `${C.dim}… ${RESET}` : `${C.user}❯ ${RESET}`
}

/** Available slash commands — single source of truth for hint + completer + dropdown. */
export const SLASH_COMMANDS: ReadonlyArray<{ name: string; help: string }> = [
  { name: "/help", help: "show this command list" },
  { name: "/clear", help: "start a fresh session (drop history)" },
  { name: "/id", help: "print current session ID" },
  { name: "/cost", help: "approximate tokens + USD spent this session" },
  { name: "/model", help: "list models · /model <name> to switch" },
  { name: "/agent", help: "list agents · /agent <name> to switch" },
  { name: "/sessions", help: "list recent sessions in this project" },
  { name: "/resume", help: "/resume <id-prefix> — switch to a past session" },
  { name: "/welcome", help: "tour: what this REPL can do" },
  { name: "/exit", help: "leave the REPL" },
  { name: "/quit", help: "leave the REPL" },
]

/**
 * Pretty-printed table of all slash commands for /help. Aligns names so
 * the help column is readable.
 */
export function renderHelp(): string {
  const visible = SLASH_COMMANDS.filter((c) => c.name !== "/quit")
  const nameW = Math.max(...visible.map((c) => c.name.length))
  const lines: string[] = []
  lines.push("")
  lines.push(`  ${C.brandBold}slash commands${RESET}`)
  lines.push("")
  for (const c of visible) {
    lines.push(`    ${C.brand}${c.name.padEnd(nameW)}${RESET}    ${C.dim}${c.help}${RESET}`)
  }
  lines.push("")
  lines.push(`  ${C.brandBold}input${RESET}`)
  lines.push("")
  lines.push(`    ${C.brand}↑ ↓${RESET}                navigate the slash dropdown`)
  lines.push(`    ${C.brand}↵  ${RESET}                pick highlighted dropdown entry`)
  lines.push(`    ${C.brand}esc${RESET}                dismiss the dropdown`)
  lines.push(`    ${C.brand}\\ <enter>${RESET}          continue input on next line`)
  lines.push(`    ${C.brand}^C ${RESET}                cancel current turn`)
  lines.push(`    ${C.brand}^D ${RESET}                exit the REPL (when input is empty)`)
  lines.push("")
  return lines.join("\n")
}

/**
 * Multi-paragraph onboarding tour shown by /welcome. Highlights the
 * fork-specific tools (speculate / goal_driven / living_accept) so a
 * first-time user knows what's possible.
 */
export function renderWelcome(): string {
  const lines: string[] = []
  lines.push("")
  lines.push(`  ${C.brandBold}welcome to opencode chat${RESET}`)
  lines.push("")
  lines.push(`  This REPL is opencode + a fork that adds three multi-agent tools.`)
  lines.push(`  Just talk to it — the chat LLM picks the right tool for the task:`)
  lines.push("")
  lines.push(`    ${C.brand}speculate${RESET}      ${C.dim}breadth-first: try N parallel approaches, pick the best${RESET}`)
  lines.push(`                   ${C.dim}good for: perf optimization, refactor, multi-approach bug fix${RESET}`)
  lines.push("")
  lines.push(`    ${C.brand}goal_driven${RESET}    ${C.dim}depth-first: subagent loops until criteria pass${RESET}`)
  lines.push(`                   ${C.dim}good for: failing tests to fix, hard tasks with clear "done"${RESET}`)
  lines.push("")
  lines.push(`    ${C.brand}living_accept${RESET}  ${C.dim}commit a suggested diff to a goal-driven/<short> branch${RESET}`)
  lines.push(`                   ${C.dim}your worktree is never modified — cherry-pick when you're ready${RESET}`)
  lines.push("")
  lines.push(`  Try: ${C.warn}"用 speculate 试 2 种方法优化 src/foo.ts 里的 X"${RESET}`)
  lines.push(`       ${C.warn}"用 goal_driven 修 slow.test.ts 的失败,criteria 是 bun test"${RESET}`)
  lines.push("")
  lines.push(`  Type ${C.brand}/help${RESET} for slash commands, or just start typing.`)
  lines.push("")
  return lines.join("\n")
}

/**
 * Dim hint line printed under the status footer. Always-visible reminder
 * of available slash commands so users don't need to remember /help.
 */
export function renderSlashHint(): string {
  if (!isTTY()) return ""
  const visible = SLASH_COMMANDS.filter((c) => c.name !== "/quit").map((c) => c.name)
  return `${C.dim}${C.brand}/${C.dim} type ${visible.join(" · ")}  ${C.brand}·${C.dim}  Tab completes${RESET}`
}

/**
 * readline `completer` callback — completes /<prefix> against
 * SLASH_COMMANDS. When the buffer is just "/", returns the full list so
 * the user sees options on the first Tab.
 */
export function slashCompleter(line: string): [string[], string] {
  if (!line.startsWith("/")) return [[], line]
  const all = SLASH_COMMANDS.map((c) => c.name)
  const hits = all.filter((c) => c.startsWith(line))
  return [hits.length ? hits : all, line]
}

/**
 * Pick the slash commands matching a buffer like "/h". Returns
 * a copy so callers can hold a stable reference while the user
 * types more characters.
 */
export function matchSlashCommands(prefix: string): Array<{ name: string; help: string }> {
  return prefix === "/"
    ? SLASH_COMMANDS.slice()
    : SLASH_COMMANDS.filter((c) => c.name.startsWith(prefix))
}

/**
 * Render the slash dropdown popup, with the currently-highlighted entry
 * shown via a pollen background. `highlight` is a 0-based index into the
 * matches list; out-of-range values render with no highlight.
 */
export function renderSlashDropdown(
  matches: Array<{ name: string; help: string }>,
  highlight: number,
): { lines: string[]; height: number } {
  if (matches.length === 0) return { lines: [`  ${C.dim}no command matches${RESET}`], height: 1 }
  const nameW = Math.max(...matches.map((m) => m.name.length))
  const lines = matches.map((m, i) => {
    if (i === highlight) {
      return `${C.bgWarn}  ${m.name.padEnd(nameW)}  ${m.help.padEnd(36)}${RESET}`
    }
    return `  ${C.brand}${m.name.padEnd(nameW)}${RESET}  ${C.dim}${m.help}${RESET}`
  })
  lines.push(`  ${C.dim}↑/↓ navigate · enter to pick · esc dismiss${RESET}`)
  return { lines, height: lines.length }
}

/**
 * Render the @-file-completion dropdown. Same visual shape as the slash
 * dropdown so users learn one navigation idiom.
 */
export function renderAtDropdown(
  matches: string[],
  highlight: number,
): { lines: string[]; height: number } {
  if (matches.length === 0) return { lines: [`  ${C.dim}no file matches${RESET}`], height: 1 }
  const lines = matches.map((p, i) => {
    if (i === highlight) return `${C.bgWarn}  ${p.padEnd(60)}${RESET}`
    return `  ${C.brand}${p}${RESET}`
  })
  lines.push(`  ${C.dim}↑/↓ navigate · enter to insert · esc dismiss${RESET}`)
  return { lines, height: lines.length }
}

/**
 * Bottom status footer — model · session · cwd with optional hint. Designed
 * to be rerenderable: a single line of fixed structure that can be cleared
 * and reprinted as state changes.
 */
export function renderStatusFooter(input: {
  model?: string
  sessionID: string
  cwd: string
  tokens?: number
  hint?: string
}): string {
  if (!isTTY()) return ""
  const cwd = abbreviateHome(input.cwd)
  const sessionShort = (input.sessionID.split("_").pop() ?? input.sessionID).slice(0, 12)
  const parts: string[] = []
  parts.push(`${C.brand}⚡${RESET} ${C.hi}${sessionShort}${RESET}`)
  if (input.model) parts.push(`${C.model}${input.model}${RESET}`)
  parts.push(`${C.dim}${cwd}${RESET}`)
  if (input.tokens !== undefined) {
    parts.push(`${C.warn}${formatTokens(input.tokens)}${RESET}`)
  }
  const main = parts.join(`  ${C.dim}·${RESET}  `)
  const hint = input.hint ? `   ${C.warn}${input.hint}${RESET}` : ""
  return `${main}${hint}`
}

function formatTokens(n: number): string {
  if (n < 1000) return `${n} tok`
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k tok`
  return `${Math.round(n / 1000)}k tok`
}

// ────────────────────────── tool / result blocks ──────────────────────────

/** Status bullet for a tool call: ● running, ✓ ok, ✗ error, ▸ default. */
export function statusBullet(state: "running" | "ok" | "error" | "info" = "info"): string {
  if (!isTTY()) return state === "ok" ? "✓" : state === "error" ? "✗" : state === "running" ? "•" : "›"
  switch (state) {
    case "running":
      return `${C.warn}●${RESET}`
    case "ok":
      return `${C.ok}✓${RESET}`
    case "error":
      return `${C.err}✗${RESET}`
    default:
      return `${C.brand}▸${RESET}`
  }
}

/** Per-tool color so eyes can track which tool ran what. */
export function toolColor(toolID: string): string {
  if (!isTTY()) return ""
  // Mapping into the 4-color palette via {bold, regular} variants so we
  // still get distinguishable shades despite only 4 hues.
  //   ember bold (bash)        ─ shouts "dangerous"
  //   ember reg (edit/write)   ─ mutating
  //   pollen bold (read/lsp)   ─ deep information
  //   pollen reg (glob/grep…)  ─ shallow information
  //   leaf bold (task/skill)   ─ delegation
  //   leaf reg (multi-agent)   ─ harness tools
  //   moss (todowrite/q)       ─ meta / planning
  const map: Record<string, string> = {
    bash: C.err,
    edit: C.warn,
    write: C.warn,
    apply_patch: C.warn,
    multiedit: C.warn,
    read: C.hi,
    lsp: C.hi,
    glob: C.model,
    grep: C.model,
    codesearch: C.model,
    websearch: C.model,
    webfetch: C.model,
    task: C.brandBold,
    skill: C.brandBold,
    speculate: C.brand,
    living_accept: C.brand,
    goal_driven: C.brand,
    todowrite: C.dim,
    question: C.warn,
  }
  return map[toolID] ?? C.brandBold
}

/**
 * Render a one-line tool call summary with status bullet + colored name.
 */
export function renderToolLine(input: {
  status?: "running" | "ok" | "error" | "info"
  toolID?: string
  name: string
  args?: string
  meta?: string
}): string {
  const bullet = statusBullet(input.status)
  if (!isTTY()) {
    const a = input.args ? ` ${input.args}` : ""
    const m = input.meta ? ` · ${input.meta}` : ""
    return `${bullet} ${input.name}${a}${m}`
  }
  const color = input.toolID ? toolColor(input.toolID) : C.brandBold
  const args = input.args ? ` ${C.dim}(${input.args})${RESET}` : ""
  const meta = input.meta ? `  ${C.dim}→ ${input.meta}${RESET}` : ""
  return `${bullet} ${color}${input.name}${RESET}${args}${meta}`
}

/**
 * Collapse a multi-line string that's too long for in-place display.
 * Returns the first `head` lines, a dim [+N more] marker, and the last
 * `tail` lines so both ends are visible. Called by renderToolBox for
 * bash / read outputs before they flood the screen.
 */
export function collapseOutput(text: string, opts?: { head?: number; tail?: number; cap?: number }): string {
  const head = opts?.head ?? 10
  const tail = opts?.tail ?? 3
  const cap = opts?.cap ?? head + tail + 1
  const lines = text.split("\n")
  if (lines.length <= cap) return text
  const hidden = lines.length - head - tail
  const marker = isTTY()
    ? `${C.dim}  … ${hidden} more line${hidden === 1 ? "" : "s"} hidden${RESET}`
    : `  … ${hidden} more lines hidden`
  return [...lines.slice(0, head), marker, ...lines.slice(-tail)].join("\n")
}

/**
 * Wrap multi-line tool output in a Claude Code–style left-rail block
 * under a name header. Long bodies are automatically collapsed via
 * collapseOutput so a 5000-line log can't blow up the screen; callers
 * that want the full body can pass `collapse: false`.
 */
export function renderToolBox(input: {
  title: string
  body?: string
  status?: "running" | "ok" | "error" | "info"
  toolID?: string
  collapse?: boolean
}): string {
  const head = renderToolLine({ status: input.status, name: input.title, toolID: input.toolID })
  if (!input.body || input.body.trim().length === 0) return head
  const collapsed = input.collapse === false ? input.body : collapseOutput(input.body)
  if (!isTTY()) return `${head}\n${collapsed}`

  const bodyLines = collapsed.split("\n")
  const out: string[] = [head]
  for (let i = 0; i < bodyLines.length; i++) {
    const isLast = i === bodyLines.length - 1
    const rail = isLast ? `${C.dim}└${RESET}` : `${C.dim}│${RESET}`
    // "[+N more lines hidden]" marker already has its own ANSI — pass through.
    const coloredBody = bodyLines[i].includes("\x1b[") ? bodyLines[i] : `${C.sand}${bodyLines[i]}${RESET}`
    out.push(`${rail} ${coloredBody}`)
  }
  return out.join("\n")
}

// ────────────────────────── animated spinner frames ──────────────────────────

/** Multi-style spinner frames so callers can pick a vibe. */
export const SPINNER_FRAMES = {
  braille: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
  moon: ["🌑", "🌒", "🌓", "🌔", "🌕", "🌖", "🌗", "🌘"],
  arc: ["◜", "◠", "◝", "◞", "◡", "◟"],
  bounce: ["⠁", "⠂", "⠄", "⠂"],
}
