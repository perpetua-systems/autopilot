import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import type { CommandError } from "./exec.ts"
import { gitIn } from "./git.ts"

const RunRecord = Schema.Struct({
  id: Schema.String,
  started_at: Schema.String,
  issue: Schema.Int,
  branch: Schema.String,
  pr: Schema.NullOr(Schema.Int),
  outcome: Schema.Literals(["pr_opened", "no_changes", "failed"]),
  cost_usd: Schema.Finite,
  duration_s: Schema.Int,
  model: Schema.String,
  summary: Schema.String,
})
export type RunRecord = typeof RunRecord.Type

const toJson = Schema.encodeEffect(Schema.fromJsonString(RunRecord))

export class RunLog extends Context.Service<RunLog, {
  /** Appends one line to `runs.jsonl`, then commits and pushes it. */
  readonly append: (record: RunRecord) => Effect.Effect<void, CommandError>
}>()("autopilot/RunLog") {}

/** `dir` is Autopilot's own checkout. */
export const runLogLive = (dir: string) => {
  const git = gitIn(dir)
  const push = git("push", "origin", "HEAD")
  const pull = git("pull", "--rebase", "--autostash").pipe(
    Effect.tapError(() => Effect.ignore(git("rebase", "--abort"))),
  )

  return Layer.succeed(RunLog, {
    append: Effect.fn("RunLog.append")(function* (record) {
      const line = yield* Effect.orDie(toJson(record))
      yield* Effect.promise(() => appendFile(join(dir, "runs.jsonl"), `${line}\n`))
      // Name the file, so that nothing else in the checkout is committed.
      yield* git("add", "--", "runs.jsonl")
      yield* git("commit", "--message", `Record run ${record.id}`, "--", "runs.jsonl")
      // If this fails, the commit stays and the next run pushes it.
      yield* push.pipe(Effect.catch(() => Effect.andThen(pull, push)))
    }),
  })
}
