import { Schema } from "effect";

export class ConfigIssue extends Schema.Class<ConfigIssue>("@clify/config/ConfigIssue")({
  /** JSON path, e.g. "resources.api.basic_auth". */
  path: Schema.String,
  message: Schema.String,
}) {}

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  issues: Schema.Array(ConfigIssue),
}) {}

export class NotImplemented extends Schema.TaggedError<NotImplemented>()("NotImplemented", {
  what: Schema.String,
}) {}
