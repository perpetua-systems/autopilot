import assert from "node:assert/strict"
import { test } from "node:test"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { readResult } from "../src/agent.ts"

async function* messages(results: ReadonlyArray<object>, thrown?: string) {
  yield { type: "system" } as SDKMessage
  for (const result of results) yield { type: "result", ...result } as SDKMessage
  if (thrown !== undefined) throw new Error(thrown)
}

test("returns the final message and the cost", async () => {
  const success = { subtype: "success", is_error: false, result: "Done.", total_cost_usd: 2.31 }
  assert.deepEqual(await readResult(messages([success])), { summary: "Done.", costUsd: 2.31 })
})

test("keeps the budget error and its cost when the SDK throws after it", async () => {
  const budget = { subtype: "error_max_budget_usd", is_error: true, errors: ["Reached maximum budget"], total_cost_usd: 4.02 }
  await assert.rejects(readResult(messages([budget], "exited with code 1")), {
    message: "error_max_budget_usd: Reached maximum budget",
    costUsd: 4.02,
  })
})

test("keeps the last known cost when a crash reports it as 0", async () => {
  const success = { subtype: "success", is_error: false, result: "Done.", total_cost_usd: 1.5 }
  const crash = { subtype: "error_during_execution", is_error: true, errors: [], total_cost_usd: 0 }
  await assert.rejects(readResult(messages([success, crash])), { costUsd: 1.5 })
})

test("treats a success that carries an API error as a failure", async () => {
  const failed = { subtype: "success", is_error: true, result: "API Error: 401", total_cost_usd: 0.1 }
  await assert.rejects(readResult(messages([failed])), { message: "API Error: 401", costUsd: 0.1 })
})

test("fails when there is no result", async () => {
  await assert.rejects(readResult(messages([])), /without a result/)
  await assert.rejects(readResult(messages([], "spawn failed")), /spawn failed/)
})
