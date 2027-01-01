import { execFile, type ExecFileException } from "node:child_process"
import { promisify } from "node:util"
import { Context, Effect, Layer } from "effect"
import { CommandError } from "./exec.ts"

const execFileAsync = promisify(execFile)

const COMMANDS = [
  ["fmt", "--check"],
  ["clippy", "--locked", "--all-targets", "--", "-D", "warnings"],
  ["test", "--locked"],
]

export class Checks extends Context.Service<Checks, {
  /** Runs the checks in this directory. Returns the output of the first that fails, or undefined if all pass. */
  readonly run: (dir: string) => Effect.Effect<string | undefined, CommandError>
}>()("autopilot/Checks") {}

export const checksLive = Layer.succeed(Checks, {
  run: (dir) =>
    Effect.tryPromise({
      try: async (signal) => {
        for (const args of COMMANDS) {
          try {
            // The time limit is for a test that hangs.
            await execFileAsync("cargo", args, { cwd: dir, signal, timeout: 10 * 60_000, maxBuffer: 64 * 1024 * 1024 })
          } catch (cause) {
            const { code, killed, stdout = "", stderr = "" } = cause as ExecFileException
            if (signal.aborted || (typeof code !== "number" && !killed)) throw cause
            const reason = killed ? "stopped after 10 minutes" : `exit code ${code}`
            // Cargo prints failed tests to stdout and compiler errors to stderr. The end says the most.
            return `cargo ${args.join(" ")}: ${reason}\n\n${`${stderr}\n${stdout}`.trim().slice(-10_000)}`
          }
        }
        return undefined
      },
      catch: (cause) => new CommandError({ message: `cargo failed: ${(cause as Error).message}` }),
    }),
})
