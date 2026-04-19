/**
 * LivingVerifier:把一组 verifier(typecheck/lint/test/bench)按顺序跑一遍。
 * fast-fail 设计:任何 verifier fail 立即 break,不浪费后续时间。
 */

import { Context, Effect, Layer, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { Log } from "@/util"
import type { VerifierResult } from "./event"

const log = Log.create({ service: "living.verifier" })

export interface VerifierSpec {
  name: string
  /** 待执行的命令(argv style) */
  command: string[]
  /** 工作目录,默认当前 worktree */
  cwd?: string
  /** ms;0 表示不限。默认 60000。 */
  timeoutMs?: number
  /** 输出解析:从 stdout/stderr 抽出一个 metric(可选) */
  metricFromOutput?: (stdout: string, stderr: string) => number | undefined
}

export interface Interface {
  readonly run: (specs: VerifierSpec[]) => Effect.Effect<VerifierResult[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingVerifier") {}

const DEFAULT_TIMEOUT = 60_000

export const layer: Layer.Layer<Service, never, ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const runOne = Effect.fn("LivingVerifier.runOne")(function* (spec: VerifierSpec) {
      const started = Date.now()
      const [argv0, ...args] = spec.command
      if (!argv0) {
        return {
          name: spec.name,
          pass: false,
          log: "verifier command is empty",
          durationMs: 0,
        } satisfies VerifierResult
      }
      const proc = ChildProcess.make(argv0, args, {
        cwd: spec.cwd,
        extendEnv: true,
        stdin: "ignore",
      })
      const exec = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(proc)
          const stdoutTextP = Stream.mkString(Stream.decodeText(handle.stdout))
          const stderrTextP = Stream.mkString(Stream.decodeText(handle.stderr))
          const [stdout, stderr] = yield* Effect.all([stdoutTextP, stderrTextP], { concurrency: 2 })
          const exit = yield* handle.exitCode
          return { exit: exit as number, stdout, stderr }
        }),
      )
      const result = yield* exec
        .pipe(Effect.timeout(`${spec.timeoutMs ?? DEFAULT_TIMEOUT} millis`))
        .pipe(
          Effect.catch((cause) =>
            Effect.succeed({
              exit: -1,
              stdout: "",
              stderr: cause instanceof Error ? cause.message : String(cause),
            }),
          ),
        )
      const elapsed = Date.now() - started
      const pass = result.exit === 0
      const metric = pass && spec.metricFromOutput ? spec.metricFromOutput(result.stdout, result.stderr) : undefined
      log.info("verifier ran", { name: spec.name, pass, exit: result.exit, durationMs: elapsed, metric })
      return {
        name: spec.name,
        pass,
        metric,
        log: [result.stdout, result.stderr].filter(Boolean).join("\n").slice(0, 4000),
        durationMs: elapsed,
      } satisfies VerifierResult
    })

    return Service.of({
      run: Effect.fn("LivingVerifier.run")(function* (specs) {
        const out: VerifierResult[] = []
        for (const spec of specs) {
          const result = yield* runOne(spec)
          out.push(result)
          if (!result.pass) {
            log.info("fast-fail on verifier", { name: spec.name })
            break
          }
        }
        return out
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(CrossSpawnSpawner.defaultLayer))

export * as LivingVerifier from "./verifier"
