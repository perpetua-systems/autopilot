import { Schema } from "effect"

export const Config = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(/^[\w-]+\/[\w.-]+$/)),
  model: Schema.NonEmptyString,
  runCapUsd: Schema.Finite.check(Schema.isGreaterThan(0)),
})
export type Config = typeof Config.Type

export const parseConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(Config))
