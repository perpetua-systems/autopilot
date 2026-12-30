import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Effect, Schema } from "effect"

const execFileAsync = promisify(execFile)

export class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {
  message: Schema.String,
}) {}

/** Runs a command without a shell and returns its trimmed stdout. */
export const exec = (command: string, args: ReadonlyArray<string>, cwd?: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const { stdout } = await execFileAsync(command, args, { cwd, signal, maxBuffer: 64 * 1024 * 1024 })
      return stdout.trim()
    },
    catch: (cause) => new CommandError({ message: cause instanceof Error ? cause.message : String(cause) }),
  })
