import { existsSync } from "node:fs"
import { appendFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import type { CommandError } from "./exec.ts"
import { gitIn } from "./git.ts"

const RunRecord = Schema.Struct({
  id: Schema.String,
  started_at: Schema.String,
  issue: Schema.NullOr(Schema.Int),
  branch: Schema.NullOr(Schema.String),
  pr: Schema.NullOr(Schema.Int),
  outcome: Schema.Literals(["merged", "pr_opened", "no_changes", "failed", "aborted_budget", "aborted_timeout"]),
  cost_usd: Schema.Finite,
  duration_s: Schema.Int,
  model: Schema.String,
  summary: Schema.String,
})
export type RunRecord = typeof RunRecord.Type

const RunRecordJson = Schema.fromJsonString(RunRecord)
const toJson = Schema.encodeEffect(RunRecordJson)
const fromLines = Schema.decodeUnknownEffect(Schema.Array(RunRecordJson))

export class RunLogError extends Schema.TaggedError<RunLogError>()("RunLogError", {
  message: Schema.String,
}) {}

export class RunLog extends Context.Service<RunLog, {
  /** Every record so far. Fails on a line it can't read, because the budget depends on all of them. */
  readonly records: Effect.Effect<ReadonlyArray<RunRecord>, RunLogError>
  /** Appends one line to `runs.jsonl`, then commits and pushes it. */
  readonly append: (record: RunRecord) => Effect.Effect<void, CommandError>
}>()("autopilot/RunLog") {}

/** `dir` is Autopilot's own checkout. */
export const runLogLive = (dir: string) => {
  const file = join(dir, "runs.jsonl")
  const git = gitIn(dir)
  const push = git("push", "origin", "HEAD")
  const pull = git("pull", "--rebase", "--autostash").pipe(
    Effect.tapError(() => Effect.ignore(git("rebase", "--abort"))),
  )

  return Layer.succeed(RunLog, {
    records: Effect.gen(function* () {
      if (!existsSync(file)) return []
      const text = yield* Effect.promise(() => readFile(file, "utf8"))
      return yield* fromLines(text.split("\n").filter((line) => line !== ""))
    }).pipe(
      Effect.catchTag("SchemaError", (error) =>
        Effect.fail(new RunLogError({ message: `Can't read runs.jsonl: ${error.message}` }))),
    ),
    append: Effect.fn("RunLog.append")(function* (record) {
      const line = yield* Effect.orDie(toJson(record))
      yield* Effect.promise(() => appendFile(file, `${line}\n`))
      // Name the file, so that nothing else in the checkout is committed.
      yield* git("add", "--", "runs.jsonl")
      yield* git("commit", "--message", `chore: record run ${record.id}`, "--", "runs.jsonl")
      // If this fails, the record is lost on GitHub Actions. Elsewhere the commit stays and the next run pushes it.
      yield* push.pipe(Effect.catch(() => Effect.andThen(pull, push)))
    }),
  })
}
