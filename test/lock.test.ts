import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Effect } from "effect"
import { Lock, lockLive } from "../src/lock.ts"

test("the live lock", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "autopilot-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const file = join(tmp, "work", "run.lock")
  const acquire = Effect.gen(function* () {
    return yield* (yield* Lock).acquire
  }).pipe(Effect.provide(lockLive(file)))
  const isHeld = Effect.gen(function* () {
    return yield* (yield* Lock).isHeld
  }).pipe(Effect.provide(lockLive(file)))

  await t.test("looking at a free lock creates nothing", async () => {
    assert.equal(await Effect.runPromise(isHeld), false)
    assert.ok(!existsSync(join(tmp, "work")))
  })

  await t.test("refuses a second holder until the first is done", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        assert.equal(yield* acquire, true)
        assert.equal(yield* Effect.scoped(acquire), false)
        assert.equal(yield* isHeld, true)
      }).pipe(Effect.scoped),
    )
    assert.equal(await Effect.runPromise(isHeld), false)
    assert.equal(await Effect.runPromise(Effect.scoped(acquire)), true)
  })

  await t.test("is free again after its holder is killed", async () => {
    const holder = spawn(process.execPath, ["--input-type=module", "--eval", `
      import { DatabaseSync } from "node:sqlite"
      globalThis.db = new DatabaseSync(${JSON.stringify(file)})
      db.exec("BEGIN EXCLUSIVE")
      console.log("held")
      setInterval(() => {}, 1000)
    `], { stdio: ["ignore", "pipe", "inherit"] })
    await once(holder.stdout, "data")
    assert.equal(await Effect.runPromise(isHeld), true)
    holder.kill("SIGKILL")
    await once(holder, "exit")
    assert.equal(await Effect.runPromise(Effect.scoped(acquire)), true)
  })

  await t.test("fails, instead of looking busy, when the file is unusable", async () => {
    const broken = join(tmp, "not-a-database")
    writeFileSync(broken, "x".repeat(4096))
    await assert.rejects(Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Lock).isHeld
      }).pipe(Effect.provide(lockLive(broken))),
    ))
  })
})
