# discord-twitter-bot

Reposts public X (Twitter) accounts to a Discord channel through a webhook. It reads X as a guest using [Rettiwt-API](https://github.com/Rishikant181/Rettiwt-API), so it needs no X account or API key.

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
- **Page limit:** one poll reads at most 10 pages (about 200 posts) per account. If that isn't enough, it logs a warning.
- **Filters:** a post that doesn't pass is saved as skipped. Changing the settings later doesn't send it.
- **Failures:** temporary errors are retried, and rate limits from X and Discord are respected. An account that keeps failing is polled less often, down to once an hour. A post that Discord rejects five times is set aside.
- **Media:** after sending, it checks that Discord could load the photos and videos. If not, it retries, then uses a smaller size, and finally replaces the item with a link.
- **Sanity check:** every `SANITY_CHECK_INTERVAL`, it warns about accounts whose posts can't be fetched. It only makes a request if normal polling hasn't succeeded recently.
- **Logs:** readable text in a terminal, JSON otherwise.

If the bot is killed between Discord accepting a post and the bot recording it, that post is sent twice.

## Known issue: notifications without text

Discord notifications about card messages arrive without any text. This is [a bug in Discord](https://github.com/discord/discord-api-docs/issues/7854). A fix is planned, but has no date.

Until then, `WORKAROUND_EMPTY_NOTIFICATIONS=true` sends each post as plain text and immediately edits it into a card, so that the notification has text. It is off by default, because it takes two requests to Discord per post and the plain text can be visible for a moment. If the edit fails, the text stays and the edit is tried again on the next poll.

## Database

`data/bot.sqlite` holds every fetched post as X returned it (about 6 KB each). Useful columns in `posts`:

| Column | Meaning |
|---|---|
| `raw` | The post as JSON |
| `skip_reason` | Why it wasn't sent, or empty |
| `posted` | How often it was sent |
| `attempts`, `last_error` | Rejections by Discord |

The `drafts` table lists messages that are still plain text and have to become cards. It is normally empty.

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

Tests need neither X nor Discord. `test/fixtures` holds pages in the exact format X returns, with made-up names, text, IDs and links.

| File | Role |
|---|---|
| `src/x/` | Reading X: the client and the post model |
| `src/poller.ts` | Paging, look-back and saving |
| `src/select.ts` | Post types and keyword filters |
| `src/store.ts` | SQLite |
| `src/publisher.ts` | Sending saved posts in order |
| `src/discord/` | Webhook client, card layout and log channel |
| `src/scheduler.ts`, `src/sanity.ts` | Polling groups and the periodic check |

More: [message format](docs/discord-message-format.md), [X scrapers compared](docs/twitter-scrapers-and-sdks.md).
