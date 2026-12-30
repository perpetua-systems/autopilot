import { Context, Effect, Layer, Schema } from "effect"
import { CommandError, exec } from "./exec.ts"

const Issue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
})
export type Issue = typeof Issue.Type

export type PullRequest = { number: number; url: string }

const parseIssues = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Issue)))

export class GitHub extends Context.Service<GitHub, {
  readonly oldestReadyIssue: Effect.Effect<Issue | undefined, CommandError>
  readonly openPr: (pr: { branch: string; title: string; body: string }) => Effect.Effect<PullRequest, CommandError>
}>()("autopilot/GitHub") {}

export const gitHubLive = (repo: string) =>
  Layer.succeed(GitHub, {
    oldestReadyIssue: exec("gh", [
      "issue", "list", "--repo", repo, "--state", "open",
      "--search", "label:ready sort:created-asc", "--limit", "1", "--json", "number,title,body",
    ]).pipe(
      Effect.flatMap(parseIssues),
      Effect.map((issues) => issues[0]),
      Effect.catchTag("SchemaError", (error) => Effect.fail(new CommandError({ message: error.message }))),
    ),
    openPr: ({ branch, title, body }) =>
      exec("gh", [
        "pr", "create", "--repo", repo, "--base", "main", "--head", branch, "--title", title, "--body", body,
      ]).pipe(
        Effect.flatMap((url) => {
          const number = /\/pull\/(\d+)$/.exec(url)?.[1]
          return number === undefined
            ? Effect.fail(new CommandError({ message: `gh pr create did not print a pull request URL: ${url}` }))
            : Effect.succeed({ number: Number(number), url })
        }),
      ),
  })
