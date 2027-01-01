import { Context, Effect, Layer, Schema } from "effect"
import { CommandError, exec } from "./exec.ts"

const Issue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
})
export type Issue = typeof Issue.Type

const ReadyIssue = Schema.Struct({
  ...Issue.fields,
  /** True while an issue that has to be done first is still open. */
  blocked: Schema.Boolean,
})
export type ReadyIssue = typeof ReadyIssue.Type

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
  /** Oldest first. */
  readonly readyIssues: Effect.Effect<ReadonlyArray<ReadyIssue>, CommandError>
  /** Open issues that a run has already had. Their labels mean that a maintainer or Autopilot chose them. */
  readonly takenIssues: Effect.Effect<ReadonlyArray<Issue>, CommandError>
  readonly openIssue: (issue: {
    title: string
    body: string
    /** Whether Autopilot may pick it. */
    ready: boolean
    parent?: number | undefined
    blockedBy?: number | undefined
  }) => Effect.Effect<Issue, CommandError>
  /** The issue's parent, if this is the only sub-issue it is still waiting for. */
  readonly parentToClose: (issue: number) => Effect.Effect<number | undefined, CommandError>
  /** Gives the issue this label and removes Autopilot's other two. */
  readonly setLabel: (issue: number, label: Label) => Effect.Effect<void, CommandError>
  readonly comment: (issue: number, body: string) => Effect.Effect<void, CommandError>
  readonly openPrs: Effect.Effect<ReadonlyArray<OpenPullRequest>, CommandError>
  readonly openPr: (pr: { branch: string; title: string; body: string }) => Effect.Effect<PullRequest, CommandError>
  readonly commentOnPr: (pr: number, body: string) => Effect.Effect<void, CommandError>
  /** Merges the pull request as one commit. Fails if its last commit isn't `commit`. */
  readonly mergePr: (pr: number, commit: string) => Effect.Effect<void, CommandError>
}>()("autopilot/GitHub") {}

export const gitHubLive = (repo: string) =>
  Layer.succeed(GitHub, {
    // The search can lag behind a label change, so check the labels that come back too.
    readyIssues: ghList(ReadyIssue, [
      "issue", "list", "--repo", repo, "--state", "open",
      "--search", "label:ready sort:created-asc", "--limit", "100", "--json", "number,title,body,labels,blockedBy",
      "--jq", 'map(select(any(.labels[]; .name == "ready")) | .blocked = any(.blockedBy.nodes[]; .state == "OPEN"))',
    ]),
    takenIssues: ghList(Issue, [
      "issue", "list", "--repo", repo, "--state", "open",
      "--search", "label:in-progress,failed", "--limit", "1000", "--json", "number,title,body",
    ]),
    openIssue: ({ title, body, ready, parent, blockedBy }) =>
      ghCreate([
        "issue", "create", "--repo", repo, "--title", title, "--body", body,
        ...(ready ? ["--label", "ready"] : []),
        ...(parent === undefined ? [] : ["--parent", String(parent)]),
        ...(blockedBy === undefined ? [] : ["--blocked-by", String(blockedBy)]),
      ]).pipe(Effect.map(({ number }) => ({ number, title, body }))),
    parentToClose: Effect.fn("GitHub.parentToClose")(function* (issue) {
      const view = (number: string | number, field: string, jq: string) =>
        exec("gh", ["issue", "view", String(number), "--repo", repo, "--json", field, "--jq", jq])
      const parent = yield* view(issue, "parent", ".parent.number // empty")
      if (parent === "") return undefined
      const open = yield* view(parent, "subIssues", '[.subIssues.nodes[] | select(.state == "OPEN") | .number] | join(",")')
      return open === String(issue) ? Number(parent) : undefined
    }),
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
    commentOnPr: (pr, body) =>
      Effect.asVoid(exec("gh", ["pr", "comment", String(pr), "--repo", repo, "--body", body])),
    mergePr: (pr, commit) =>
      Effect.asVoid(exec("gh", ["pr", "merge", String(pr), "--repo", repo, "--squash", "--match-head-commit", commit])),
  })
