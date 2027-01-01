#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { Cause, Effect, Exit, Layer } from "effect"
import { agentLive } from "./agent.ts"
import { checksLive } from "./checks.ts"
import { parseConfig } from "./config.ts"
import { gitLive } from "./git.ts"
import { gitHubLive } from "./github.ts"
import { lockLive } from "./lock.ts"
import { run } from "./run.ts"
import { runLogLive } from "./runlog.ts"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "dry-run": { type: "boolean", default: false } },
})
if (positionals.length !== 1 || positionals[0] !== "run") {
  console.error("Usage: autopilot run [--dry-run]")
  process.exit(2)
}

// A timer starts this from any directory, so paths are relative to this file.
const root = join(import.meta.dirname, "..")
const read = (path: string) => Effect.promise(() => readFile(join(root, path), "utf8"))

const program = Effect.gen(function* () {
  const config = yield* parseConfig(yield* read("autopilot.config.json"))
  const instructions = yield* read("prompts/agent.md")
  const planInstructions = yield* read("prompts/plan.md")
  const reviewInstructions = yield* read("prompts/review.md")
  const roadmap = yield* read("ROADMAP.md")
  yield* run({ config, instructions, planInstructions, reviewInstructions, roadmap, dryRun: values["dry-run"] }).pipe(
    Effect.provide(Layer.mergeAll(
      gitHubLive(config.repo),
      gitLive({ remote: `https://github.com/${config.repo}.git`, dir: join(root, "work", config.repo) }),
      agentLive,
      checksLive,
      runLogLive(root),
      lockLive(join(root, "work", "run.lock")),
    )),
  )
})

// Interrupt on a signal, so that scoped resources are released.
const interrupt = new AbortController()
process.once("SIGINT", () => interrupt.abort())
process.once("SIGTERM", () => interrupt.abort())

const exit = await Effect.runPromiseExit(program, { signal: interrupt.signal })
if (Exit.isFailure(exit)) {
  console.error(Cause.pretty(exit.cause))
  process.exitCode = 1
}
