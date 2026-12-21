# Unofficial Twitter/X scrapers and SDKs

**Last checked: 2026-12-21.** This goes stale quickly; see [Re-checking](#re-checking) and add to the [log](#log).

Status key: **tested** = we ran it, **reported** = taken from the project's docs or issues.
Nothing has been tested with a logged-in account yet.

## Busy accounts

**Busy organisation accounts can be read live without an account.** Tested 2026-12-21, 19:30 UTC, guest mode, on two main accounts (A and B, about 70 to 100 posts a day) and six related ones:

| Accounts | Guest timeline | Newest post when tested |
|---|---|---|
| A and B | live | about 2 min old |
| Three other brand accounts | live | 29 min to 5 h old |
| Two personal accounts, one other brand account | stale highlights | 2 to 17 months old |

- Rettiwt-API returned identical results on 4 fetches of each main account over about 30 seconds.
- **Rettiwt-API includes follow-up posts in an account's own threads; twifork drops them** (6 of B's 22 results). `replyTo` marks them.
- **Pages are bound by count, not time:** about 20 posts each, plus one older post that repeats on every page (it behaves like the pinned one). `count` had no effect: 1, 5, 20, 40 and 100 all returned 21. Track seen IDs; don't assume the list is in date order.
- **Further pages work** through the `next` cursor. We reached about 640 posts from A (32 pages, 9 days) and 657 from B (33 pages, 7 days) without finding the end. A third account hit a 502 after 21 pages.
- One page covered about 3 hours of B's posts, so polling every few minutes leaves plenty of margin.
- **Keep requests low to avoid an IP ban.** Poll page 1 only, fetch page 2 only if the last seen post isn't on page 1, store user IDs instead of looking them up, and back off on errors. Don't repeat the deep paging test.
- X allows 50 timeline requests per 15 minutes per guest token, and Rettiwt-API used a new token for every request. Any limit per IP address is unknown, as is behaviour over hours or days.

## Shortlist

