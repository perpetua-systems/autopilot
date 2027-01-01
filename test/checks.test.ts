import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Effect } from "effect"
import { Checks, checksLive } from "../src/checks.ts"

// Needs cargo.
test("the live checks return the output of the first that fails", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-checks-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const check = async (code: string) => {
    writeFileSync(join(dir, "src", "lib.rs"), code)
    return await Effect.runPromise(Checks.pipe(Effect.flatMap((checks) => checks.run(dir)), Effect.provide(checksLive)))
  }
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2024"\n')
  writeFileSync(join(dir, "Cargo.lock"), 'version = 4\n\n[[package]]\nname = "x"\nversion = "0.1.0"\n')

  assert.match((await check("pub  fn a() {}\n"))!, /^cargo fmt --check: exit code 1/)
  assert.match((await check("fn unused() {}\n"))!, /^cargo clippy [^]*never used/)
  assert.match((await check('#[test]\nfn t() {\n    assert_eq!(1, 2, "the reason");\n}\n'))!, /^cargo test [^]*the reason/)
  assert.equal(await check("pub fn a() {}\n"), undefined)
})
