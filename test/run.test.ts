import assert from "node:assert/strict"
import { test } from "node:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Agent, AgentError, BudgetError, type PlannedItem, type Review } from "../src/agent.ts"
import { Checks } from "../src/checks.ts"
import { CommandError } from "../src/exec.ts"
import { Git } from "../src/git.ts"
import { GitHub, type Issue, type Label, type OpenPullRequest } from "../src/github.ts"
import { Lock } from "../src/lock.ts"
import { run } from "../src/run.ts"
import { RunLog, type RunRecord } from "../src/runlog.ts"

const issue: Issue = { number: 12, title: "Add EXPIRE", body: "Support EXPIRE and TTL." }

const approved: Review = { summary: "Looks right.", mustFix: [], suggestions: [] }
const rejected: Review = {
  summary: "One bug.",
  mustFix: [{ title: "Overflow", location: "src/lib.rs:3", problem: "It panics:\nno check.", example: "i64::MAX", fix: "Return an error." }],
  suggestions: [{ title: "Rename x", location: "src/lib.rs:1", suggestion: "It says nothing." }],
}
const approvedText = (round: number) => `### Review ${round}: approved

Looks right.

**Checks:** formatting, lint and tests passed

**Must be fixed (0)**

None.

**Suggestions (0)**

None.`

const spent = (cost_usd: number, started_at = new Date().toISOString()): RunRecord => ({
  id: "earlier",
  started_at,
  issue: 1,
  branch: "exp/1-earlier",
  pr: null,
  outcome: "failed",
  cost_usd,
  duration_s: 1,
  model: "some-model",
  summary: "",
})

const openPr = (headRefName: string, isCrossRepository = false): OpenPullRequest => ({
  url: "https://example.test/pull/33",
  headRefName,
  isCrossRepository,
})

