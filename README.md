# discord-twitter-bot

Reposts public X (Twitter) accounts and Facebook pages or profiles to Discord channels through webhooks. It reads both as a visitor, so it needs no accounts or API keys: X through [Rettiwt-API](https://github.com/Rishikant181/Rettiwt-API), Facebook the way its own website does.

## Setup

1. Copy `.env.example` to `.env` and set `DISCORD_WEBHOOK_URL`. `DISCORD_LOG_WEBHOOK_URL` is optional and receives warnings and errors.
2. Copy [config.example.yaml](config.example.yaml) to `config.yaml` and list the accounts there. The options are explained in the file. To use another name or folder, set `CONFIG_PATH` in `.env`.
3. Start it with Docker or directly with Bun 1.5:

```sh
bun run docker:up     # build and start in the background
bun run docker:logs
bun run docker:down

bun install
bun run start         # or: bun run dev, which restarts on code changes
```

The container runs as user 1000. If your user has another ID, set `PUID` and `PGID` in `.env`, so that it can write to `./data`.

## How it works

- **Polling:** accounts with the same interval are checked together. Their new posts are then sent as one batch, oldest first.
- **On start:** it reads back to the last saved post, or one polling interval on the very first run. `CATCHUP_INTERVAL` replaces that with a fixed look-back time. Posts already sent are never sent again.
- **Page limit:** one poll reads at most about 200 posts from X (10 pages) or 90 from Facebook (30 pages) per account. If that isn't enough, it logs a warning.
- **Channels:** posts go to `DISCORD_WEBHOOK_URL`, or to the `webhook_url` of their account. If one channel can't be reached, the others carry on.
- **Filters:** a post that doesn't pass is saved as skipped. Changing the settings later doesn't send it.
- **Failures:** temporary errors are retried, and rate limits are respected. An account that keeps failing is polled less often, down to once an hour. A post that Discord rejects five times is set aside.
- **Long posts:** split across several cards. If Discord fails in between, the bot continues with the next card.
- **Media as links** (`attachment_mode: link`): after sending, it checks that Discord could load the photos and videos. If not, it retries, then uses a smaller size, and finally replaces the item with a link.
- **Media as uploads** (`attachment_mode: upload`): files are downloaded to `data/tmp`, attached, and deleted. If they are too large for the channel, it tries smaller versions of the videos. If that fails too, it links the media instead and logs a warning.
- **Sanity check:** every `SANITY_CHECK_INTERVAL`, it warns about accounts whose posts can't be fetched. It only makes a request if normal polling hasn't succeeded recently.
- **Logs:** readable text in a terminal, JSON otherwise.

If the bot is killed between Discord accepting a post and the bot recording it, that post is sent twice. The same goes for the cards of a split post. A normal stop finishes the current post first.

### Facebook

- **What visitors see varies.** A post can be missing from the timeline for a while, so posts that show up to a day late are still sent.
- **Photos:** the timeline only has a reduced size of most photos. The full size takes one extra request per photo, made right before sending.
- **`doc_id`:** posts are requested with a query number that Facebook retires now and then. When that happens, the bot takes the current one from [RSSHub's code](https://github.com/DIYgod/RSSHub/blob/master/lib/routes/facebook/page.ts) and keeps it until the next restart. If that doesn't work, it logs an error, and [doc-id.ts](src/facebook/doc-id.ts) or the variables in [client.ts](src/facebook/client.ts) need a manual update.
- **Shares with a comment** are shown like quote posts on X. None was available for testing, so each one logs a warning with a link to the message, asking for a check. Once the layout is confirmed, remove `#askForReview` from [publisher.ts](src/publisher.ts).

## Database

`data/bot.sqlite` holds every fetched post as its source returned it (about 6 KB each from X, 10 KB from Facebook, where tracking data is left out). IDs and targets from Facebook start with `facebook:`. Useful columns in `posts`:

| Column | Meaning |
|---|---|
| `raw` | The post as JSON |
| `skip_reason` | Why it wasn't sent, or empty |
| `posted` | How often it was sent |
| `attempts`, `last_error` | Rejections by Discord |

To send a post again, on the next poll:

```sql
UPDATE posts SET posted = 0, attempts = 0, skip_reason = NULL WHERE id = '1234567890123456789';
```

## Development

```sh
bun run check    # types, lint and tests
bun run format
```

`bun install` turns on a pre-commit hook that formats the staged files and runs `bun run check`. To skip it once, use `git commit --no-verify`.

Tests need no network. `test/fixtures` holds posts in the exact format the sources return, with made-up names, text, IDs and links.

| File | Role |
|---|---|
| `src/post.ts` | The post model, and what a source has to provide |
| `src/x/`, `src/facebook/` | The sources: clients and parsing |
| `src/poller.ts` | Paging, look-back and saving |
| `src/select.ts` | Post types and keyword filters |
| `src/store.ts` | SQLite |
| `src/publisher.ts` | Sending saved posts in order |
| `src/downloads.ts` | Temporary copies of media to upload |
| `src/discord/` | Webhook client, card layout, splitting and log channel |
| `src/scheduler.ts`, `src/sanity.ts` | Polling groups and the periodic check |

More: [message format](docs/discord-message-format.md), [X scrapers compared](docs/twitter-scrapers-and-sdks.md).
