import { describe, expect, test } from "bun:test"
import {
  parse,
  matches,
  matchesPath,
  matchesContent,
  render,
  findMatchedLine,
  RuleParseError,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_SPECULATION,
  DEFAULT_TIMEOUT_MS,
} from "../../src/living/rule"

const SAMPLE = `---
match:
  fileGlob: "**/*.ts"
  contentIncludes: "TODO: optimize"
agent: build
speculation: 3
timeoutMs: 60000
debounceMs: 1500
---
Optimize the code at the TODO marker in {{file}}.
The marker is on this line: {{matchedLine}}
`

describe("LivingRule.parse", () => {
  test("parses frontmatter + body", () => {
    const rule = parse("/abs/path/optimize-todo.md", SAMPLE)
    expect(rule.name as string).toBe("optimize-todo")
    expect(rule.agent).toBe("build")
    expect(rule.speculation).toBe(3)
    expect(rule.timeoutMs).toBe(60000)
    expect(rule.debounceMs).toBe(1500)
    expect(rule.match.fileGlob).toBe("**/*.ts")
    expect(rule.match.contentIncludes).toBe("TODO: optimize")
    expect(rule.template).toContain("Optimize the code")
    expect(rule.template).toContain("{{file}}")
  })

  test("applies defaults when frontmatter omits optional fields", () => {
    const rule = parse(
      "/abs/path/minimal.md",
      `---
match:
  fileGlob: "**/*.py"
agent: build
---
do the thing
`,
    )
    expect(rule.speculation).toBe(DEFAULT_SPECULATION)
    expect(rule.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
    expect(rule.debounceMs).toBe(DEFAULT_DEBOUNCE_MS)
    expect(rule.match.contentIncludes).toBeUndefined()
  })

  test("throws on missing match.fileGlob", () => {
    expect(() =>
      parse(
        "/x.md",
        `---
match: {}
agent: build
---
body
`,
      ),
    ).toThrow(RuleParseError)
  })

  test("throws on missing agent", () => {
    expect(() =>
      parse(
        "/x.md",
        `---
match:
  fileGlob: "**/*"
---
body
`,
      ),
    ).toThrow(RuleParseError)
  })

  test("throws on empty body", () => {
    expect(() =>
      parse(
        "/x.md",
        `---
match:
  fileGlob: "**/*"
agent: build
---

`,
      ),
    ).toThrow(RuleParseError)
  })

  test("throws on malformed yaml", () => {
    expect(() =>
      parse(
        "/x.md",
        `---
match: { fileGlob: "**/*",
agent: build
---
body
`,
      ),
    ).toThrow(RuleParseError)
  })

  test("parses verifiers field when present", () => {
    const rule = parse(
      "/r.md",
      `---
match: { fileGlob: "**/*.py" }
agent: build
verifiers:
  - name: pytest
    command: ["pytest", "-x"]
    timeoutMs: 60000
    required: true
  - name: ruff
    command: ["ruff", "check"]
---
do something
`,
    )
    expect(rule.verifiers).toBeDefined()
    expect(rule.verifiers).toHaveLength(2)
    expect(rule.verifiers![0].name).toBe("pytest")
    expect(rule.verifiers![0].command).toEqual(["pytest", "-x"])
    expect(rule.verifiers![0].required).toBe(true)
    expect(rule.verifiers![1].name).toBe("ruff")
    expect(rule.verifiers![1].required).toBeUndefined()
  })

  test("verifier with empty command rejected", () => {
    expect(() =>
      parse(
        "/r.md",
        `---
match: { fileGlob: "**/*" }
agent: build
verifiers:
  - name: bad
    command: []
---
body
`,
      ),
    ).toThrow(RuleParseError)
  })

  test("speculation must be 1..8", () => {
    expect(() =>
      parse(
        "/x.md",
        `---
match: { fileGlob: "**/*" }
agent: build
speculation: 0
---
body
`,
      ),
    ).toThrow(RuleParseError)
    expect(() =>
      parse(
        "/x.md",
        `---
match: { fileGlob: "**/*" }
agent: build
speculation: 9
---
body
`,
      ),
    ).toThrow(RuleParseError)
  })
})

describe("LivingRule.matches", () => {
  const sampleRule = parse("/r.md", SAMPLE)

  test("returns false when glob doesn't match", () => {
    expect(matches(sampleRule, { file: "/abs/foo.py", relativeFile: "foo.py" })).toBe(false)
  })

  test("returns true when glob matches and no content requirement", () => {
    const rule = parse(
      "/r.md",
      `---
match: { fileGlob: "**/*.ts" }
agent: build
---
body
`,
    )
    expect(matches(rule, { file: "/abs/foo.ts", relativeFile: "src/foo.ts" })).toBe(true)
  })

  test("requires content match when contentIncludes is set", () => {
    expect(matches(sampleRule, { file: "/abs/foo.ts", relativeFile: "src/foo.ts" })).toBe(false)
    expect(matches(sampleRule, { file: "/abs/foo.ts", relativeFile: "src/foo.ts", content: "no markers here" })).toBe(
      false,
    )
    expect(
      matches(sampleRule, {
        file: "/abs/foo.ts",
        relativeFile: "src/foo.ts",
        content: "// TODO: optimize this",
      }),
    ).toBe(true)
  })

  test("matches absolute path when no relative provided", () => {
    expect(matches(sampleRule, { file: "/abs/foo.ts", content: "TODO: optimize" })).toBe(true)
  })

  test("contentIncludes is case sensitive", () => {
    expect(matches(sampleRule, { file: "/abs/foo.ts", content: "todo: optimize" })).toBe(false)
  })
})

describe("LivingRule.matchesPath / matchesContent (split helpers)", () => {
  const ruleWithCi = parse("/r.md", SAMPLE)
  const ruleNoCi = parse(
    "/r.md",
    `---
match: { fileGlob: "**/*.ts" }
agent: build
---
body
`,
  )

  test("matchesPath ignores contentIncludes — useful as cheap pre-filter", () => {
    expect(matchesPath(ruleWithCi, { file: "/abs/foo.ts", relativeFile: "src/foo.ts" })).toBe(true)
    expect(matchesPath(ruleNoCi, { file: "/abs/foo.ts", relativeFile: "src/foo.ts" })).toBe(true)
    expect(matchesPath(ruleWithCi, { file: "/abs/foo.py", relativeFile: "foo.py" })).toBe(false)
  })

  test("matchesContent — undefined contentIncludes always passes", () => {
    expect(matchesContent(ruleNoCi, undefined)).toBe(true)
    expect(matchesContent(ruleNoCi, "anything")).toBe(true)
  })

  test("matchesContent — needle missing → false", () => {
    expect(matchesContent(ruleWithCi, undefined)).toBe(false)
    expect(matchesContent(ruleWithCi, "no markers")).toBe(false)
    expect(matchesContent(ruleWithCi, "// TODO: optimize this")).toBe(true)
  })
})

describe("LivingRule.render", () => {
  const rule = parse(
    "/r.md",
    `---
match: { fileGlob: "**/*.ts" }
agent: build
---
File: {{file}}
Line: {{matchedLine}}
{{file}} again
`,
  )

  test("substitutes {{file}}", () => {
    const out = render(rule, { file: "src/foo.ts" })
    expect(out).toContain("File: src/foo.ts")
    expect(out).toContain("src/foo.ts again")
  })

  test("substitutes {{matchedLine}}", () => {
    const out = render(rule, { file: "src/foo.ts", matchedLine: "// TODO: x" })
    expect(out).toContain("Line: // TODO: x")
  })

  test("blank matchedLine when omitted", () => {
    const out = render(rule, { file: "src/foo.ts" })
    expect(out).toContain("Line: ")
    expect(out).not.toContain("{{matchedLine}}")
  })
})

describe("LivingRule.findMatchedLine", () => {
  test("returns first line containing needle", () => {
    expect(findMatchedLine("a\nfoo bar baz\nqux", "bar")).toBe("foo bar baz")
  })
  test("undefined when no match", () => {
    expect(findMatchedLine("a\nb\nc", "x")).toBeUndefined()
  })
  test("undefined for empty content or empty needle", () => {
    expect(findMatchedLine(undefined, "x")).toBeUndefined()
    expect(findMatchedLine("a", undefined)).toBeUndefined()
  })
  test("handles \\r\\n line endings", () => {
    expect(findMatchedLine("a\r\nfoo bar\r\nb", "bar")).toBe("foo bar")
  })
})
