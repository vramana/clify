import { Schema } from "effect";

export class TemplateError extends Schema.TaggedError<TemplateError>()("TemplateError", {
  message: Schema.String,
  /** Compose service or template slug the error is about, when known. */
  subject: Schema.optionalKey(Schema.String),
}) {}
