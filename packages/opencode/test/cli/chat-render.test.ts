/**
 * Pure-function tests for the chat REPL markdown renderer.
 *
 * The renderer is intentionally minimal — it covers what shows up in real
 * LLM replies (bold, italic, inline code, fenced blocks, headers, lists,
 * blockquotes, hr) and skips edge cases that don't (link refs, tables,
 * nested HTML). These tests pin the behaviors we ship; they don't try to
 * be a CommonMark conformance suite.
 *
 * `process.stdout.isTTY` is forced true here so the renderer emits ANSI
 * even when bun test is piped — without that override the renderer
 * passes input through verbatim, which is correct production behavior
 * but defeats the test.
 */

import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import { renderMarkdown, renderToolBox } from "../../src/cli/cmd/chat-render"

let originalIsTTY: boolean | undefined
beforeAll(() => {
  originalIsTTY = process.stdout.isTTY
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
})
afterAll(() => {
  Object.defineProperty(process.stdout, "isTTY", { value: originalIsTTY, configurable: true })
})

describe("renderMarkdown — inline", () => {
  test("bold via **", () => {
    const out = renderMarkdown("**hi**")
    expect(out).toContain("\x1b[1m")
    expect(out).toContain("hi")
  })

  test("italic via single *", () => {
    const out = renderMarkdown("*hi*")
    expect(out).toContain("\x1b[3m")
  })

  test("inline code via backticks", () => {
    const out = renderMarkdown("use `Bun.file()` here")
    expect(out).toContain("Bun.file()")
    expect(out).toContain("\x1b[7m") // reverse video for code chip
  })

  test("strikethrough via ~~", () => {
    const out = renderMarkdown("~~old~~")
    expect(out).toContain("\x1b[9m")
  })

  test("bold + italic in same line don't collide", () => {
    const out = renderMarkdown("**bold** and *italic*")
    expect(out).toContain("\x1b[1m")
    expect(out).toContain("\x1b[3m")
  })
})

describe("renderMarkdown — block", () => {
  test("h1 header", () => {
    const out = renderMarkdown("# Title")
    expect(out).toContain("Title")
    // first non-ANSI char of the rendered line includes "#"
    expect(out).toContain("# Title")
  })

  test("h2/h3 supported", () => {
    expect(renderMarkdown("## Sub")).toContain("## Sub")
    expect(renderMarkdown("### Sub")).toContain("### Sub")
  })

  test("bullet list", () => {
    const out = renderMarkdown("- one\n- two")
    expect(out).toContain("•")
    expect(out).toContain("one")
    expect(out).toContain("two")
  })

  test("numbered list keeps the digit", () => {
    const out = renderMarkdown("1. first\n2. second")
    expect(out).toContain("1.")
    expect(out).toContain("2.")
  })

  test("blockquote", () => {
    const out = renderMarkdown("> quoted")
    expect(out).toContain("│")
    expect(out).toContain("quoted")
  })

  test("horizontal rule", () => {
    const out = renderMarkdown("---")
    expect(out).toContain("─")
  })

  test("fenced code block draws box + lang label", () => {
    const md = "```ts\nconst x = 1\n```"
    const out = renderMarkdown(md)
    expect(out).toContain("ts")
    expect(out).toContain("╭─")
    expect(out).toContain("│")
    expect(out).toContain("╰")
    expect(out).toContain("const x = 1")
  })

  test("fenced code block without language still framed", () => {
    const md = "```\nplain code\n```"
    const out = renderMarkdown(md)
    expect(out).toContain("╭")
    expect(out).toContain("plain code")
  })

  test("text outside fence still rendered as paragraphs", () => {
    const md = "before\n```\nin\n```\nafter"
    const out = renderMarkdown(md)
    expect(out).toContain("before")
    expect(out).toContain("in")
    expect(out).toContain("after")
  })

  test("unterminated fence still prints what's there", () => {
    const md = "```ts\nstuck open"
    const out = renderMarkdown(md)
    expect(out).toContain("stuck open")
  })
})

describe("renderToolBox", () => {
  test("title only — no body, no border", () => {
    const out = renderToolBox({ title: "Glob *.ts" })
    expect(out).toContain("Glob *.ts")
    expect(out).not.toContain("│")
  })

  test("title + body — body gets │ rail", () => {
    const out = renderToolBox({ title: "Bash", body: "line1\nline2", toolID: "bash" })
    expect(out).toContain("Bash")
    expect(out.split("\n")).toHaveLength(3)
    // After the │ the renderer emits an ANSI reset before the space, so we
    // assert presence of both pieces rather than the literal "│ line1".
    expect(out).toContain("│")
    expect(out).toContain("line1")
    expect(out).toContain("line2")
  })
})

describe("renderMarkdown — non-TTY pass-through", () => {
  test("when isTTY=false the input is returned unchanged", () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true })
    try {
      const md = "**bold**\n# header\n```\ncode\n```"
      expect(renderMarkdown(md)).toBe(md)
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
    }
  })
})
