/**
 * Team alerts: one JSON POST to a webhook. The body carries both `content` (Discord) and
 * `text` (Slack and most others). Callers build messages from ids, names and error codes
 * only, never from variable values or command output.
 */
import { Effect, Schema } from "effect";
import type { FetchFn } from "./github.ts";

export class AlertError extends Schema.TaggedError<AlertError>()("AlertError", {
  message: Schema.String,
}) {}

/** Discord rejects `content` over 2000 characters. */
const MAX_LENGTH = 1900;

export const alertBody = (message: string): { content: string; text: string } => {
  const content = message.length > MAX_LENGTH ? `${message.slice(0, MAX_LENGTH - 1)}…` : message;
  return { content, text: content };
};

export const validateWebhookUrl = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? null : "alert webhook must use https";
  } catch {
    return "alert webhook is not a valid URL";
  }
};

export const postAlert = (
  fetchFn: FetchFn,
  url: string,
  message: string,
): Effect.Effect<void, AlertError> =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(alertBody(message)),
      });
      // Drain the body so the connection is released in workerd.
      await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    },
    // The URL itself is a credential (Discord and Slack embed a token in it).
    catch: (e) => new AlertError({ message: `alert webhook failed: ${String(e)}` }),
  });
