import { z } from "zod";
import { parseDuration } from "./util.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

/** A duration string, limited to a range that is safe for X and for timers. */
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

const target = z.strictObject({
  handle: z
    .string()
    .transform((value) => value.trim().replace(/^@/, ""))
    .pipe(z.string().regex(/^\w{1,15}$/, "Not a valid X handle")),
  // Below a minute there is little to gain and a real chance of being blocked by X
  poll_interval: duration(MINUTE).optional(),
  accent_color: color.optional(),
  include_replies: z.boolean().default(false),
  include_thread_replies: z.boolean().default(false),
  include_quotes: z.boolean().default(true),
  include_reposts: z.boolean().default(false),
  keywords: z
    .strictObject({
      include: z.array(keyword).default([]),
      exclude: z.array(keyword).default([]),
    })
    .default({ include: [], exclude: [] }),
});

const fileSchema = z.strictObject({
  targets: z
    .array(target)
    .min(1)
    .refine(
      (targets) => new Set(targets.map((t) => t.handle.toLowerCase())).size === targets.length,
      "Each handle can only be listed once",
    ),
});

const webhookUrl = z
  .string({ error: "Required" })
  .regex(/^https:\/\/(\w+\.)?discord(app)?\.com\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/, "Not a Discord webhook URL");

const envSchema = z.object({
  DISCORD_WEBHOOK_URL: webhookUrl,
  DISCORD_LOG_WEBHOOK_URL: webhookUrl.optional(),
  POLL_INTERVAL: duration(MINUTE).prefault("5m"),
  CATCHUP_INTERVAL: duration(MINUTE).optional(),
  SANITY_CHECK_INTERVAL: duration(MINUTE).prefault("1h"),
  /** Temporary, until Discord fixes https://github.com/discord/discord-api-docs/issues/7854 */
  WORKAROUND_EMPTY_NOTIFICATIONS: z.stringbool().default(false),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  CONFIG_PATH: z.string().default("config.yaml"),
  DATABASE_PATH: z.string().default("data/bot.sqlite"),
});

export type Env = z.output<typeof envSchema>;
export type Keyword = z.output<typeof keyword>;
export type Target = Omit<z.output<typeof target>, "poll_interval"> & { poll_interval: number };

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

export function parseTargets(yaml: string, defaultInterval: number): Target[] {
  const { targets } = parse(fileSchema, Bun.YAML.parse(yaml), "config file");
  return targets.map((t) => ({ ...t, poll_interval: t.poll_interval ?? defaultInterval }));
}

export async function loadTargets(path: string, defaultInterval: number): Promise<Target[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`Config file not found: ${path}. Copy config.example.yaml to it, or set CONFIG_PATH`);
  }
  return parseTargets(await file.text(), defaultInterval);
}
