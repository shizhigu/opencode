/**
 * Lightweight Markdown → ANSI renderer for the chat REPL.
 *
 * Goals:
 *   - render assistant text more readably than plain `println`: bold, italic,
 *     inline code, fenced code blocks, headers, list bullets, blockquotes
 *   - stay under 200 lines, no extra deps; uses UI.Style for consistent colors
 *   - graceful degradation on non-TTY (raw text passes through)
 *   - draw a Claude Code–style box around tool output so the eye can scan
 *     conversation vs tool noise
 *
 * Non-goals:
 *   - full CommonMark fidelity (link refs, nested blockquotes, tables, etc.)
 *   - syntax highlighting inside code blocks (just dim background, no colors)
 *   - HTML passthrough
 */

import { UI } from "../ui"

const STYLE = UI.Style
const RESET = STYLE.TEXT_NORMAL

/** Bold/italic/code inline replacements. Order matters (code before others to avoid double-formatting marks inside code). */
function renderInline(line: string): string {
  // Inline code ` `…` ` first — anything inside is left alone.
  let out = line.replace(/`([^`\n]+)`/g, (_, code) => `${STYLE.TEXT_DIM}\x1b[7m ${code} \x1b[27m${RESET}`)
  // Bold **…** before italic *…* to avoid the latter eating the former's *
  out = out.replace(/\*\*([^*\n]+)\*\*/g, (_, t) => `\x1b[1m${t}\x1b[22m`)
  out = out.replace(/(?<![*])\*([^*\n]+)\*(?![*])/g, (_, t) => `\x1b[3m${t}\x1b[23m`)
  // Strikethrough ~~…~~
  out = out.replace(/~~([^~\n]+)~~/g, (_, t) => `\x1b[9m${t}\x1b[29m`)
  return out
}

const HEADER_PREFIX: Record<number, string> = {
  1: `${STYLE.TEXT_INFO_BOLD}# `,
  2: `${STYLE.TEXT_INFO_BOLD}## `,
  3: `${STYLE.TEXT_INFO_BOLD}### `,
}

/**
 * Render a Markdown string to an ANSI-formatted string suitable for direct
 * println. Handles the subset that actually shows up in LLM replies; falls
 * back to passthrough for anything unrecognized.
 */
export function renderMarkdown(input: string): string {
  if (!process.stdout.isTTY) return input

  const lines = input.split("\n")
  const out: string[] = []
  let inFence = false
  let fenceLang = ""
  let fenceBuf: string[] = []

  const flushFence = () => {
    if (fenceBuf.length === 0 && !fenceLang) return
    const head = fenceLang
      ? `${STYLE.TEXT_DIM}┌─ ${fenceLang}${RESET}`
      : `${STYLE.TEXT_DIM}┌─${RESET}`
    out.push(head)
    for (const ln of fenceBuf) {
      out.push(`${STYLE.TEXT_DIM}│${RESET} ${ln}`)
    }
    out.push(`${STYLE.TEXT_DIM}└─${RESET}`)
    fenceBuf = []
    fenceLang = ""
  }

  for (const raw of lines) {
    if (inFence) {
      if (/^```\s*$/.test(raw)) {
        flushFence()
        inFence = false
      } else {
        fenceBuf.push(raw)
      }
      continue
    }

    const fenceOpen = /^```\s*([A-Za-z0-9_+-]*)\s*$/.exec(raw)
    if (fenceOpen) {
      inFence = true
      fenceLang = fenceOpen[1] ?? ""
      continue
    }

    // Headers (only ##, ###, ####)
    const header = /^(#{1,3})\s+(.*)$/.exec(raw)
    if (header) {
      const level = header[1].length
      const prefix = HEADER_PREFIX[level] ?? `${STYLE.TEXT_INFO_BOLD}`
      out.push(`${prefix}${renderInline(header[2])}${RESET}`)
      continue
    }

    // Blockquote
    if (/^>\s/.test(raw)) {
      out.push(`${STYLE.TEXT_DIM}│${RESET} ${renderInline(raw.slice(2))}`)
      continue
    }

    // Bullet list
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw)
    if (bullet) {
      const indent = bullet[1] ?? ""
      out.push(`${indent}${STYLE.TEXT_INFO_BOLD}•${RESET} ${renderInline(bullet[2])}`)
      continue
    }

    // Numbered list
    const numbered = /^(\s*)(\d+)\.\s+(.*)$/.exec(raw)
    if (numbered) {
      const indent = numbered[1] ?? ""
      out.push(`${indent}${STYLE.TEXT_INFO_BOLD}${numbered[2]}.${RESET} ${renderInline(numbered[3])}`)
      continue
    }

    // Horizontal rule
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) {
      out.push(`${STYLE.TEXT_DIM}${"─".repeat(48)}${RESET}`)
      continue
    }

    // Plain paragraph line — apply inline formatting only
    out.push(renderInline(raw))
  }
  if (inFence) flushFence()

  return out.join("\n")
}

/**
 * Wrap arbitrary tool output in a Claude Code–style box. Used by the chat
 * REPL when rendering bash/edit/write tool blocks so they stand out from
 * conversational text.
 */
export function renderToolBox(input: { title: string; body?: string; icon?: string }): string {
  const icon = input.icon ?? "›"
  const headerLine = `${STYLE.TEXT_DIM}${icon} ${input.title}${RESET}`
  if (!input.body || input.body.trim().length === 0) return headerLine
  if (!process.stdout.isTTY) return `${headerLine}\n${input.body}`

  const bodyLines = input.body.split("\n")
  const out: string[] = [headerLine]
  for (const ln of bodyLines) {
    out.push(`${STYLE.TEXT_DIM}│${RESET} ${ln}`)
  }
  return out.join("\n")
}
