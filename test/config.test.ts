import { expect, test } from "bun:test";
import { loadTargets, parseEnv, parseTargets } from "../src/config.ts";

const WEBHOOK = "https://discord.com/api/webhooks/123/secret-token";

test("environment defaults, with empty values treated as unset", () => {
  const env = parseEnv({ DISCORD_WEBHOOK_URL: WEBHOOK, CATCHUP_INTERVAL: "", DISCORD_LOG_WEBHOOK_URL: " " });
  expect(env).toMatchObject({ POLL_INTERVAL: 300_000, SANITY_CHECK_INTERVAL: 3_600_000, LOG_LEVEL: "info" });
  expect(env.WORKAROUND_EMPTY_NOTIFICATIONS).toBe(false);
  expect(env.CATCHUP_INTERVAL).toBeUndefined();
  expect(env.DISCORD_LOG_WEBHOOK_URL).toBeUndefined();
});

test("the workaround for empty notifications can be turned on and off", () => {
  const parse = (value: string) => parseEnv({ DISCORD_WEBHOOK_URL: WEBHOOK, WORKAROUND_EMPTY_NOTIFICATIONS: value });
  expect(parse("true").WORKAROUND_EMPTY_NOTIFICATIONS).toBe(true);
  expect(parse("false").WORKAROUND_EMPTY_NOTIFICATIONS).toBe(false);
  expect(() => parse("maybe")).toThrow("WORKAROUND_EMPTY_NOTIFICATIONS");
});

test("environment errors name the setting but don't reveal the webhook", () => {
  expect(() => parseEnv({})).toThrow("DISCORD_WEBHOOK_URL");
  expect(() => parseEnv({ DISCORD_WEBHOOK_URL: WEBHOOK, POLL_INTERVAL: "5" })).toThrow("POLL_INTERVAL");
  expect(() => parseEnv({ DISCORD_WEBHOOK_URL: WEBHOOK, POLL_INTERVAL: "10s" })).toThrow("out of range");
  try {
    parseEnv({ DISCORD_WEBHOOK_URL: "https://example.com/secret-token" });
    expect.unreachable();
  } catch (error) {
    expect(String(error)).not.toContain("secret-token");
  }
});

test("target defaults", () => {
  expect(parseTargets("targets:\n  - handle: '@Sample'", 300_000)).toEqual([
    {
      handle: "Sample",
      poll_interval: 300_000,
      include_replies: false,
      include_thread_replies: false,
      include_quotes: true,
      include_reposts: false,
      keywords: { include: [], exclude: [] },
    },
  ]);
});

test("target options", () => {
  const [a, b] = parseTargets(
    `
targets:
  - handle: Sample
    poll_interval: 10m
    accent_color: "#1d9bf0"
    keywords:
      include:
        - BREAKING
        - { text: just in, case_sensitive: false, match: start }
  - handle: SampleNews
    accent_color: 0xffad1f
`,
    300_000,
  );
  expect(a).toMatchObject({ poll_interval: 600_000, accent_color: 0x1d9bf0 });
  expect(a!.keywords).toEqual({
    include: [
      { text: "BREAKING", case_sensitive: true, match: "anywhere" },
      { text: "just in", case_sensitive: false, match: "start" },
    ],
    exclude: [],
  });
  expect(b).toMatchObject({ poll_interval: 300_000, accent_color: 0xffad1f });
});

test("config mistakes are reported", async () => {
  const parse = (yaml: string) => () => parseTargets(yaml, 300_000);
  expect(parse("targets: []")).toThrow("targets");
  expect(parse("targets:\n  - handle: a\n    include_reply: true")).toThrow("include_reply");
  expect(parse("targets:\n  - handle: a\n  - handle: A")).toThrow("only be listed once");
  expect(parse("targets:\n  - handle: not a handle")).toThrow("Not a valid X handle");
  await expect(loadTargets("/nonexistent.yaml", 1)).rejects.toThrow("not found");
});

test("the example config and example environment are valid", async () => {
  const targets = await loadTargets(new URL("../config.example.yaml", import.meta.url).pathname, 300_000);
  expect(targets.map((t) => t.handle)).toEqual(["ExampleAccount", "AnotherAccount"]);
  const example = await Bun.file(new URL("../.env.example", import.meta.url)).text();
  const env = Object.fromEntries(
    example
      .split("\n")
      .filter((l) => /^\w+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  expect(parseEnv({ ...env, DISCORD_WEBHOOK_URL: WEBHOOK }).POLL_INTERVAL).toBe(300_000);
});
