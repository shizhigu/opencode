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
import { ruleName, type RuleName } from "./schema"

export const Match = z.object({
  fileGlob: z.string().min(1),
  contentIncludes: z.string().optional(),
})
export type Match = z.infer<typeof Match>

export const VerifierConfig = z.object({
  name: z.string().min(1),
  command: z.array(z.string().min(1)).min(1),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  required: z.boolean().optional(),
})
export type VerifierConfig = z.infer<typeof VerifierConfig>

export const Frontmatter = z.object({
  match: Match,
  agent: z.string().min(1),
  /**
   * 可选:覆盖 agent 的默认 model。格式 "providerID/modelID",如 "openai/gpt-5.2-codex"。
   * 不写就用 agent 的默认 model(继承用户 default)。
   */
  model: z.string().optional(),
  speculation: z.number().int().min(1).max(8).optional(),
  timeoutMs: z.number().int().positive().optional(),
  debounceMs: z.number().int().nonnegative().optional(),
  verifiers: z.array(VerifierConfig).optional(),
})
export type Frontmatter = z.infer<typeof Frontmatter>

export interface Rule {
  name: RuleName
  source: string
  agent: string
  model?: string
  match: Match
  speculation: number
  timeoutMs: number
  debounceMs: number
  template: string
  verifiers?: VerifierConfig[]
}

export const DEFAULT_SPECULATION = 1
export const DEFAULT_TIMEOUT_MS = 90_000
export const DEFAULT_DEBOUNCE_MS = 2_000

export class RuleParseError extends Error {
  readonly source: string
  override readonly cause: unknown
  constructor(source: string, cause: unknown) {
    super(`failed to parse living rule from ${source}: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = "RuleParseError"
    this.source = source
    this.cause = cause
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
    name: ruleName(path.basename(source, path.extname(source))),
    source,
    agent: frontmatter.agent,
    match: frontmatter.match,
    speculation: frontmatter.speculation ?? DEFAULT_SPECULATION,
    model: frontmatter.model,
    timeoutMs: frontmatter.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    debounceMs: frontmatter.debounceMs ?? DEFAULT_DEBOUNCE_MS,
    template,
    verifiers: frontmatter.verifiers,
  }
}

/**
 * 路径(glob)匹配。**只检查文件路径**,不看 content。
 *
 * 调用方先用这个做粗筛(O(1) 不读文件),再决定是否读 content 做 matchesContent 二次确认。
 */
export function matchesPath(rule: Rule, input: { file: string; relativeFile?: string }): boolean {
  const candidates = [input.file, input.relativeFile].filter((x): x is string => Boolean(x))
  return candidates.some((c) => Glob.match(rule.match.fileGlob, c))
}

/**
 * 内容匹配:contentIncludes 是 undefined 时直接 true。
 */
export function matchesContent(rule: Rule, content: string | undefined): boolean {
  if (rule.match.contentIncludes === undefined) return true
  if (content === undefined) return false
  return content.includes(rule.match.contentIncludes)
}

/**
 * 路径 + 内容 双重匹配。content === undefined 且 rule 需要 content 时返回 false。
 * 用于已经读过 content 的场景。如果只想做粗筛,用 matchesPath。
 */
export function matches(
  rule: Rule,
  input: { file: string; relativeFile?: string; content?: string | undefined },
): boolean {
  if (!matchesPath(rule, input)) return false
  if (rule.match.contentIncludes === undefined) return true
  return matchesContent(rule, input.content)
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
