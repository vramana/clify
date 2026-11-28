import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { alertBody, postAlert, validateWebhookUrl } from "../src/lib/alerts.ts";

describe("alerts", () => {
  test("Discord and Slack compatible body, truncated", () => {
    expect(alertBody("hi")).toEqual({ content: "hi", text: "hi" });
    expect(alertBody("x".repeat(5000)).content.length).toBe(1900);
  });

  test("posts JSON and fails on non-2xx", async () => {
    const seen: unknown[] = [];
    await Effect.runPromise(
      postAlert(
        async (_url, init) => {
          seen.push(JSON.parse(String(init?.body)));
          return new Response("ok");
        },
        "https://hooks.example.com/x",
        "deploy failed",
      ),
    );
    expect(seen).toEqual([{ content: "deploy failed", text: "deploy failed" }]);
    const result = await Effect.runPromise(
      Effect.result(postAlert(async () => new Response("", { status: 500 }), "https://h", "m")),
    );
    expect(result._tag).toBe("Failure");
  });

  test("webhook URL validation", () => {
    expect(validateWebhookUrl("https://discord.com/api/webhooks/1/x")).toBeNull();
    expect(validateWebhookUrl("http://x")).toContain("https");
    expect(validateWebhookUrl("nope")).toContain("valid");
  });
});
