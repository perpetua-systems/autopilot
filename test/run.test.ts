import assert from "node:assert/strict"
import { test } from "node:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { Agent, AgentError } from "../src/agent.ts"
import { CommandError } from "../src/exec.ts"
import { Git } from "../src/git.ts"
import { GitHub, type Issue } from "../src/github.ts"
import { run } from "../src/run.ts"
import { RunLog, type RunRecord } from "../src/runlog.ts"

const issue: Issue = { number: 12, title: "Add EXPIRE", body: "Support EXPIRE and TTL." }

/** Runs the flow against fakes and returns every side effect in order. */
const runWith = async ({
  dryRun = false,
  ready = [issue],
  changed = true,
  agentFails = false,
  agentHangs = false,
  openPrFails = false,
  recordFails = false,
}) => {
  const records: Array<RunRecord> = []
  const interrupt = new AbortController()
  const calls: Array<string> = []
  const pr: { branch?: string; title?: string; body?: string } = {}
  const agentOptions: { prompt?: string; model?: string; maxBudgetUsd?: number; cwd?: string } = {}
  const call = <A>(name: string, value: A) => Effect.sync(() => (calls.push(name), value))

  const fakes = Layer.mergeAll(
    Layer.succeed(GitHub, {
      oldestReadyIssue: Effect.succeed(ready[0]),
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
      run: (options) => {
        Object.assign(agentOptions, options)
        const ran = call("agent", { summary: "Added EXPIRE and TTL.", costUsd: 2.31 })
        if (agentHangs) {
          setTimeout(() => interrupt.abort(), 20)
          return Effect.andThen(ran, Effect.never)
        }
        return agentFails ? Effect.andThen(ran, Effect.fail(new AgentError({ message: "boom", costUsd: 1.2 }))) : ran
      },
    }),
    Layer.succeed(RunLog, {
      append: (record) => {
        records.push(record)
        const recorded = call("record", undefined)
        return recordFails ? Effect.andThen(recorded, Effect.fail(new CommandError({ message: "no push" }))) : recorded
      },
    }),
  )
  const exit = await Effect.runPromiseExit(
    run({
      config: { repo: "perpetua-systems/perpetua", model: "some-model", runCapUsd: 4 },
      instructions: "Be brief.\n",
      dryRun,
    }).pipe(Effect.provide(fakes)),
    { signal: interrupt.signal },
  )
  const error = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
  return { calls, pr, agentOptions, records, error, ok: Exit.isSuccess(exit) }
}

test("opens a PR for the ready issue", async () => {
  const { calls, pr, agentOptions, records, ok } = await runWith({})
  assert.ok(ok)
  assert.deepEqual(calls, ["checkout", "agent", "commit", "push", "openPr", "release", "record"])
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

test("does nothing without a ready issue", async () => {
  const { calls, ok } = await runWith({ ready: [] })
  assert.ok(ok)
  assert.deepEqual(calls, [])
})

test("opens no PR when the agent changes nothing", async () => {
  const { calls, records, ok } = await runWith({ changed: false })
  assert.ok(ok)
  assert.deepEqual(calls, ["checkout", "agent", "commit", "release", "record"])
  assert.partialDeepStrictEqual(records, [{ outcome: "no_changes", pr: null, cost_usd: 2.31 }])
})

test("fails without publishing, and releases the clone, when the agent fails", async () => {
  const { calls, records, ok } = await runWith({ agentFails: true })
  assert.ok(!ok)
  assert.deepEqual(calls, ["checkout", "agent", "release", "record"])
  assert.partialDeepStrictEqual(records, [{ outcome: "failed", pr: null, cost_usd: 1.2, summary: "AgentError: boom" }])
})

test("keeps the agent's cost when a later step fails", async () => {
  const { records, ok } = await runWith({ openPrFails: true })
  assert.ok(!ok)
  assert.partialDeepStrictEqual(records, [{ outcome: "failed", pr: null, cost_usd: 2.31, summary: "CommandError: no PR" }])
})

test("records an interrupted run", async () => {
  const { calls, records, ok } = await runWith({ agentHangs: true })
  assert.ok(!ok)
  assert.deepEqual(calls, ["checkout", "agent", "release", "record"])
  assert.equal(records[0]!.outcome, "failed")
})

test("fails when the record cannot be saved, without hiding an earlier error", async () => {
  assert.match((await runWith({ recordFails: true })).error, /no push/)
  const { error } = await runWith({ agentFails: true, recordFails: true })
  assert.match(error, /boom/)
  assert.match(error, /no push/)
})

test("a dry run has no side effects", async () => {
  const { calls, ok } = await runWith({ dryRun: true })
  assert.ok(ok)
  assert.deepEqual(calls, [])
})
