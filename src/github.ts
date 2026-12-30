import { Context, Effect, Layer, Schema } from "effect"
import { CommandError, exec } from "./exec.ts"

const Issue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
})
export type Issue = typeof Issue.Type

const OpenPullRequest = Schema.Struct({
  url: Schema.String,
  headRefName: Schema.String,
  /** True when the branch is on a fork. */
  isCrossRepository: Schema.Boolean,
})
export type OpenPullRequest = typeof OpenPullRequest.Type

export type PullRequest = { number: number; url: string }

/** Runs a `gh ... list` command and reads its JSON output. */
const ghList = <A>(item: Schema.Codec<A, unknown>, args: ReadonlyArray<string>) =>
  exec("gh", args).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(item)))),
    Effect.catchTag("SchemaError", (error) => Effect.fail(new CommandError({ message: error.message }))),
  )

export class GitHub extends Context.Service<GitHub, {
  readonly oldestReadyIssue: Effect.Effect<Issue | undefined, CommandError>
  readonly openPrs: Effect.Effect<ReadonlyArray<OpenPullRequest>, CommandError>
  readonly openPr: (pr: { branch: string; title: string; body: string }) => Effect.Effect<PullRequest, CommandError>
}>()("autopilot/GitHub") {}

export const gitHubLive = (repo: string) =>
  Layer.succeed(GitHub, {
    oldestReadyIssue: ghList(Issue, [
      "issue", "list", "--repo", repo, "--state", "open",
      "--search", "label:ready sort:created-asc", "--limit", "1", "--json", "number,title,body",
    ]).pipe(Effect.map((issues) => issues[0])),
    openPrs: ghList(OpenPullRequest, [
      "pr", "list", "--repo", repo, "--state", "open", "--limit", "1000",
      "--json", "url,headRefName,isCrossRepository",
    ]),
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
