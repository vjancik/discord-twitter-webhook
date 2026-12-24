# Discord message format

**Decided: 2026-12-21**, after comparing live samples in Discord. Later that day the handle moved from the title to the footer. Every relayed post uses this one format.

## Layout

A Components V2 card, sent under the bot's own name and avatar:

1. **Text**: the first paragraph as a `###` heading, later paragraphs as normal text. Left out if the post is only media
2. **Media gallery** with photos and playable video. A post with no media of its own shows the image of its link preview instead, if there is one. Otherwise the gallery is left out
3. **Links** to media that [didn't load](#when-media-doesnt-load). Usually absent
4. **Footer** in small text: `@Handle` in bold, relative time, then an italic link to the post. If the post goes on in another card, `· *continues in next card*` follows

The side colour is set per account with `accent_color`.

## Payload

```json
{
  "flags": 32768,
  "allowed_mentions": { "parse": [] },
  "components": [
    {
      "type": 17,
      "accent_color": 1940464,
      "components": [
        {
          "type": 10,
          "content": "### Introducing the new results page.\n\nLive updates for thousands of events, from local meetups to world finals."
        },
        {
          "type": 12,
          "items": [
            { "media": { "url": "https://video.twimg.com/amplify_video/2000000000000006000/vid/avc1/1920x1080/caBVLTNn2b9JB3vj.mp4?tag=29" } }
          ]
        },
        {
          "type": 10,
          "content": "-# **@Sample** · <t:1789054826:R> · *[View on X](https://x.com/Sample/status/2000000000000007000)*"
        }
      ]
    }
  ]
}
```

- Component types: `17` container, `10` text, `12` media gallery.
- `flags: 32768` (`1 << 15`) turns on Components V2. The message then can't also use `content` or `embeds`.
- Webhooks must add `?with_components=true` to the URL, or the components are ignored.
- `allowed_mentions` stops text in a post from pinging anyone.

## Field sources (Rettiwt-API)

| Part | Field |
|---|---|
| Handle | `tweetBy.userName` |
| Text | `fullText`, cleaned as below |
| Media | `media[].url`. For video this is an MP4 link, which Discord plays inline |
| Link preview image | Not in Rettiwt's model. `raw.card.legacy.binding_values`, key `photo_image_full_size_original` |
| Time | `createdAt`, converted to Unix **seconds** |
| Link | `url` |

Sample posts with made-up content: [photos](samples/rettiwt-tweet.json), [video](samples/rettiwt-tweet-video.json).

## Text cleanup

In this order:

1. **If the post has media**, remove that media's own `https://t.co/...` link from the end of the text. The raw post says exactly which link it is (`extended_entities.media[].url`). All other links stay.
2. Decode `&lt;`, `&gt;` and then `&amp;`, and trim the ends.
3. Escape the Markdown characters backslash, `*`, `_`, `~`, `|` and backtick, but not inside URLs.
4. Put `### ` before the text, once. A heading ends at the first line break, so only the first paragraph is highlighted.
5. **If no text is left**, leave the text out. Discord rejects empty text components.

Steps 1 and 2 are only for X. On Facebook, the address of an attached link preview is added to the end of the text instead, unless the text already has it.

The code is in [post.ts](../src/x/post.ts) (steps 1 and 2) and [card.ts](../src/discord/card.ts).

## Long posts

A post that doesn't fit is split into several cards, each with its own footer:

- Media and links to it are on the first card, a quoted post is on the last.
- Cuts are made between paragraphs if that leaves a card at least half full, or else between lines, sentences or words. An ellipsis marks both sides of a cut.
- The first card keeps space for the links to media that may be added later. The cut therefore never moves, and the first card can be edited without touching the others.

The code is in [split.ts](../src/discord/split.ts).

## Uploaded media

With `attachment_mode: upload`, the default for Facebook, files are sent along with the message and shown as `attachment://video-1.mp4`. These cards are never edited. Notes from testing on 2026-12-24:

- Discord's documentation says that `files[n]` fails for Components V2 messages from webhooks. It works.
- The documented limit is 20 MiB per file, more on boosted servers. Files that are too large get status 413 or error code 40005.
- Bun's own `FormData` loads all files into memory, twice. The form is therefore written by hand and streamed from disk.

If the files are too large, videos over 20 MiB are replaced by their smaller version, with a link to the full resolution. If uploading fails altogether, the card is sent with links, as below.

## When media doesn't load

Discord fetches media itself, after accepting the message. That can fail for a while even when the file is fine, and Discord then remembers the failure for that address. So the bot reads each message with media back and works through these steps for every item that failed:

1. **Same file, three more times**, after 1, 3 and 5 seconds. Each try uses a new address, so that Discord fetches the file again:
   - Videos: `r=1`, `r=2` and `r=3` added to the address. X ignores this
   - Link preview images: `name=large`, `medium` and `2048x2048_2_exp` instead of `orig`
   - Facebook: `r=1`, `r=2` and `r=3` for photos and videos
   - Photos: `…/media/ID?format=jpg&name=large`, then `medium` and `orig`. X's photo server answers 404 to unknown parameters such as `r`
2. **Smaller sizes** (videos, and Facebook photos), from the largest down, one try each.
3. **A link instead.** The item is removed from the gallery.

Links go on their own line between the gallery and the footer, separated by `, `, and always point to the best quality. For Facebook they lead to the page of the photo or video, because its media addresses stop working after a few days:

| Result | Link |
|---|---|
| Only a smaller size loaded | `[Video #1 in full resolution](url)`, and the video stays |
| Nothing loaded | `[Video #1](url)` or `[Photo #1](url)` |

Videos and photos are numbered separately, by their position in the post.

Every message has one check, which waits until no item is loading and then changes all failed items in a single edit. That way, items that fail together can't undo each other's changes. The code is in [media-check.ts](../src/discord/media-check.ts).

## Quotes and reposts

- **Quote posts** show the quoted account and text below the comment, as a Discord quote: `> **@Handle**`, then the text. It is cut at 1,000 characters. The quoted post's media isn't shown.
- **Reposts** start the footer with `**@Sample** reposted **@Sample_Account**`, and show the original's text, media and link. The time is that of the repost.
- **Facebook:** a share without a comment counts as a repost, with "shared" instead of "reposted". A share with a comment counts as a quote. The other account is shown by name, because many profiles have no readable handle.

## Limits

- 4,000 characters of text per message, across all text components. An emoji counts as one. Longer posts are [split](#long-posts).
- 10 items per gallery. 11 was rejected in testing; a second gallery in the same card works.
- 40 components per message.
- Gallery size can't be set. Discord decides it from the number and shape of the items.

## Rejected alternatives

| Option | Why not |
|---|---|
| Classic embeds | Can't play video. Mixing them with cards gives uneven widths |
| `@Handle` as a title (heading, bold or plain) | Used at first. It takes a line above every post, and the footer is enough |
| Each account's name and avatar as the sender | Logos repeat too much when posts from several accounts alternate |
| Logo as an emoji in the title | Too small |
| "Today at 8:44 PM" timestamp | Only exists in classic embed footers |
| All text in bold or as headings | Highlighting only the first paragraph was preferred |
| No card around the message | Loses the side colour, and posts blend together |