/** Runs the flow against fakes and returns every side effect in order. */
const runWith = async ({
  dryRun = false,
  ready = [issue],
  blocked = false,
  parent = undefined as number | undefined,
  changed = true,
  /** One per round. The last one repeats. */
  reviews = [approved] as ReadonlyArray<Review | AgentError>,
  /** One per round, then the checks pass. */
  failedChecks = [] as Array<string>,
  fixChanges = true,
  mergeFails = false,
  agentFails = undefined as AgentError | BudgetError | undefined,
  agentHangs = undefined as "until interrupted" | "until timeout" | undefined,
  openPrFails = false,
  taken = [] as Array<Issue>,
  planned = { title: "Server", body: "Answer clients.", tasks: [{ title: "Add PING", body: "Reply PONG." }] } as PlannedItem | null,
  planFails = undefined as AgentError | BudgetError | undefined,
  planHangs = false,
  openIssueFails = false,
  labelFails = undefined as Label | undefined,
  recordFails = false,
  log = [] as Array<RunRecord>,
  locked = false,
  openPrs = [] as Array<OpenPullRequest>,
}) => {
  const records: Array<RunRecord> = []
  const comments: Array<string> = []
  const prComments: Array<string> = []
  const merged: Array<unknown> = []
  const reviewOptions: Array<{ prompt: string; model: string; effort: string; maxBudgetUsd: number }> = []
  const fixOptions: Array<{ prompt: string; maxBudgetUsd: number }> = []
  const commits: Array<unknown> = []
  const interrupt = new AbortController()
  const calls: Array<string> = []
  const opened: Array<unknown> = []
  const pr: { branch?: string; title?: string; body?: string } = {}
  const planOptions: { prompt?: string; effort?: string; maxBudgetUsd?: number; cwd?: string } = {}
  const agentOptions: { prompt?: string; model?: string; effort?: string; maxBudgetUsd?: number; cwd?: string } = {}
  const call = <A>(name: string, value: A) => Effect.sync(() => (calls.push(name), value))

  const fakes = Layer.mergeAll(
    Layer.succeed(GitHub, {
      readyIssues: Effect.succeed(ready.map((issue) => ({ ...issue, blocked }))),
      parentToClose: () => Effect.succeed(parent),
      takenIssues: Effect.succeed(taken),
      openIssue: (options) => {
        const number = 40 + opened.length
        opened.push(JSON.parse(JSON.stringify(options)))
        const created = call("openIssue", { number, title: options.title, body: options.body })
        return openIssueFails ? Effect.andThen(created, Effect.fail(new CommandError({ message: "no issue" }))) : created
      },
      setLabel: (number, label) => {
        assert.equal(number, ready[0]?.number ?? (planned!.tasks.length > 1 ? 41 : 40))
        const labelled = call(`label ${label}`, undefined)
        return label === labelFails
          ? Effect.andThen(labelled, Effect.fail(new CommandError({ message: "no label" })))
          : labelled
      },
      comment: (number, body) => {
        assert.equal(number, ready[0]?.number ?? 40)
        comments.push(body)
        return call("comment", undefined)
      },
      openPrs: Effect.succeed(openPrs),
      openPr: (options) => {
        Object.assign(pr, options)
        const opened = call("openPr", { number: 34, url: "https://example.test/pull/34" })
        return openPrFails ? Effect.andThen(opened, Effect.fail(new CommandError({ message: "no PR" }))) : opened
      },
      commentOnPr: (number, body) => {
        assert.equal(number, 34)
        prComments.push(body)
        return call("commentOnPr", undefined)
      },
      mergePr: (number, commit) => {
        merged.push([number, commit])
        const done = call("merge", undefined)
        return mergeFails ? Effect.andThen(done, Effect.fail(new CommandError({ message: "no merge" }))) : done
      },
    }),
    Layer.succeed(Git, {
      checkout: () => Effect.acquireRelease(call("checkout", "/work"), () => call("release", undefined)),
      commit: (message, since) => {
        commits.push([message, since])
        return call("commit", since === undefined ? changed : fixChanges)
      },
      push: () => Effect.suspend(() => call("push", `commit-${commits.length}`)),
      diff: Effect.succeed("+fn ttl()"),
    }),
    Layer.succeed(Checks, { run: () => Effect.suspend(() => call("checks", failedChecks.shift())) }),
    Layer.succeed(Agent, {
      plan: ({ onCost, ...options }) => Effect.gen(function* () {
        Object.assign(planOptions, options)
        yield* call("plan", undefined)
        onCost(0.2)
        if (planHangs) {
          setTimeout(() => interrupt.abort(), 20)
          return yield* Effect.never
        }
        onCost(0.3)
        return planFails ? yield* Effect.fail(planFails) : planned
      }),
      review: ({ onCost, cwd, ...options }) => Effect.gen(function* () {
        assert.equal(cwd, "/work")
        const review = reviews[Math.min(reviewOptions.length, reviews.length - 1)]!
        reviewOptions.push(options)
        yield* call("review", undefined)
        onCost(0.25)
        return review instanceof AgentError ? yield* Effect.fail(review) : review
      }),
      run: ({ onCost, ...options }) => Effect.gen(function* () {
        if (options.prompt.includes("# Findings")) {
          fixOptions.push(options)
          yield* call("fix", undefined)
          onCost(0.5)
          return "Fixed the overflow."
        }
        Object.assign(agentOptions, options)
        yield* call("agent", undefined)
        if (agentHangs === undefined) {
          onCost(agentFails ? 1.2 : 2.31)
          return agentFails ? yield* Effect.fail(agentFails) : "Added EXPIRE and TTL."
        }
        if (agentHangs === "until interrupted") setTimeout(() => interrupt.abort(), 20)
        else yield* Effect.forkDetach(Effect.gen(function* () {
          yield* TestClock.adjust("54 minutes")
          yield* call("54 minutes", undefined)
          yield* TestClock.adjust("1 minute")
        }))
        // Like the real agent, it reports its cost while it is being stopped.
        return yield* Effect.onInterrupt(Effect.never, () =>
          Effect.andThen(call("agent stopped", undefined), Effect.sync(() => onCost(3.1))))
      }),
    }),
    Layer.succeed(Lock, {
      acquire: locked
        ? Effect.succeed(false)
        : Effect.acquireRelease(call("lock", true), () => call("unlock", undefined)),
      isHeld: Effect.succeed(locked),
    }),
    Layer.succeed(RunLog, {
      records: Effect.succeed(log),
      append: (record) => {
        records.push(record)
        const recorded = call("record", undefined)
        return recordFails ? Effect.andThen(recorded, Effect.fail(new CommandError({ message: "no push" }))) : recorded
      },
    }),
  )
  const exit = await Effect.runPromiseExit(
    run({
      config: {
        repo: "perpetua-systems/perpetua",
        models: {
          plan: { model: "plan-model", effort: "low" },
          code: { model: "some-model", effort: "medium" },
          review: { model: "review-model", effort: "high" },
        },
        monthlyCapUsd: 500,
        infraMonthlyUsd: 20,
        runCapUsd: 4,
        planCapUsd: 0.5,
        reviewCapUsd: 2,
      },
      instructions: "Be brief.\n",
      planInstructions: "Choose a task.\n",
      reviewInstructions: "Be strict.\n",
      roadmap: "# Roadmap\n\n1. PING\n",
      dryRun,
    }).pipe(Effect.provide(agentHangs === "until timeout" ? Layer.merge(fakes, TestClock.layer()) : fakes)),
    { signal: interrupt.signal },
  )
  const error = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
  return { calls, opened, prComments, merged, reviewOptions, fixOptions, commits, pr, planOptions, agentOptions, records, comments, error, ok: Exit.isSuccess(exit) }
}

