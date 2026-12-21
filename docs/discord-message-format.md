# Discord message format

**Decided: 2026-12-21**, after comparing live samples in Discord. Later that day the handle moved from the title to the footer. Every relayed post uses this one format.

## Layout

A Components V2 card, sent under the bot's own name and avatar:

1. **Text**: the first paragraph as a `###` heading, later paragraphs as normal text. Left out if the post is only media
2. **Media gallery** with photos and playable video. A post with no media of its own shows the image of its link preview instead, if there is one. Otherwise the gallery is left out
3. **Links** to media that [didn't load](#when-media-doesnt-load). Usually absent
4. **Footer** in small text: `@Handle` in bold, relative time, then an italic link to the post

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

## Temporary workaround: notifications without text

Discord leaves the text out of notifications about Components V2 messages, and rejects `content` next to the card, so there is no way to supply it. This is a [Discord bug](https://github.com/discord/discord-api-docs/issues/7854) with a fix planned, but no date. Remove the workaround once it is fixed.

`WORKAROUND_EMPTY_NOTIFICATIONS=true` turns it on. It is off by default, since it doubles the requests for sending:

1. **Send the post's text** as `content`, cut at 2,000 characters, with `flags: 4` to suppress link previews. A post without text says `New post from @Handle`.
2. **Save the message ID** in the `drafts` table.
3. **Edit the message** into the card above, with `content: null` and `embeds: []` added. Discord rejects the edit if the old text isn't cleared.

Tested in Discord on 2026-12-21: the Windows notification keeps the text after the edit.

| Problem | Result |
|---|---|
| The plain text is rejected | The card is sent directly |
| Discord is unavailable, or the bot stops, before the edit | The same message is edited on the next poll or start, before later posts are sent |
| The edit is rejected five times | The post is set aside, and its plain text stays in the channel |
| Someone deleted the plain message | The card is sent as a new message |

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

The code is in [post.ts](../src/x/post.ts) (steps 1 and 2) and [card.ts](../src/discord/card.ts).

## When media doesn't load

Discord fetches media itself, after accepting the message. That can fail for a while even when the file is fine, and Discord then remembers the failure for that address. So the bot reads each message with media back and works through these steps for every item that failed:

1. **Same file, three more times**, after 1, 3 and 5 seconds. Each try uses a new address, so that Discord fetches the file again:
   - Videos: `r=1`, `r=2` and `r=3` added to the address. X ignores this
   - Link preview images: `name=large`, `medium` and `2048x2048_2_exp` instead of `orig`
   - Photos: `…/media/ID?format=jpg&name=large`, then `medium` and `orig`. X's photo server answers 404 to unknown parameters such as `r`
2. **Smaller sizes** (videos only), from the largest down, one try each.
3. **A link instead.** The item is removed from the gallery.

Links go on their own line between the gallery and the footer, separated by `, `, and always point to the best quality:

| Result | Link |
|---|---|
| Only a smaller size loaded | `[Video #1 in full resolution](url)`, and the video stays |
| Nothing loaded | `[Video #1](url)` or `[Photo #1](url)` |

Videos and photos are numbered separately, by their position in the post.

Every message has one check, which waits until no item is loading and then changes all failed items in a single edit. That way, items that fail together can't undo each other's changes. The code is in [media-check.ts](../src/discord/media-check.ts).

## Quotes and reposts

- **Quote posts** show the quoted account and text below the comment, as a Discord quote: `> **@Handle**`, then the text. It is cut at 1,000 characters. The quoted post's media isn't shown.
- **Reposts** (off by default) start the footer with `**@Sample** reposted **@Sample_Account**`, and show the original's text, media and link. The time is that of the repost.

## Limits

- 4,000 characters of text per message, across all text components. Longer posts are cut with "…".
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
