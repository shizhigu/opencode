/**
 * Living rule:从 .opencode/living/<name>.md 解析出来的"什么文件改动应该触发什么 task"。
 *
 * frontmatter:
 *   match.fileGlob          - 必填,glob string
 *   match.contentIncludes?  - 可选,触发文件内容必须包含此 substring(case sensitive)
 *   agent                   - 必填,使用哪个 agent 执行(对应 src/agent/agent.ts)
 *   speculation?            - 可选,N 条 speculation 分支(默认 1)
 *   timeoutMs?              - 可选,单 task 总超时(默认 90000ms)
 *   debounceMs?             - 可选,同一文件 N ms 内重复改动只触发一次(默认 2000ms)
 *
 * body                       - 任务的 prompt 模板,支持 {{file}} {{matchedLine}} 占位符。
 */

import path from "path"
import matter from "gray-matter"
import z from "zod"
import { Glob } from "@opencode-ai/shared/util/glob"
import { RuleName } from "./schema"

export const Match = z.object({
  fileGlob: z.string().min(1),
  contentIncludes: z.string().optional(),
})
export type Match = z.infer<typeof Match>

export const Frontmatter = z.object({
  match: Match,
  agent: z.string().min(1),
  speculation: z.number().int().min(1).max(8).optional(),
  timeoutMs: z.number().int().positive().optional(),
  debounceMs: z.number().int().nonnegative().optional(),
})
export type Frontmatter = z.infer<typeof Frontmatter>

export interface Rule {
  name: RuleName
  source: string
  agent: string
  match: Match
  speculation: number
  timeoutMs: number
  debounceMs: number
  template: string
}

export const DEFAULT_SPECULATION = 1
export const DEFAULT_TIMEOUT_MS = 90_000
export const DEFAULT_DEBOUNCE_MS = 2_000

export class RuleParseError extends Error {
  constructor(
    readonly source: string,
    readonly cause: unknown,
  ) {
    super(`failed to parse living rule from ${source}: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = "RuleParseError"
  }
}

export function parse(source: string, raw: string): Rule {
  let parsed
  try {
    parsed = matter(raw)
  } catch (err) {
    throw new RuleParseError(source, err)
  }
  let frontmatter: Frontmatter
  try {
    frontmatter = Frontmatter.parse(parsed.data)
  } catch (err) {
    throw new RuleParseError(source, err)
  }
  const template = parsed.content.trim()
  if (template.length === 0) {
    throw new RuleParseError(source, new Error("rule body (task template) must not be empty"))
  }
  return {
    name: RuleName.make(path.basename(source, path.extname(source))),
    source,
    agent: frontmatter.agent,
    match: frontmatter.match,
    speculation: frontmatter.speculation ?? DEFAULT_SPECULATION,
    timeoutMs: frontmatter.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    debounceMs: frontmatter.debounceMs ?? DEFAULT_DEBOUNCE_MS,
    template,
  }
}

export function matches(
  rule: Rule,
  input: { file: string; relativeFile?: string; content?: string | undefined },
): boolean {
  const candidates = [input.file, input.relativeFile].filter((x): x is string => Boolean(x))
  const globOk = candidates.some((c) => Glob.match(rule.match.fileGlob, c))
  if (!globOk) return false
  if (rule.match.contentIncludes !== undefined) {
    if (input.content === undefined) return false
    if (!input.content.includes(rule.match.contentIncludes)) return false
  }
  return true
}

export interface RenderInput {
  file: string
  matchedLine?: string
}

export function render(rule: Rule, input: RenderInput): string {
  return rule.template.replaceAll("{{file}}", input.file).replaceAll("{{matchedLine}}", input.matchedLine ?? "")
}

export function findMatchedLine(content: string | undefined, needle: string | undefined): string | undefined {
  if (!content || !needle) return undefined
  for (const line of content.split(/\r?\n/)) {
    if (line.includes(needle)) return line
  }
  return undefined
}

export * as LivingRule from "./rule"
