import { existsSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Context, Effect, Layer, type Scope } from "effect"

export class Lock extends Context.Service<Lock, {
  /** Holds the lock until the scope closes. Returns false if another run holds it. */
  readonly acquire: Effect.Effect<boolean, never, Scope.Scope>
  /** Looks without taking the lock or creating the file. */
  readonly isHeld: Effect.Effect<boolean>
}>()("autopilot/Lock") {}

const SQLITE_BUSY = 5
const isBusy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (Number(error.errcode) & 0xff) === SQLITE_BUSY

/**
 * The lock is a transaction on an empty SQLite file, because Node has no file locks of its own.
 * The system frees it when the process ends, even after a crash, so it can't go stale.
 */
export const lockLive = (file: string) => {
  const open = Effect.acquireRelease(
    Effect.sync(() => {
      const db = new DatabaseSync(file, { timeout: 1000 })
      try {
        db.exec("BEGIN EXCLUSIVE")
        return db
      } catch (error) {
        db.close()
        if (isBusy(error)) return undefined
        throw error
      }
    }),
    (db) => Effect.sync(() => db?.close()),
  )

  return Layer.succeed(Lock, {
    acquire: Effect.gen(function* () {
      mkdirSync(dirname(file), { recursive: true })
      return (yield* open) !== undefined
    }),
    isHeld: Effect.gen(function* () {
      return existsSync(file) && (yield* open) === undefined
    }).pipe(Effect.scoped),
  })
}
