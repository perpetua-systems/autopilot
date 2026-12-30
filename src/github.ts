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

const LABELS = ["ready", "in-progress", "failed"] as const
export type Label = typeof LABELS[number]

/** Runs a `gh ... list` command and reads its JSON output. */
const ghList = <A>(item: Schema.Codec<A, unknown>, args: ReadonlyArray<string>) =>
  exec("gh", args).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(item)))),
    Effect.catchTag("SchemaError", (error) => Effect.fail(new CommandError({ message: error.message }))),
  )

/** Runs a `gh ... create` command and reads the URL it prints. */
const ghCreate = (args: ReadonlyArray<string>) =>
  exec("gh", args).pipe(
    Effect.flatMap((url) => {
      const number = /\/(?:pull|issues)\/(\d+)$/.exec(url)?.[1]
      return number === undefined
        ? Effect.fail(new CommandError({ message: `gh ${args[0]} create did not print a URL: ${url}` }))
        : Effect.succeed({ number: Number(number), url })
    }),
  )

export class GitHub extends Context.Service<GitHub, {
  readonly oldestReadyIssue: Effect.Effect<Issue | undefined, CommandError>
  /** Open issues that a run has already had. Their labels mean that a maintainer or Autopilot chose them. */
  readonly takenIssues: Effect.Effect<ReadonlyArray<Issue>, CommandError>
  /** Opens an issue labelled `ready`. */
  readonly openIssue: (issue: { title: string; body: string }) => Effect.Effect<Issue, CommandError>
  /** Gives the issue this label and removes Autopilot's other two. */
  readonly setLabel: (issue: number, label: Label) => Effect.Effect<void, CommandError>
  readonly comment: (issue: number, body: string) => Effect.Effect<void, CommandError>
  readonly openPrs: Effect.Effect<ReadonlyArray<OpenPullRequest>, CommandError>
  readonly openPr: (pr: { branch: string; title: string; body: string }) => Effect.Effect<PullRequest, CommandError>
}>()("autopilot/GitHub") {}

export const gitHubLive = (repo: string) =>
  Layer.succeed(GitHub, {
    // The search can lag behind a label change, so check the labels that come back too.
    oldestReadyIssue: ghList(Issue, [
      "issue", "list", "--repo", repo, "--state", "open",
      "--search", "label:ready sort:created-asc", "--limit", "10", "--json", "number,title,body,labels",
      "--jq", 'map(select(any(.labels[]; .name == "ready")))',
    ]).pipe(Effect.map((issues) => issues[0])),
    takenIssues: ghList(Issue, [
      "issue", "list", "--repo", repo, "--state", "open",
      "--search", "label:in-progress,failed", "--limit", "1000", "--json", "number,title,body",
    ]),
    openIssue: ({ title, body }) =>
      ghCreate(["issue", "create", "--repo", repo, "--title", title, "--body", body, "--label", "ready"]).pipe(
        Effect.map(({ number }) => ({ number, title, body })),
      ),
    setLabel: Effect.fn("GitHub.setLabel")(function* (issue, label) {
      const edit = (...args: ReadonlyArray<string>) =>
        exec("gh", ["issue", "edit", String(issue), "--repo", repo, ...args])
      // In a single call, gh can remove `ready` even when adding the new label fails.
      yield* edit("--add-label", label)
      yield* edit("--remove-label", LABELS.filter((other) => other !== label).join(","))
    }),
    comment: (issue, body) =>
      Effect.asVoid(exec("gh", ["issue", "comment", String(issue), "--repo", repo, "--body", body])),
    openPrs: ghList(OpenPullRequest, [
      "pr", "list", "--repo", repo, "--state", "open", "--limit", "1000",
      "--json", "url,headRefName,isCrossRepository",
    ]),
    openPr: ({ branch, title, body }) =>
      ghCreate([
        "pr", "create", "--repo", repo, "--base", "main", "--head", branch, "--title", title, "--body", body,
      ]),
  })
