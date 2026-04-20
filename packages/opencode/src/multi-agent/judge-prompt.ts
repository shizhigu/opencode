/**
 * Pure helpers for the judge-mode criteria evaluator.
 *
 * Splitting prompt rendering + JSON parsing out of `criteria.ts` keeps
 * the LLM-coupled bits unit-testable without touching SessionPrompt.
 * The Criteria service composes these with a `JudgeRunner` (injected by
 * SessionPrompt.layer at startup, see goal-driven.ts setPromptRunner
 * pattern) to produce the final met/reasoning verdict.
 */

const SYSTEM = `You are a code-change acceptance evaluator. You receive a goal, a description of what "done" looks like, and a unified diff. Decide whether the diff satisfies the description in the context of the goal.

Respond with EXACTLY one JSON object, nothing else, no prose, no code fences. Schema:

  { "met": true | false, "reasoning": "<one or two sentences>" }

Rules:
- Be strict. If anything required by the description is missing or wrong, met=false.
- "reasoning" must explain the verdict in concrete terms a developer can act on. If met=false, name the specific gap.
- If the diff is empty, met=false with reasoning "no code changes produced".
- Never wrap the JSON in markdown. Output starts with { and ends with }.`

export interface JudgePromptInput {
  goal: string
  describe: string
  diff: string
}

export interface JudgePrompt {
  /**
   * Conceptually a system prompt — exposed separately so a runner that
   * supports system prompts can use it, but we also include it inline in
   * `combined` for runners that only accept a user message (the common
   * case in opencode where SessionPrompt doesn't take a per-call system
   * override).
   */
  systemPrompt: string
  userPrompt: string
  /** systemPrompt + userPrompt concatenated, suitable for a single text part. */
  combined: string
}

const DIFF_TAIL_LIMIT = 16_000

export function renderJudgePrompt(input: JudgePromptInput): JudgePrompt {
  const truncatedDiff = input.diff.length > DIFF_TAIL_LIMIT
    ? `[diff truncated to last ${DIFF_TAIL_LIMIT} chars of ${input.diff.length}]\n${input.diff.slice(-DIFF_TAIL_LIMIT)}`
    : input.diff

  const userPrompt = [
    `Goal: ${input.goal}`,
    ``,
    `Description of "done":`,
    input.describe,
    ``,
    `Diff:`,
    "```diff",
    truncatedDiff || "(empty diff)",
    "```",
  ].join("\n")

  return {
    systemPrompt: SYSTEM,
    userPrompt,
    combined: SYSTEM + "\n\n---\n\n" + userPrompt,
  }
}

export interface JudgeVerdict {
  met: boolean
  reasoning: string
}

/**
 * Best-effort JSON extraction. The judge LLM is told to emit pure JSON
 * but real models often wrap it in ```json fences or add prose. We try:
 *   1. parse the whole text
 *   2. extract the first {...} block by brace counting
 *   3. give up and report a failed parse (caller treats as met=false)
 */
export function parseJudgeResponse(text: string): { ok: true; verdict: JudgeVerdict } | { ok: false; reason: string } {
  const tryJson = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed !== "object" || parsed === null) return undefined
      const obj = parsed as { met?: unknown; reasoning?: unknown }
      if (typeof obj.met !== "boolean") return undefined
      if (typeof obj.reasoning !== "string") return undefined
      return { met: obj.met, reasoning: obj.reasoning }
    } catch {
      return undefined
    }
  }

  const direct = tryJson(text.trim())
  if (direct) return { ok: true, verdict: direct }

  // Find the first balanced {...} block.
  let start = -1
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "{") {
      if (start === -1) start = i
      depth++
    } else if (ch === "}") {
      depth--
      if (depth === 0 && start !== -1) {
        const block = text.slice(start, i + 1)
        const parsed = tryJson(block)
        if (parsed) return { ok: true, verdict: parsed }
        start = -1
      }
    }
  }
  return {
    ok: false,
    reason: `judge returned non-JSON or invalid schema (${text.slice(0, 200).replace(/\s+/g, " ")}…)`,
  }
}
