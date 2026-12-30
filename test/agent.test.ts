import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { Cause, Effect, Exit } from "effect"
import { Agent, agentLive, readResult } from "../src/agent.ts"

async function* messages(results: ReadonlyArray<object>, thrown?: string) {
  yield { type: "system" } as SDKMessage
  for (const result of results) yield { type: "result", ...result } as SDKMessage
  if (thrown !== undefined) throw new Error(thrown)
}

/** Reads the messages and returns the outcome with the last cost reported. */
const read = async (results: ReadonlyArray<object>, thrown?: string) => {
  let costUsd = 0
  const [settled] = await Promise.allSettled([readResult(messages(results, thrown), (usd) => (costUsd = usd))])
  return settled.status === "fulfilled"
    ? { summary: settled.value, costUsd }
    : { error: String(settled.reason), costUsd }
}

test("returns the final message and the cost", async () => {
  const success = { subtype: "success", is_error: false, result: "Done.", total_cost_usd: 2.31 }
  assert.deepEqual(await read([success]), { summary: "Done.", costUsd: 2.31 })
})

test("keeps the budget error and its cost when the SDK throws after it", async () => {
  const budget = { subtype: "error_max_budget_usd", is_error: true, errors: ["Reached maximum budget"], total_cost_usd: 4.02 }
  assert.deepEqual(await read([budget], "exited with code 1"), {
    error: "BudgetError: error_max_budget_usd: Reached maximum budget",
    costUsd: 4.02,
  })
})

test("keeps the last known cost when a crash reports it as 0", async () => {
  const success = { subtype: "success", is_error: false, result: "Done.", total_cost_usd: 1.5 }
  const crash = { subtype: "error_during_execution", is_error: true, errors: [], total_cost_usd: 0 }
  assert.deepEqual(await read([success, crash]), { error: "AgentError: error_during_execution", costUsd: 1.5 })
})

test("treats a success that carries an API error as a failure", async () => {
  const failed = { subtype: "success", is_error: true, result: "API Error: 401", total_cost_usd: 0.1 }
  assert.deepEqual(await read([failed]), { error: "AgentError: API Error: 401", costUsd: 0.1 })
})

test("fails when there is no result", async () => {
  assert.match((await read([])).error!, /without a result/)
  assert.match((await read([], "spawn failed")).error!, /spawn failed/)
})

/** One streamed API response that asks for a shell command. */
const toolCall = [
  { type: "message_start", message: {
    id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-6", content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 10_000, output_tokens: 1 },
  } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"true"}' } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1000 } },
  { type: "message_stop" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

test("the live agent reports its cost when it is stopped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "autopilot-agent-"))
  const stop = new AbortController()
  // Answers the first request, then stops the agent while it waits for an answer to the second.
  const server = createServer(async (request, response) => {
    const body = (await request.toArray()).join("")
    if (!request.url!.startsWith("/v1/messages")) return response.end("{}")
    if (body.includes('"tool_result"')) return stop.abort()
    response.writeHead(200, { "content-type": "text/event-stream" }).end(toolCall)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  // So that this can't reach the real API, whatever the machine is set up for.
  for (const name of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE)/.test(name)) delete process.env[name]
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.ANTHROPIC_API_KEY = "sk-test-not-real"
  process.env.CLAUDE_CONFIG_DIR = join(dir, "config")

  let costUsd = 0
  try {
    const exit = await Effect.runPromiseExit(
      Agent.pipe(
        Effect.flatMap((agent) => agent.run({
          cwd: dir,
          prompt: "Go.",
          model: "claude-sonnet-5-6",
          maxBudgetUsd: 4,
          onCost: (usd) => (costUsd = usd),
        })),
        Effect.provide(agentLive),
      ),
      { signal: stop.signal },
    )
    assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
    assert.ok(costUsd > 0)
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(dir, { recursive: true })
  }
})
