import { expect, test } from "bun:test";
import {
  DiscordWebhook,
  MessageGoneError,
  MessageRejectedError,
  WebhookUnavailableError,
} from "../src/discord/webhook.ts";
import { testClock, testLogger } from "./helpers.ts";

const URL_ = "https://discord.com/api/webhooks/123/secret-token";
const ok = (headers = {}) => Response.json({ id: "77" }, { headers });

function setup(answer: (call: number) => Response | Error, signal?: AbortSignal) {
  const clock = testClock();
  const { log, lines } = testLogger();
  const requests: { method?: string; url: string; body: unknown }[] = [];
  const webhook = new DiscordWebhook(URL_, {
    log,
    signal,
    sleep: clock.sleep,
    now: clock.now,
    fetch: async (url, init) => {
      requests.push({ method: init.method, url, body: init.body && JSON.parse(init.body as string) });
      const result = answer(requests.length);
      if (result instanceof Error) throw result;
      return result;
    },
  });
  return { webhook, clock, requests, lines };
}

test("sends to the right address and returns the message ID", async () => {
  const { webhook, requests } = setup(() => ok());
  expect(await webhook.send({ content: "hi" })).toBe("77");
  expect(requests).toEqual([
    { method: "POST", url: `${URL_}?wait=true&with_components=true`, body: { content: "hi" } },
  ]);
});

test("edits a message and reads how its media loaded", async () => {
  const item = (media: object) => ({ media });
  const { webhook, requests } = setup(() =>
    Response.json({
      id: "77",
      components: [
        {
          type: 17,
          components: [
            { type: 10 },
            {
              type: 12,
              items: [
                item({ width: 1920, height: 1080, loading_state: 2 }),
                item({ width: 0, height: 0, content_type: "", loading_state: 2 }), // As seen on a real failure
                item({ width: null, loading_state: 3 }),
                item({ width: null, loading_state: 1 }),
              ],
            },
          ],
        },
      ],
    }),
  );
  await webhook.edit("77", { a: 1 });
  expect(await webhook.mediaStates("77")).toEqual(["loaded", "failed", "failed", "loading"]);
  expect(requests).toEqual([
    { method: "PATCH", url: `${URL_}/messages/77?with_components=true`, body: { a: 1 } },
    { method: "GET", url: `${URL_}/messages/77`, body: undefined },
  ]);
});

test("429: waits as long as Discord says, any number of times", async () => {
  const { webhook, clock, requests } = setup((call) =>
    call <= 7 ? Response.json({ retry_after: 1.5 }, { status: 429 }) : ok(),
  );
  await webhook.send({});
  expect(requests).toHaveLength(8);
  expect(clock.slept).toEqual(Array(7).fill(1_500));
});

test("429 without JSON uses the Retry-After header", async () => {
  const { webhook, clock } = setup((call) =>
    call === 1 ? new Response("<html>", { status: 429, headers: { "Retry-After": "65" } }) : ok(),
  );
  await webhook.send({});
  expect(clock.slept).toEqual([65_000]);
});

test("waits before the next message once the limit is used up", async () => {
  const { webhook, clock } = setup(() => ok({ "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "2" }));
  await Promise.all([webhook.send({}), webhook.send({})]);
  expect(clock.slept).toEqual([2_000]);
});

test("server and network errors are retried, then reported as unavailable", async () => {
  const works = setup((call) =>
    call === 1 ? new Response("", { status: 503 }) : call === 2 ? new Error("reset") : ok(),
  );
  expect(await works.webhook.send({})).toBe("77");

  const fails = setup(() => new Error(`connect ${URL_}`));
  const error = await fails.webhook.send({}).catch((e) => e);
  expect(error).toBeInstanceOf(WebhookUnavailableError);
  expect(fails.requests).toHaveLength(5);
  expect(String(error) + JSON.stringify(fails.lines)).not.toContain("secret-token");
});

test("a bad message and a deleted webhook are told apart, without retries", async () => {
  const bad = setup(() => Response.json({ message: "Invalid Form Body" }, { status: 400 }));
  await expect(bad.webhook.send({})).rejects.toBeInstanceOf(MessageRejectedError);
  expect(bad.requests).toHaveLength(1);
  const gone = setup(() => Response.json({ message: "Unknown Webhook" }, { status: 404 }));
  await expect(gone.webhook.send({})).rejects.toBeInstanceOf(WebhookUnavailableError);
  expect(gone.requests).toHaveLength(1);
});

test("an unreadable success is still a success", async () => {
  const { webhook, requests } = setup(() => new Response("oops"));
  expect(await webhook.send({})).toBe("");
  expect(requests).toHaveLength(1);
});

test("shutting down stops the wait", async () => {
  const { webhook, requests } = setup(() => ok(), AbortSignal.abort());
  await expect(webhook.send({})).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

test("a deleted message is told apart from a deleted webhook", async () => {
  const notFound = (code: number) => setup(() => Response.json({ message: "Unknown", code }, { status: 404 })).webhook;
  await expect(notFound(10008).edit("1", {})).rejects.toBeInstanceOf(MessageGoneError);
  await expect(notFound(10015).edit("1", {})).rejects.toBeInstanceOf(WebhookUnavailableError);
});
