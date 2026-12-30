import assert from "node:assert/strict"
import { test } from "node:test"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { readSummary } from "../src/agent.ts"

async function* messages(results: ReadonlyArray<object>, thrown?: string) {
  yield { type: "system" } as SDKMessage
  for (const result of results) yield { type: "result", ...result } as SDKMessage
  if (thrown !== undefined) throw new Error(thrown)
}

test("returns the final message", async () => {
  assert.equal(await readSummary(messages([{ subtype: "success", is_error: false, result: "Done." }])), "Done.")
})

test("keeps the budget error when the SDK throws after it", async () => {
  const budget = { subtype: "error_max_budget_usd", is_error: true, errors: ["Reached maximum budget"] }
  await assert.rejects(readSummary(messages([budget], "exited with code 1")), /error_max_budget_usd: Reached maximum budget/)
})

test("treats a success that carries an API error as a failure", async () => {
  await assert.rejects(readSummary(messages([{ subtype: "success", is_error: true, result: "API Error: 401" }])), /401/)
})

test("fails when there is no result", async () => {
  await assert.rejects(readSummary(messages([])), /without a result/)
  await assert.rejects(readSummary(messages([], "spawn failed")), /spawn failed/)
})
