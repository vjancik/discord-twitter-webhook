import { expect, test } from "bun:test";
import { loadTargets, parseEnv, parseTargets, targetKey } from "../src/config.ts";

const WEBHOOK = "https://discord.com/api/webhooks/123/secret-token";
const OWN_WEBHOOK = "https://discord.com/api/webhooks/456/other-token";
const DEFAULTS = { poll_interval: 300_000, webhook_url: WEBHOOK };

test("environment defaults, with empty values treated as unset", () => {
  const env = parseEnv({ DISCORD_WEBHOOK_URL: WEBHOOK, CATCHUP_INTERVAL: "", DISCORD_LOG_WEBHOOK_URL: " " });
  expect(env).toMatchObject({ POLL_INTERVAL: 300_000, SANITY_CHECK_INTERVAL: 3_600_000, LOG_LEVEL: "info" });
  expect(env.CATCHUP_INTERVAL).toBeUndefined();
  expect(env.DISCORD_LOG_WEBHOOK_URL).toBeUndefined();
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
  expect(parseTargets("targets:\n  - handle: '@Sample'", DEFAULTS)).toEqual([
    {
      source: "twitter",
      handle: "Sample",
      webhook_url: WEBHOOK,
      attachment_mode: "link",
      poll_interval: 300_000,
      include_replies: true,
      include_thread_replies: true,
      include_quotes: true,
      include_reposts: true,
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
    DEFAULTS,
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

test("sources: X by default, Facebook uploads, and each can have its own channel", () => {
  const targets = parseTargets(
    `
targets:
  - { handle: Sample, source: x, webhook_url: "${OWN_WEBHOOK}", attachment_mode: upload }
  - { handle: sample, source: facebook, include_reposts: false }
  - { handle: 100012345678901, source: facebook, attachment_mode: link }
`,
    DEFAULTS,
  );
  expect(targets).toMatchObject([
    { source: "twitter", webhook_url: OWN_WEBHOOK, attachment_mode: "upload" },
    { source: "facebook", webhook_url: WEBHOOK, attachment_mode: "upload", include_reposts: false },
    { source: "facebook", handle: "100012345678901", attachment_mode: "link" },
  ]);
  expect(targets.map(targetKey)).toEqual(["sample", "facebook:sample", "facebook:100012345678901"]);
});

test("a blank webhook_url is an error, so that posts can't end up in the wrong channel", () => {
  for (const blank of ["", " ''", " ' '"]) {
    expect(() => parseTargets(`targets:\n  - handle: a\n    webhook_url:${blank}`, DEFAULTS)).toThrow("webhook_url");
  }
  expect(() => parseTargets("targets:\n  - handle: a\n    webhook_url:", DEFAULTS)).toThrow("Blank");
});

test("config mistakes are reported", async () => {
  const parse = (yaml: string) => () => parseTargets(yaml, DEFAULTS);
  expect(parse("targets: []")).toThrow("targets");
  expect(parse("targets:\n  - handle: a\n    include_reply: true")).toThrow("include_reply");
  expect(parse("targets:\n  - handle: a\n  - handle: A")).toThrow("only be listed once");
  expect(parse("targets:\n  - handle: not a handle")).toThrow("Not a valid X handle");
  expect(parse("targets:\n  - { handle: a.b }")).toThrow("Not a valid X handle");
  expect(parse("targets:\n  - { handle: a b, source: facebook }")).toThrow("Not a valid Facebook username");
  expect(parse("targets:\n  - { handle: a, source: facebook, include_replies: false }")).toThrow("Only works for X");
  await expect(loadTargets("/nonexistent.yaml", DEFAULTS)).rejects.toThrow("not found");
});

test("the example config and example environment are valid", async () => {
  const targets = await loadTargets(new URL("../config.example.yaml", import.meta.url).pathname, DEFAULTS);
  expect(targets.map((t) => t.handle)).toEqual(["ExampleAccount", "AnotherAccount", "ExamplePage"]);
  const example = await Bun.file(new URL("../.env.example", import.meta.url)).text();
  const env = Object.fromEntries(
    example
      .split("\n")
      .filter((l) => /^\w+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  expect(parseEnv({ ...env, DISCORD_WEBHOOK_URL: WEBHOOK }).POLL_INTERVAL).toBe(300_000);
});
