import { Schema } from "effect"

const Usd = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

const ModelSettings = Schema.Struct({
  model: Schema.NonEmptyString,
  effort: Schema.Literals(["low", "medium", "high", "xhigh", "max"]),
})
export type ModelSettings = typeof ModelSettings.Type

export const Config = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(/^[\w-]+\/[\w.-]+$/)),
  /** One per agent. */
  models: Schema.Struct({ plan: ModelSettings, code: ModelSettings, review: ModelSettings }),
  /** Covers Claude and infrastructure. */
  monthlyCapUsd: Usd,
  /** What running Autopilot costs per month besides Claude. */
  infraMonthlyUsd: Usd,
  /** For writing the code and for all fixes after a review. */
  runCapUsd: Schema.Finite.check(Schema.isGreaterThan(0)),
  planCapUsd: Schema.Finite.check(Schema.isGreaterThan(0)),
  /** For all reviews in a run. */
  reviewCapUsd: Schema.Finite.check(Schema.isGreaterThan(0)),
})
export type Config = typeof Config.Type

export const parseConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(Config))
