import { dirname, join } from "node:path";
import { loadTargets, parseEnv } from "./config.ts";
import { LogChannel } from "./discord/log-channel.ts";
import { MediaCheck } from "./discord/media-check.ts";
import { DiscordWebhook } from "./discord/webhook.ts";
import { Downloads } from "./downloads.ts";
import { FacebookSource } from "./facebook/client.ts";
import { createLogger } from "./logger.ts";
import { Poller } from "./poller.ts";
import { Publisher, type Channel } from "./publisher.ts";
import { SanityCheck } from "./sanity.ts";
import { every, groupByInterval, runCycle } from "./scheduler.ts";
import { Store } from "./store.ts";
import { formatDuration, sleep } from "./util.ts";
import { RettiwtSource } from "./x/client.ts";

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const targets = await loadTargets(env.CONFIG_PATH, {
    poll_interval: env.POLL_INTERVAL,
    webhook_url: env.DISCORD_WEBHOOK_URL,
  });

  const stop = new AbortController();
  const { signal } = stop;
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());

  // Problems with the log channel itself are only reported here
  const consoleLog = createLogger({ level: env.LOG_LEVEL });
  const logChannel =
    env.DISCORD_LOG_WEBHOOK_URL === undefined
      ? undefined
      : new LogChannel(new DiscordWebhook(env.DISCORD_LOG_WEBHOOK_URL, { log: consoleLog }), consoleLog);
  const log = logChannel ? createLogger({ level: env.LOG_LEVEL, logChannel }) : consoleLog;

  const store = new Store(env.DATABASE_PATH);
  const sources = { twitter: new RettiwtSource({ log, signal }), facebook: new FacebookSource({ log, signal }) };
  const poller = new Poller({
    sources,
    store,
    log,
    catchup: env.CATCHUP_INTERVAL,
  });
  const downloads = new Downloads({ folder: join(dirname(env.DATABASE_PATH), "tmp"), log, signal });
  await downloads.clear();

  // Targets with the same webhook share one client, because Discord's rate limit is per webhook
  const channels = new Map(
    targets.map(({ webhook_url }): [string, Channel] => {
      const webhook = new DiscordWebhook(webhook_url, { log, signal });
      return [webhook_url, { webhook, mediaCheck: new MediaCheck({ webhook, signal }) }];
    }),
  );
  const publisher = new Publisher({
    store,
    sources,
    channel: (url) => channels.get(url)!,
    downloads,
    log,
    signal,
  });
  const sanity = new SanityCheck({ targets, poller, log, interval: env.SANITY_CHECK_INTERVAL, signal });

  const groups = groupByInterval(targets);
  for (const [interval, group] of groups) {
    log.info({ every: formatDuration(interval), targets: group.map((t) => t.handle) }, "Watching");
  }

  await Promise.all([
    ...[...groups].map(([interval, group]) =>
      every(interval, () => runCycle(group, { poller, publisher, log, signal }), { signal, log }),
    ),
    every(env.SANITY_CHECK_INTERVAL, async () => void (await sanity.run()), { signal, log, startNow: false }),
  ]);

  log.info("Stopping");
  await publisher.idle();
  store.close();
  if (logChannel) await Promise.race([logChannel.flush(), sleep(5_000)]);
}

try {
  await main();
  process.exit(0);
} catch (err) {
  createLogger({ level: "fatal" }).fatal({ err }, "Could not start");
  process.exit(1);
}
