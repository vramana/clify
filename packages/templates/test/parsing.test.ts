import { describe, expect, test } from "bun:test";
import {
  commandArgs,
  interpolate,
  parseDuration,
  parseMagic,
  parseMemoryMb,
  references,
  RequiredVariableError,
  shellSplit,
} from "../src/index.ts";
import { bareReferenceDefaults } from "../src/interpolate.ts";

const vars: Record<string, string> = { SET: "value", EMPTY: "" };
const lookup = (n: string) => vars[n];

describe("interpolate", () => {
  test.each([
    ["plain", "plain"],
    ["$SET and ${SET}", "value and value"],
    ["${UNSET}", ""],
    ["${UNSET:-dflt}", "dflt"],
    ["${EMPTY:-dflt}", "dflt"],
    ["${EMPTY-dflt}", ""],
    ["${UNSET-dflt}", "dflt"],
    ["${SET:-dflt}", "value"],
    ["${SET:+alt}", "alt"],
    ["${EMPTY:+alt}", ""],
    ["${EMPTY+alt}", "alt"],
    ["${UNSET:-${SET}/x}", "value/x"],
    ["${UNSET:-${ALSO_UNSET:-deep}}", "deep"],
    ["$$SET $${SET}", "$SET ${SET}"],
    ["price: 5$", "price: 5$"],
    ["${not valid}", "${not valid}"],
    ["${UNCLOSED", "${UNCLOSED"],
    ["functions.$SET", "functions.value"],
  ])("%s", (input, expected) => {
    expect(interpolate(input, lookup)).toBe(expected);
  });

  test("required forms fail with the variable name", () => {
    expect(() => interpolate("${UNSET:?}", lookup)).toThrow(RequiredVariableError);
    expect(() => interpolate("${UNSET:?please set it}", lookup)).toThrow("please set it");
    expect(() => interpolate("${EMPTY:?}", lookup)).toThrow("required variable EMPTY is not set");
    expect(interpolate("${EMPTY?}", lookup)).toBe("");
    expect(() => interpolate("${UNSET?UNSET is required}", lookup)).toThrow(
      "UNSET is not set: UNSET is required",
    );
    expect(interpolate("${SET:?}", lookup)).toBe("value");
  });

  test("a required variable's argument is its default, as Coolify pre-fills it", () => {
    expect(interpolate("${UNSET:?UTC}", lookup)).toBe("UTC");
    expect(interpolate("${EMPTY:?${SET}}", lookup)).toBe("value");
  });

  test("references include nested defaults", () => {
    expect(references("${A:-${B}} $C $$D ${E:?x}")).toEqual(["A", "B", "C", "E"]);
  });

  test("bare references take the single default used elsewhere", () => {
    const d = bareReferenceDefaults(
      "a: ${DB-ghost}\nb: ${DB}\nc: ${X:-1} ${X:-2} $X\nd: ${ONLY:-x}\ne: ${R:?} ${R:-y} ${R}",
    );
    expect(d.get("DB")).toBe("ghost");
    expect(d.has("X")).toBe(false);
    expect(d.has("ONLY")).toBe(false);
    expect(d.has("R")).toBe(false);
  });
});

describe("magic variables", () => {
  test.each([
    ["SERVICE_URL_APP", { kind: "url", identifier: "APP" }],
    ["SERVICE_URL_MY_API_8080", { kind: "url", identifier: "MY_API", port: 8080 }],
    [
      "SERVICE_FQDN_AUTHENTIKSERVER_9000",
      { kind: "fqdn", identifier: "AUTHENTIKSERVER", port: 9000 },
    ],
    ["SERVICE_URL_9ROUTER_20128", { kind: "url", identifier: "9ROUTER", port: 20128 }],
    ["SERVICE_PASSWORD_POSTGRES", { kind: "secret", command: "PASSWORD", length: 32 }],
    ["SERVICE_PASSWORD_64_AUTH", { kind: "secret", command: "PASSWORD", length: 64 }],
    [
      "SERVICE_PASSWORDWITHSYMBOLS_X",
      { kind: "secret", command: "PASSWORDWITHSYMBOLS", length: 32 },
    ],
    ["SERVICE_BASE64_64_PLAUSIBLE", { kind: "secret", command: "BASE64", length: 64 }],
    ["SERVICE_BASE64_SECRET", { kind: "secret", command: "BASE64", length: 32 }],
    ["SERVICE_BASE64_64_SESSION_SECRET", { kind: "secret", command: "BASE64", length: 64 }],
    ["SERVICE_REALBASE64_32_TOTP", { kind: "secret", command: "REALBASE64", length: 32 }],
    ["SERVICE_HEX_64_KEY", { kind: "secret", command: "HEX", length: 64 }],
    ["SERVICE_USER_POSTGRES", { kind: "user", lowercase: false }],
    ["SERVICE_LOWERCASEUSER_DB", { kind: "user", lowercase: true }],
    ["SERVICE_SUPABASEANON_KEY", { kind: "supabase", role: "anon" }],
    ["SERVICE_SUPABASESERVICE_KEY", { kind: "supabase", role: "service_role" }],
    ["SERVICE_NAME_DB", { kind: "name", identifier: "DB" }],
  ])("%s", (n, expected) => {
    expect(parseMagic(n)).toEqual(expected as never);
  });

  test("other SERVICE_ names are ordinary variables", () => {
    expect(parseMagic("SERVICE_ROLE_KEY")).toBeNull();
    expect(parseMagic("POSTGRES_PASSWORD")).toBeNull();
  });
});

describe("durations and sizes", () => {
  test.each([
    ["10s", 10],
    ["1m30s", 90],
    ["1h", 3600],
    ["500ms", 1],
    ["2m", 120],
    ["1.5s", 2],
    ["30", 30],
  ])("duration %s", (s, n) => expect(parseDuration(s)).toBe(n));

  test("invalid durations", () => {
    expect(parseDuration("soon")).toBeNull();
    expect(parseDuration("10x")).toBeNull();
  });

  test.each([
    ["512m", 512],
    ["512M", 512],
    ["1g", 1024],
    ["1.5G", 1536],
    ["1GiB", 1024],
    ["256MB", 256],
    ["1073741824", 1024],
  ])("memory %s", (s, n) => expect(parseMemoryMb(s)).toBe(n));
});

describe("commands", () => {
  test("splits like a shell", () => {
    expect(shellSplit(`server --port 80 'a b' "c \\"d\\"" e\\ f`)).toEqual([
      "server",
      "--port",
      "80",
      "a b",
      'c "d"',
      "e f",
    ]);
    expect(shellSplit(`--empty ""`)).toEqual(["--empty", ""]);
  });

  test("keeps sh -c scripts intact", () => {
    expect(commandArgs(`sh -c "sleep 10 && /entrypoint.sh run"`)).toEqual([
      "sh",
      "-c",
      "sleep 10 && /entrypoint.sh run",
    ]);
    expect(commandArgs("bash -c echo hi && true")).toEqual(["bash", "-c", "echo hi && true"]);
    expect(commandArgs(["npm", "start"])).toEqual(["npm", "start"]);
  });
});