| # | Project | Lang | Latest release | Read | Post | Tested so far |
|---|---|---|---|---|---|---|
| 1 | [Rettiwt-API](https://github.com/Rishikant181/Rettiwt-API) | TS | 7.2.1, 2026-12-19 | yes | yes, with media | Guest mode works on Bun 1.5.0 |
| 2 | [twifork](https://github.com/PawiX25/twifork) (twikit fork) | Python | 2.5.0, 2026-12-03 | yes | yes, with media | Guest mode works on Python 3.14 |
| 3 | [twscrape](https://github.com/vladkens/twscrape) | Python | 0.21.1, 2026-11-23 | yes | no | Installs; needs an account to run |
| 4 | [emusks](https://emusks.tiago.zip) ([npm](https://www.npmjs.com/package/emusks)) | JS | 2.3.28, 2026-12-21 | yes | yes | Guest user and tweet lookups work; guest timelines came back empty |

**Start with Rettiwt-API.** It fits the Bun stack, reads and posts, and is actively released. twifork is the fallback.

Notes:

- **Rettiwt-API**: officially supports Node 22/24, not Bun. Login needs the `auth_token`, `ct0` and `twid` cookies.
- **twifork**: already supports X's new frontend (fixed in 2.4.1). Its `pyjsparser` dependency has no wheel, so it builds from source.
- **twscrape**: rotates several accounts and handles rate limits. Sends anonymous usage data to PostHog; set `TWS_TELEMETRY=0`. Users report search 404s, with a fix merged but not released.
- **emusks**: AGPL-3.0, and runs a bundled prebuilt Go binary (`cycletls`). Password login was paused after a legal request from X's lawyers.

## Reading without an account

Tested 2026-12-21 with Rettiwt-API guest mode on 19 other handles:

| Result | Count | Handles |
|---|---|---|
| Live, recent timeline | 11 | nasa, github, discord, BBCBreaking, bunjavascript, OpenAI, AnthropicAI, NintendoAmerica, Steam, PlayStation, TechCrunch |
| About 100 older "highlights", **not a live feed** | 6 | jarredsumner, typescript, elonmusk, dril, thdxr, simonw |
| Empty (accounts with 4 posts) | 2 | vladkens, marcan42 |

- Organisations mostly get a live timeline and people don't, but `typescript` shows this isn't a rule. Check each handle.
- The stale case raises no error. Signs of it: around 100 results and no next-page cursor.
- twifork showed the same split on the handles we compared, so this comes from X, not the library.
- **Search, including advanced operators, doesn't work as a guest.** Rettiwt-API blocks it before sending. Through emusks and twifork, X answered 404 while other guest requests worked, and emusks' docs list search as needing an account.
- Without an account, filter the fetched timeline in our own code (keywords, media, reposts, thread replies, like counts).

[FxTwitter's public API](https://docs.fxembed.com/api/introduction) returned a single tweet by ID without login. Its timelines returned 404 or 500, and search is listed as unavailable.

## Risks

- **Suspensions.** Scweet's maintainer [reports](https://github.com/Altimis/Scweet/issues/198) bulk suspension waves since mid-November 2026, hitting new accounts hardest. Use a dedicated account, never a personal one.
- **Posting and other write actions are riskier than reading.** Rettiwt users report error 226 ("looks automated") and suspensions ([#789](https://github.com/Rishikant181/Rettiwt-API/issues/789) closed, [#884](https://github.com/Rishikant181/Rettiwt-API/issues/884) still open).
- **Password login is dead.** X closed the flow these libraries used (error 366). Use browser cookies.
- **X is replacing its web frontend**, which breaks how libraries sign requests. Rettiwt-API and emusks both rely on [x-client-transaction-id](https://github.com/Lqm1/x-client-transaction-id), whose update for the new frontend is still a [draft](https://github.com/Lqm1/x-client-transaction-id/pull/28). Expect this to be the next breakage.
- **Legal pressure.** X sent Nitter a cease-and-desist on 2026-08-24, and the repo is now archived.

**Official API as a fallback:** now [pay-per-use](https://docs.x.com/x-api/getting-started/pricing) with no subscription. $0.005 per post read, $0.015 per post created, $0.20 per post created with a URL.

## Other projects

| Project | Lang | Status |
|---|---|---|
| [Scweet](https://github.com/Altimis/Scweet) | Python | Active (5.9.0, 2026-12-02). Read-only, aimed at bulk collection. Good reserve |
| [twitter-cli](https://github.com/jackwener/twitter-cli) | Python | Active (0.9.0, 2026-11-28). Reads and posts; mainly a command-line tool |
| [tweety](https://github.com/mahrtayyab/tweety) | Python | Active (2.5.4, 2026-12-16), but just had a breaking rewrite |
| [twitter-openapi-typescript](https://github.com/fa0311/twitter-openapi-typescript) | TS | Active (0.1.12, 2026-12-04). Low-level; loads config from GitHub at runtime |
| [imperatrona/twitter-scraper](https://github.com/imperatrona/twitter-scraper) | Go | Revived 2026-12-13 after a long gap |
| [XActions](https://github.com/nirholas/XActions) | JS | Active (5.0.0, 2026-11-20). Large automation toolkit; not examined closely |
| [the-convocation/twitter-scraper](https://github.com/the-convocation/twitter-scraper) | TS | Stalled: no commits since 2026-04-01 |
| [TweeterPy](https://github.com/iSarabjitDhiman/TweeterPy) | Python | Slowing: last commit 2026-07-10, open login and signing bugs |
| [twikit](https://github.com/d60/twikit) | Python | Unmaintained: last release 2025-02. Use twifork |
| [Nitter](https://github.com/zedeus/nitter) | Nim | Archived after legal threats |
| agent-twitter-client, @steipete/bird | TS | Deprecated on npm |
| snscrape, n0madic/twitter-scraper, trevorhobenshield/twitter-api-client | mixed | Dead: no pushes since 2023-24 |

Skipped: SDKs for paid third-party services (Xquik, ScrapeBadger, TwexAPI and similar). They carry the same shutdown risk as twitterapi.io.

## Re-checking

1. Look at releases and newest issues for the shortlist. Search for `404`, `226`, `KEY_BYTE`, `ondemand`, `suspended`.
2. Search GitHub topics `twitter-scraper`, `twitter-api`, `twitter-scraping` and `twikit`, filtered by recent pushes. Search npm too: emusks isn't on GitHub.
3. Re-run a guest timeline on one organisation and one person, and compare the newest tweet date with x.com.

## Log

- **2026-12-21**: First survey. Guest mode tested; logged-in tests pending.
