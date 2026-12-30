import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Exit, Layer } from "effect"
import { Agent, AgentError } from "../src/agent.ts"
import { Git } from "../src/git.ts"
import { GitHub, type Issue } from "../src/github.ts"
import { run } from "../src/run.ts"

const issue: Issue = { number: 12, title: "Add EXPIRE", body: "Support EXPIRE and TTL." }

/** Runs the flow against fakes and returns every side effect in order. */
const runWith = async ({ dryRun = false, ready = [issue], changed = true, agentFails = false }) => {
  const calls: Array<string> = []
  const pr: { branch?: string; title?: string; body?: string } = {}
  const agentOptions: { prompt?: string; model?: string; maxBudgetUsd?: number; cwd?: string } = {}
  const call = <A>(name: string, value: A) => Effect.sync(() => (calls.push(name), value))

  const fakes = Layer.mergeAll(
    Layer.succeed(GitHub, {
      oldestReadyIssue: Effect.succeed(ready[0]),
      openPr: (options) => (Object.assign(pr, options), call("openPr", "https://example.test/pull/1")),
    }),
    Layer.succeed(Git, {
      checkout: () => Effect.acquireRelease(call("checkout", "/work"), () => call("release", undefined)),
      commit: () => call("commit", changed),
      push: () => call("push", undefined),
    }),
    Layer.succeed(Agent, {
      run: (options) => {
        Object.assign(agentOptions, options)
        const ran = call("agent", "Added EXPIRE and TTL.")
        return agentFails ? Effect.andThen(ran, Effect.fail(new AgentError({ message: "boom" }))) : ran
      },
    }),
  )
  const exit = await Effect.runPromiseExit(
    run({
      config: { repo: "perpetua-systems/perpetua", model: "some-model", runCapUsd: 4 },
      instructions: "Be brief.\n",
      dryRun,
    }).pipe(Effect.provide(fakes)),
  )
  return { calls, pr, agentOptions, ok: Exit.isSuccess(exit) }
}

test("opens a PR for the ready issue", async () => {
  const { calls, pr, agentOptions, ok } = await runWith({})
  assert.ok(ok)
  assert.deepEqual(calls, ["checkout", "agent", "commit", "push", "openPr", "release"])
  assert.match(pr.branch!, /^exp\/12-\d{8}T\d{6}Z$/)
  assert.equal(pr.body, "Closes #12\n\nAdded EXPIRE and TTL.")
  assert.deepEqual(agentOptions, {
    cwd: "/work",
    model: "some-model",
    maxBudgetUsd: 4,
    prompt: "Be brief.\n\n# Issue #12: Add EXPIRE\n\nSupport EXPIRE and TTL.",
  })
})

test("does nothing without a ready issue", async () => {
  const { calls, ok } = await runWith({ ready: [] })
  assert.ok(ok)
  assert.deepEqual(calls, [])
})

test("opens no PR when the agent changes nothing", async () => {
  const { calls, ok } = await runWith({ changed: false })
  assert.ok(ok)
  assert.deepEqual(calls, ["checkout", "agent", "commit", "release"])
})

test("fails without publishing, and releases the clone, when the agent fails", async () => {
  const { calls, ok } = await runWith({ agentFails: true })
  assert.ok(!ok)
  assert.deepEqual(calls, ["checkout", "agent", "release"])
})

test("a dry run has no side effects", async () => {
  const { calls, ok } = await runWith({ dryRun: true })
  assert.ok(ok)
  assert.deepEqual(calls, [])
})
