import { z } from "zod";
import type { Source } from "./post.ts";
import { parseDuration } from "./util.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

/** A duration string, limited to a range that is safe for the sources and for timers. */
const duration = (min: number, max = 14 * DAY) =>
  z.string().transform((value, ctx) => {
    try {
      const ms = parseDuration(value);
      if (ms >= min && ms <= max) return ms;
      ctx.issues.push({ code: "custom", input: value, message: `"${value}" is out of range` });
    } catch (error) {
      ctx.issues.push({ code: "custom", input: value, message: (error as Error).message });
    }
    return z.NEVER;
  });

const color = z.union([
  z.int().min(0).max(0xffffff),
  z
    .string()
    .regex(/^#[0-9a-f]{6}$/i, 'Use a colour such as "#1d9bf0"')
    .transform((value) => Number.parseInt(value.slice(1), 16)),
]);

const keyword = z.union([
  z
    .string()
    .trim()
    .min(1)
    .transform((text) => ({ text, case_sensitive: true, match: "anywhere" as const })),
  z.strictObject({
    text: z.string().trim().min(1),
    case_sensitive: z.boolean().default(true),
    match: z.enum(["anywhere", "start"]).default("anywhere"),
  }),
]);

const webhookUrl = z
  .string({ error: "Required" })
  .regex(/^https:\/\/(\w+\.)?discord(app)?\.com\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/, "Not a Discord webhook URL");

/** A blank value is more likely a forgotten one than a wish for the default channel. */
const targetWebhookUrl = z
  .string({ error: "Blank. Enter a Discord webhook URL, or remove the line to use DISCORD_WEBHOOK_URL" })
  .trim()
  .pipe(webhookUrl);

const HANDLES: Record<Source, [RegExp, string]> = {
  twitter: [/^\w{1,15}$/, "Not a valid X handle"],
  facebook: [/^[\w.-]{1,100}$/, "Not a valid Facebook username or ID"],
};
const X_ONLY = ["include_replies", "include_thread_replies"] as const;

const target = z
  .strictObject({
    source: z
      .enum(["twitter", "x", "facebook"])
      .default("twitter")
      .transform((name): Source => (name === "x" ? "twitter" : name)),
    // YAML reads an ID as a number
    handle: z.union([z.string(), z.int().transform(String)]).transform((value) => value.trim().replace(/^@/, "")),
    webhook_url: targetWebhookUrl.optional(),
    attachment_mode: z.enum(["link", "upload"]).optional(),
    // Below a minute there is little to gain and a real chance of being blocked
    poll_interval: duration(MINUTE).optional(),
    accent_color: color.optional(),
    include_replies: z.boolean().optional(),
    include_thread_replies: z.boolean().optional(),
    include_quotes: z.boolean().default(true),
    include_reposts: z.boolean().default(true),
    keywords: z
      .strictObject({
        include: z.array(keyword).default([]),
        exclude: z.array(keyword).default([]),
      })
      .default({ include: [], exclude: [] }),
  })
  .superRefine((value, ctx) => {
    const [pattern, message] = HANDLES[value.source];
    if (!pattern.test(value.handle)) ctx.addIssue({ code: "custom", path: ["handle"], message });
    if (value.source === "twitter") return;
    for (const option of X_ONLY) {
      if (value[option] !== undefined) ctx.addIssue({ code: "custom", path: [option], message: "Only works for X" });
    }
  })
  .transform((value) => ({
    ...value,
    attachment_mode: value.attachment_mode ?? (value.source === "facebook" ? "upload" : "link"),
    include_replies: value.include_replies ?? true,
    include_thread_replies: value.include_thread_replies ?? true,
  }));

const fileSchema = z.strictObject({
  targets: z
    .array(target)
    .min(1)
    .refine(
      (targets) => new Set(targets.map(targetKey)).size === targets.length,
      "Each account can only be listed once",
    ),
});

const envSchema = z.object({
  DISCORD_WEBHOOK_URL: webhookUrl,
  DISCORD_LOG_WEBHOOK_URL: webhookUrl.optional(),
  POLL_INTERVAL: duration(MINUTE).prefault("5m"),
  CATCHUP_INTERVAL: duration(MINUTE).optional(),
  SANITY_CHECK_INTERVAL: duration(MINUTE).prefault("1h"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  CONFIG_PATH: z.string().default("config.yaml"),
  DATABASE_PATH: z.string().default("data/bot.sqlite"),
});

export type Env = z.output<typeof envSchema>;
export type Keyword = z.output<typeof keyword>;
export type Target = Omit<z.output<typeof target>, "poll_interval" | "webhook_url"> & {
  poll_interval: number;
  webhook_url: string;
};
/** Used by targets that don't set their own */
export type TargetDefaults = Pick<Target, "poll_interval" | "webhook_url">;

/** The target's name in the database. Those of X have no prefix, from when it was the only source. */
export function targetKey({ source, handle }: Pick<Target, "source" | "handle">): string {
  return (source === "twitter" ? handle : `${source}:${handle}`).toLowerCase();
}

/** How log lines name a target. */
export const logName = ({ source, handle }: Pick<Target, "source" | "handle">) =>
  source === "twitter" ? { handle } : { handle, source };

function parse<T extends z.ZodType>(schema: T, input: unknown, source: string): z.output<T> {
  const result = schema.safeParse(input);
  // prettifyError names the setting and the problem, never the whole input, so webhook URLs stay out of logs
  if (!result.success) throw new Error(`Invalid ${source}:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export function parseEnv(env: Record<string, string | undefined>): Env {
  // Compose and .env files pass unset variables as empty strings
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value?.trim()));
  return parse(envSchema, present, "environment");
}

export function parseTargets(yaml: string, defaults: TargetDefaults): Target[] {
  const { targets } = parse(fileSchema, Bun.YAML.parse(yaml), "config file");
  return targets.map((t) => ({
    ...t,
    poll_interval: t.poll_interval ?? defaults.poll_interval,
    webhook_url: t.webhook_url ?? defaults.webhook_url,
  }));
}

export async function loadTargets(path: string, defaults: TargetDefaults): Promise<Target[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`Config file not found: ${path}. Copy config.example.yaml to it, or set CONFIG_PATH`);
  }
  return parseTargets(await file.text(), defaults);
}
