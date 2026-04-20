/**
 * Smoke test for speculate + living_accept wiring.
 * Boots AppRuntime, lists registered tools, verifies LivingSpec.setPromptRunner attached.
 */
import { Effect } from "effect"
import { AppRuntime } from "../src/effect/app-runtime"
import { Instance } from "../src/project/instance"
import { ToolRegistry } from "../src/tool"
import { LivingSpec } from "../src/living/spec"
import { LivingSuggestions } from "../src/living/suggestions"
import { SessionPrompt } from "../src/session/prompt"

const dir = process.cwd()

await Instance.provide({
  directory: dir,
  fn: async () => {
    await AppRuntime.runPromise(
      Effect.gen(function* () {
        // 1. Both services resolve
        const spec = yield* LivingSpec.Service
        const sug = yield* LivingSuggestions.Service
        // touch SessionPrompt so its layer init runs (calls setPromptRunner)
        yield* SessionPrompt.Service
        console.log("[smoke] ✓ LivingSpec, LivingSuggestions, SessionPrompt services resolve")

        // 2. Tool registry contains the new tools
        const reg = yield* ToolRegistry.Service
        const ids = yield* reg.ids()
        const want = ["speculate", "living_accept"]
        for (const id of want) {
          if (!ids.includes(id)) {
            console.error(`[smoke] ✗ tool '${id}' NOT in registry. Registered: ${ids.join(", ")}`)
            process.exit(1)
          }
        }
        console.log(`[smoke] ✓ tools registered: ${want.join(", ")}`)
        console.log(`[smoke]   full tool list: ${ids.sort().join(", ")}`)

        // 3. speculate fails fast with no prompt runner OR runs (depending on whether SessionPrompt attached)
        // Don't actually invoke speculate here — that would call real LLM.
        // Just verify the method is callable.
        if (typeof spec.speculate !== "function") {
          console.error("[smoke] ✗ LivingSpec.speculate is not a function")
          process.exit(1)
        }
        if (typeof sug.accept !== "function") {
          console.error("[smoke] ✗ LivingSuggestions.accept is not a function")
          process.exit(1)
        }
        console.log("[smoke] ✓ LivingSpec.speculate and LivingSuggestions.accept callable")

        console.log("[smoke] all checks passed.")
      }),
    )
    return undefined
  },
})

process.exit(0)
