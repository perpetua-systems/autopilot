import assert from "node:assert/strict"
import { test } from "node:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Agent, AgentError, BudgetError, type PlannedItem } from "../src/agent.ts"
import { CommandError } from "../src/exec.ts"
import { Git } from "../src/git.ts"
import { GitHub, type Issue, type Label, type OpenPullRequest } from "../src/github.ts"
import { Lock } from "../src/lock.ts"
import { run } from "../src/run.ts"
import { RunLog, type RunRecord } from "../src/runlog.ts"

const issue: Issue = { number: 12, title: "Add EXPIRE", body: "Support EXPIRE and TTL." }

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
  const interrupt = new AbortController()
  const calls: Array<string> = []
  const opened: Array<unknown> = []
  const pr: { branch?: string; title?: string; body?: string } = {}
  const planOptions: { prompt?: string; maxBudgetUsd?: number; cwd?: string } = {}
  const agentOptions: { prompt?: string; model?: string; maxBudgetUsd?: number; cwd?: string } = {}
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
    }),
    Layer.succeed(Git, {
      checkout: () => Effect.acquireRelease(call("checkout", "/work"), () => call("release", undefined)),
      commit: () => call("commit", changed),
      push: () => call("push", undefined),
    }),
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
      run: ({ onCost, ...options }) => Effect.gen(function* () {
        Object.assign(agentOptions, options)
        yield* call("agent", undefined)
        if (agentHangs === undefined) {
          onCost(agentFails ? 1.2 : 2.31)
          return agentFails ? yield* Effect.fail(agentFails) : "Added EXPIRE and TTL."
        }
        if (agentHangs === "until interrupted") setTimeout(() => interrupt.abort(), 20)
        else yield* Effect.forkDetach(Effect.gen(function* () {
          yield* TestClock.adjust("44 minutes")
          yield* call("44 minutes", undefined)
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
        model: "some-model",
        planModel: "plan-model",
        monthlyCapUsd: 500,
        infraMonthlyUsd: 20,
        runCapUsd: 4,
        planCapUsd: 0.5,
      },
      instructions: "Be brief.\n",
      planInstructions: "Choose a task.\n",
      roadmap: "# Roadmap\n\n1. PING\n",
      dryRun,
    }).pipe(Effect.provide(agentHangs === "until timeout" ? Layer.merge(fakes, TestClock.layer()) : fakes)),
    { signal: interrupt.signal },
  )
  const error = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
  return { calls, opened, pr, planOptions, agentOptions, records, comments, error, ok: Exit.isSuccess(exit) }
}

test("opens a PR for the ready issue", async () => {
  const { calls, pr, agentOptions, records, ok } = await runWith({})
  assert.ok(ok)
  assert.deepEqual(calls, ["lock", "label in-progress", "checkout", "agent", "commit", "push", "openPr", "release", "record", "unlock"])
  assert.match(pr.branch!, /^exp\/12-\d{8}T\d{6}Z$/)
  assert.equal(pr.body, "Closes #12\n\nAdded EXPIRE and TTL.")
  assert.deepEqual(agentOptions, {
    cwd: "/work",
    model: "some-model",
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
    outcome: "pr_opened",
    cost_usd: 2.31,
    model: "some-model",
    summary: "Added EXPIRE and TTL.",
  })
})

test("plans an issue when none is ready, and works on it", async () => {
  const { calls, pr, planOptions, agentOptions, records, ok } = await runWith({ ready: [], taken: [issue] })
  assert.ok(ok)
  assert.deepEqual(calls, [
    "lock", "checkout", "plan", "openIssue", "release",
    "label in-progress", "checkout", "agent", "commit", "push", "openPr", "release", "record", "unlock",
  ])
  assert.deepEqual(planOptions, {
    cwd: "/work",
    model: "plan-model",
    maxBudgetUsd: 0.5,
    prompt: "Choose a task.\n\n# Roadmap\n\n1. PING\n\n# Taken issues\n\n- #12: Add EXPIRE",
  })
  assert.equal(agentOptions.prompt, "Be brief.\n\n# Issue #40: Add PING\n\nReply PONG.")
  assert.match(pr.body!, /^Closes #40\n/)
  assert.equal(records[0]!.branch, `exp/40-${records[0]!.id}`)
  assert.partialDeepStrictEqual(records, [{ issue: 40, outcome: "pr_opened", cost_usd: 2.61, model: "some-model" }])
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
  assert.partialDeepStrictEqual(records, [{ issue: 41, outcome: "pr_opened" }])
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
  // 20 for infrastructure and 4.50 for this run leave 475.50 for earlier runs.
  const within = await runWith({ log: [spent(475), spent(0.5)] })
  assert.ok(within.ok)
  assert.ok(within.calls.includes("agent"))

  const over = await runWith({ log: [spent(475), spent(0.51)] })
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

test("stops the agent after 45 minutes, and publishes nothing", async () => {
  const { calls, records, comments, ok } = await runWith({ agentHangs: "until timeout" })
  assert.ok(!ok)
  assert.deepEqual(calls, [
    "lock", "label in-progress", "checkout", "agent", "44 minutes", "agent stopped",
    "release", "label failed", "comment", "record", "unlock",
  ])
  assert.partialDeepStrictEqual(records, [{ outcome: "aborted_timeout", pr: null, cost_usd: 3.1, duration_s: 2700 }])
  assert.match(comments[0]!, /did not finish within 45 minutes/)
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