test("opens a PR for the ready issue, and merges it once it is approved", async () => {
  const { calls, pr, agentOptions, reviewOptions, prComments, merged, records, ok } = await runWith({})
  assert.ok(ok)
  assert.deepEqual(calls, [
    "lock", "label in-progress", "checkout", "agent", "commit", "push", "openPr",
    "checks", "review", "commentOnPr", "merge", "release", "record", "unlock",
  ])
  assert.deepEqual(reviewOptions, [{
    model: "review-model",
    effort: "high",
    maxBudgetUsd: 2,
    prompt: "Be strict.\n\n# Issue #12: Add EXPIRE\n\nSupport EXPIRE and TTL.\n\n# Change\n\n+fn ttl()",
  }])
  assert.deepEqual(prComments, [approvedText(1)])
  assert.deepEqual(merged, [[34, "commit-1"]])
  assert.match(pr.branch!, /^exp\/12-\d{8}T\d{6}Z$/)
  assert.equal(pr.body, "Closes #12\n\nAdded EXPIRE and TTL.")
  assert.deepEqual(agentOptions, {
    cwd: "/work",
    model: "some-model",
    effort: "medium",
    maxBudgetUsd: 4,
    prompt: "Be brief.\n\n# Issue #12: Add EXPIRE\n\nSupport EXPIRE and TTL.",
  })

  const { id, started_at, branch, duration_s, ...rest } = records[0]!
  assert.match(started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  assert.equal(id, started_at.replace(/[-:]/g, ""))
  assert.equal(branch, `exp/12-${id}`)
  assert.ok(Number.isInteger(duration_s))
  assert.deepEqual(rest, {
    issue: 12,
    pr: 34,
    outcome: "merged",
    cost_usd: 2.56,
    model: "some-model",
    summary: "Added EXPIRE and TTL.",
  })
})

test("plans an issue when none is ready, and works on it", async () => {
  const { calls, pr, planOptions, agentOptions, records, ok } = await runWith({ ready: [], taken: [issue] })
  assert.ok(ok)
  assert.deepEqual(calls, [
    "lock", "checkout", "plan", "openIssue", "release",
    "label in-progress", "checkout", "agent", "commit", "push", "openPr",
    "checks", "review", "commentOnPr", "merge", "release", "record", "unlock",
  ])
  assert.deepEqual(planOptions, {
    cwd: "/work",
    model: "plan-model",
    effort: "low",
    maxBudgetUsd: 0.5,
    prompt: "Choose a task.\n\n# Roadmap\n\n1. PING\n\n# Taken issues\n\n- #12: Add EXPIRE",
  })
  assert.equal(agentOptions.prompt, "Be brief.\n\n# Issue #40: Add PING\n\nReply PONG.")
  assert.match(pr.body!, /^Closes #40\n/)
  assert.equal(records[0]!.branch, `exp/40-${records[0]!.id}`)
  assert.partialDeepStrictEqual(records, [{ issue: 40, outcome: "merged", cost_usd: 2.86, model: "some-model" }])
})

test("opens one issue per task under a parent, each blocked by the one before, and works on the first", async () => {
  const tasks = ["Create the project", "Parse RESP2", "Write RESP2"].map((title) => ({ title, body: `${title}.` }))
  const { opened, records } = await runWith({ ready: [], planned: { title: "Protocol", body: "RESP2.", tasks } })
  assert.deepEqual(opened, [
    { title: "Protocol", body: "RESP2.", ready: false },
    { ...tasks[0], ready: true, parent: 40 },
    { ...tasks[1], ready: true, parent: 40, blockedBy: 41 },
    { ...tasks[2], ready: true, parent: 40, blockedBy: 42 },
  ])
  assert.partialDeepStrictEqual(records, [{ issue: 41, outcome: "merged" }])
})

test("neither plans nor works while every ready issue is blocked", async () => {
  for (const dryRun of [false, true]) {
    const { calls, ok } = await runWith({ blocked: true, dryRun })
    assert.ok(ok)
    assert.ok(!calls.includes("plan") && !calls.includes("agent"))
  }
})

test("closes the parent with the last of its issues", async () => {
  const { pr } = await runWith({ parent: 9 })
  assert.equal(pr.body, "Closes #12\nCloses #9\n\nAdded EXPIRE and TTL.")
})

test("marks a planned issue failed when the agent fails on it", async () => {
  const { calls, records } = await runWith({ ready: [], agentFails: new AgentError({ message: "boom" }) })
  assert.ok(calls.includes("label failed") && calls.includes("comment"))
  assert.partialDeepStrictEqual(records, [{ issue: 40, outcome: "failed", cost_usd: 1.5 }])
})

test("records what planning cost when it ends without an issue", async () => {
  const cases = [
    { options: { planned: null }, outcome: "no_changes", cost_usd: 0.3 },
    { options: { planFails: new AgentError({ message: "boom" }) }, outcome: "failed", cost_usd: 0.3 },
    { options: { planFails: new BudgetError({ message: "over" }) }, outcome: "aborted_budget", cost_usd: 0.3 },
    { options: { planHangs: true }, outcome: "failed", cost_usd: 0.2 },
    { options: { openIssueFails: true }, outcome: "failed", cost_usd: 0.3 },
  ]
  for (const { options, ...expected } of cases) {
    const { calls, records, ok } = await runWith({ ready: [], ...options })
    assert.equal(ok, expected.outcome === "no_changes")
    assert.deepEqual(calls.filter((name) => name !== "openIssue"), ["lock", "checkout", "plan", "release", "record", "unlock"])
    assert.partialDeepStrictEqual(records, [{ issue: null, branch: null, pr: null, model: "plan-model", ...expected }])
  }
})

test("skips while another run is in progress", async () => {
  for (const dryRun of [false, true]) {
    const { calls, ok } = await runWith({ locked: true, dryRun })
    assert.ok(ok)
    assert.deepEqual(calls, [])
  }
})

test("skips while an Autopilot PR is open, but not for anyone else's", async () => {
  const own = await runWith({ openPrs: [openPr("fix-typo"), openPr("exp/11-20261230T000000Z")] })
  assert.ok(own.ok)
  assert.deepEqual(own.calls, ["lock", "unlock"])

  const others = await runWith({ openPrs: [openPr("exp/my-idea"), openPr("exp/11-20261230T000000Z", true)] })
  assert.ok(others.calls.includes("agent"))
})

test("runs while the month stays within the cap, and skips once it might not", async () => {
  // 20 for infrastructure and 6.50 for this run leave 473.50 for earlier runs.
  const within = await runWith({ log: [spent(473), spent(0.5)] })
  assert.ok(within.ok)
  assert.ok(within.calls.includes("agent"))

  const over = await runWith({ log: [spent(473), spent(0.51)] })
  assert.ok(over.ok)
  assert.deepEqual(over.calls, ["lock", "unlock"])
})

test("counts only this month's runs", async () => {
  const { calls } = await runWith({ log: [spent(499, "2001-01-31T23:59:59Z")] })
  assert.ok(calls.includes("agent"))
})

test("opens no PR when the agent changes nothing", async () => {
  const { calls, records, comments, ok } = await runWith({ changed: false })
  assert.ok(ok)
  assert.deepEqual(calls, ["lock", "label in-progress", "checkout", "agent", "commit", "release", "label failed", "comment", "record", "unlock"])
  assert.partialDeepStrictEqual(records, [{ outcome: "no_changes", pr: null, cost_usd: 2.31 }])
  assert.match(comments[0]!, /changed nothing[^]*Added EXPIRE and TTL\.[^]*`ready`/)
})

test("fails without publishing, and releases the clone, when the agent fails", async () => {
  const { calls, records, comments, ok } = await runWith({ agentFails: new AgentError({ message: "boom" }) })
  assert.ok(!ok)
  assert.deepEqual(calls, ["lock", "label in-progress", "checkout", "agent", "release", "label failed", "comment", "record", "unlock"])
  assert.partialDeepStrictEqual(records, [{ outcome: "failed", pr: null, cost_usd: 1.2, summary: "AgentError: boom" }])
  assert.match(comments[0]!, /boom/)
})

test("keeps the agent's cost when a later step fails", async () => {
  const { records, ok } = await runWith({ openPrFails: true })
  assert.ok(!ok)
  assert.partialDeepStrictEqual(records, [{ outcome: "failed", pr: null, cost_usd: 2.31, summary: "CommandError: no PR" }])
})

test("records a budget stop as aborted_budget", async () => {
  const { calls, records, comments, ok } = await runWith({ agentFails: new BudgetError({ message: "over budget" }) })
  assert.ok(!ok)
  assert.ok(calls.includes("label failed") && !calls.includes("commit"))
  assert.partialDeepStrictEqual(records, [{ outcome: "aborted_budget", pr: null, cost_usd: 1.2 }])
  assert.match(comments[0]!, /over budget/)
})

test("stops the agent after 55 minutes, and publishes nothing", async () => {
  const { calls, records, comments, ok } = await runWith({ agentHangs: "until timeout" })
  assert.ok(!ok)
  assert.deepEqual(calls, [
    "lock", "label in-progress", "checkout", "agent", "54 minutes", "agent stopped",
    "release", "label failed", "comment", "record", "unlock",
  ])
  assert.partialDeepStrictEqual(records, [{ outcome: "aborted_timeout", pr: null, cost_usd: 3.1, duration_s: 3300 }])
  assert.match(comments[0]!, /did not finish within 55 minutes/)
})

test("records an interrupted run", async () => {
  const { calls, records, comments, ok } = await runWith({ agentHangs: "until interrupted" })
  assert.ok(!ok)
  assert.deepEqual(calls, ["lock", "label in-progress", "checkout", "agent", "agent stopped", "release", "label failed", "comment", "record", "unlock"])
  assert.partialDeepStrictEqual(records, [{ outcome: "failed", cost_usd: 3.1 }])
  assert.match(comments[0]!, /stopped before it finished/)
})

test("spends nothing when the issue can't be marked", async () => {
  const { calls, records, ok } = await runWith({ labelFails: "in-progress" })
  assert.ok(!ok)
  assert.deepEqual(calls, ["lock", "label in-progress", "label failed", "comment", "record", "unlock"])
  assert.partialDeepStrictEqual(records, [{ outcome: "failed", cost_usd: 0, summary: "CommandError: no label" }])
})

test("keeps the outcome and cost when the issue can't be labelled at the end", async () => {
  const { calls, records, error } = await runWith({ changed: false, labelFails: "failed", recordFails: true })
  assert.match(error, /no label/)
  assert.match(error, /no push/)
  assert.ok(!calls.includes("comment"))
  assert.partialDeepStrictEqual(records, [{ outcome: "no_changes", cost_usd: 2.31 }])
})

test("never marks an issue failed once its PR is open", async () => {
  const { calls, ok } = await runWith({ recordFails: true })
  assert.ok(!ok)
  assert.ok(calls.includes("openPr"))
  assert.ok(!calls.includes("label failed") && !calls.includes("comment"))
})

test("lets the coder fix what the reviewer finds, and merges the fixed commit", async () => {
  const { calls, prComments, reviewOptions, fixOptions, commits, merged, records, ok } = await runWith({ reviews: [rejected, approved] })
  assert.ok(ok)
  assert.deepEqual(calls.slice(calls.indexOf("openPr")), [
    "openPr", "checks", "review", "commentOnPr", "fix", "commentOnPr", "commit", "push",
    "checks", "review", "commentOnPr", "merge", "release", "record", "unlock",
  ])
  const findings = `### Review 1: changes needed

One bug.

**Checks:** formatting, lint and tests passed

**Must be fixed (1)**

1. **Overflow** (\`src/lib.rs:3\`)
   - **Problem:** It panics:
     no check.
   - **Example:** i64::MAX
   - **Fix:** Return an error.

**Suggestions (1)**

1. **Rename x** (\`src/lib.rs:1\`): It says nothing.`
  assert.deepEqual(prComments, [findings, "### Coder\n\nFixed the overflow.", approvedText(2)])
  assert.ok(fixOptions[0]!.prompt.startsWith("Be brief.\n\n# Issue #12: Add EXPIRE\n\n") && fixOptions[0]!.prompt.endsWith(findings))
  assert.ok(reviewOptions[1]!.prompt.includes(`# Earlier review\n\n${findings}\n\n### Coder\n\nFixed the overflow.\n\n# Change`))
  // Each cap covers all calls of that agent.
  assert.equal(fixOptions[0]!.maxBudgetUsd, 4 - 2.31)
  assert.equal(reviewOptions[1]!.maxBudgetUsd, 2 - 0.25)
  assert.match(String(commits[1]), /^Fix review findings \(#12\),origin\/exp\/12-/)
  assert.deepEqual(merged, [[34, "commit-2"]])
  assert.partialDeepStrictEqual(records, [{ outcome: "merged", cost_usd: 3.31 }])
})

test("leaves the PR open when problems are left after five reviews", async () => {
  const { calls, prComments, records, ok } = await runWith({ reviews: [rejected] })
  assert.ok(ok)
  assert.deepEqual([calls.filter((name) => name === "review").length, calls.filter((name) => name === "fix").length], [5, 4])
  assert.ok(!calls.includes("merge") && !calls.includes("label failed"))
  assert.match(prComments.at(-1)!, /didn't merge this: problems are left after 5 reviews/)
  assert.partialDeepStrictEqual(records, [{ outcome: "pr_opened", pr: 34 }])
})

test("leaves the PR open when the coder changes nothing after a review", async () => {
  const { calls, prComments, records } = await runWith({ reviews: [rejected], fixChanges: false })
  assert.ok(!calls.includes("merge"))
  assert.equal(calls.filter((name) => name === "push").length, 1)
  assert.match(prComments.at(-1)!, /coder changed nothing/)
  assert.partialDeepStrictEqual(records, [{ outcome: "pr_opened" }])
})

test("sends failed checks to the coder without paying for a review", async () => {
  const { calls, prComments, fixOptions, reviewOptions, records } = await runWith({ failedChecks: ["cargo test: exit code 101"] })
  assert.deepEqual(calls.slice(calls.indexOf("checks")), [
    "checks", "commentOnPr", "fix", "commentOnPr", "commit", "push", "checks", "review", "commentOnPr", "merge", "release", "record", "unlock",
  ])
  assert.equal(prComments[0], `### Review 1: changes needed

A check failed, so the reviewer hasn't read this version.

**Checks:** failed

\`\`\`\`
cargo test: exit code 101
\`\`\`\`

**Must be fixed (1)**

1. **Make the failed check pass**

**Suggestions (0)**

None.`)
  assert.match(fixOptions[0]!.prompt, /exit code 101/)
  // Nobody has reviewed the change yet, so this is a full review.
  assert.ok(!reviewOptions[0]!.prompt.includes("# Earlier review"))
  assert.partialDeepStrictEqual(records, [{ outcome: "merged" }])
})

test("keeps the PR and says why when reviewing or merging fails", async () => {
  for (const [options, reason] of [
    [{ reviews: [new AgentError({ message: "boom" })] }, /boom/],
    [{ mergeFails: true }, /no merge/],
  ] as const) {
    const { calls, prComments, records, ok } = await runWith({ ...options })
    assert.ok(!ok)
    assert.ok(!calls.includes("label failed") && !calls.includes("comment"))
    assert.match(prComments.at(-1)!, reason)
    assert.partialDeepStrictEqual(records, [{ outcome: "failed", pr: 34, issue: 12 }])
  }
})

test("fails when the record cannot be saved, without hiding an earlier error", async () => {
  assert.match((await runWith({ recordFails: true })).error, /no push/)
  const { calls, error } = await runWith({ agentFails: new AgentError({ message: "boom" }), recordFails: true })
  assert.ok(calls.includes("label failed") && calls.includes("comment"))
  assert.match(error, /boom/)
  assert.match(error, /no push/)
})

test("a dry run has no side effects", async () => {
  for (const ready of [[issue], []]) {
    const { calls, ok } = await runWith({ dryRun: true, ready })
    assert.ok(ok)
    assert.deepEqual(calls, [])
  }
})
