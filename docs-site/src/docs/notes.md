---
title: Notes Archive
description: Keep your own Twitter, Mastodon and Bluesky posts on your site as data files, with one-time Twitter and Mastodon imports and a Bluesky sync
section: Advanced
---

# Notes Archive

The notes archive keeps your own posts from Twitter, Mastodon and Bluesky on your site, so they outlive the services. Each post is a note, stored as data in `data/notes/<year>.json`. Cook keeps the data; your site decides how to show it, for example one page per year.

Only your own posts are notes. Retweets, reposts and replies to other people are left out. Replies to yourself (your own threads) are kept.

## The data

Each year file looks like `{ "notes": [ ... ] }`, newest first, pretty-printed so a change is a small diff. A note has an `id` (`twitter:<tweet id>`, `mastodon:<status id>` or `bluesky:<at:// uri>`), a `service`, an ISO `date`, the `text` with links expanded, `links`, `tags`, the `url` of the original post, and `media`. The year comes from the date in UTC.

Cook never copies media files. A Twitter note records the export's file name; a Mastodon note records the file's path inside the export, with its alt text; a Bluesky note records the image's CID and its CDN address, with the alt text.

Read the data from code with `import { readNotes } from 'cook-ssg/notes'`.

## Import your Twitter archive

Download your archive from Twitter, unzip it, and run this once in your site folder:

<code-block language="bash" label="Terminal">cook notes import-twitter path/to/twitter-archive</code-block>

Cook reads `data/tweets.js` and `data/account.js` from the export and adds your posts to `data/notes`. It prints how many it added for each year, and lists anything it could not read. Run it again and nothing changes, because notes are matched by `id`. The export itself is only read.

## Import your Mastodon archive

On your Mastodon server, open Preferences, then Import and export, and request your archive. Unzip the download and run this once in your site folder:

<code-block language="bash" label="Terminal">cook notes import-mastodon path/to/mastodon-archive</code-block>

Cook reads `outbox.json` and `actor.json` and adds your own public and unlisted posts, including your replies to your own posts (threads). Boosts, replies to other people, direct messages and followers-only posts stay out. Links are written out in full, mentions link to the profile, hashtags go in `tags`, and a content warning becomes the note's first line. Like the Twitter import, it is safe to run again and only reads the export.

## Keep your Bluesky posts

Mark the account in `config/social.json` with `"archive": true`. The account needs its `did`, so a change of handle never loses your posts:

<code-block language="json" label="config/social.json">{
  "accounts": [
    { "service": "bluesky", "handle": "you.bsky.social", "did": "did:plc:abc123", "archive": true }
  ]
}</code-block>

Then run:

<code-block language="bash" label="Terminal">cook notes sync</code-block>

The first run reads your whole history, 100 posts at a time, and adds every post of yours. Later runs add new posts and update the text of ones you edited. Links in a post become their full addresses, mentions link to the profile, and hashtags go in `tags`. Twitter and Mastodon notes are never touched. Cook only reads from Bluesky; it never posts anything.

`cook build` and `cook dev` do not sync on their own. Run `cook notes sync` before a build, or from your own build script.

## Posts you send from your site

When your editor posts to Bluesky for you, it lists every post it created in `data/syndication.json`:

<code-block language="json" label="data/syndication.json">{
  "bluesky": [
    { "uri": "at://did:plc:abc123/app.bsky.feed.post/3kxyz", "page": "/notes/n-20261219-101500/", "part": 1 }
  ]
}</code-block>

`cook notes sync` leaves every listed post out, so a post you sent never shows twice: once as the page on your site and once as a note. If a listed post is already in the archive, the sync removes that note. Those removals do not count toward the limit of 10 below. The command prints how many it left out. A missing file means nothing is listed. A file that is not valid JSON stops the sync before it writes anything.

## When a post is removed

A post you delete on Bluesky is removed from the archive only when Cook is sure it read your whole history:

- Every page must have been read without a timeout, error or bad answer, and within 50 pages.
- No more than 10 notes are removed in one run. A bigger drop, including an empty answer, counts as a failed read and removes nothing.
- A note from a different Bluesky account is never removed by this account's sync.

When a read fails or looks wrong, Cook keeps the archive as it was (posts added before the failure are kept), prints a warning, and exits normally, so a build is never failed by a sync.

## Photos, GIFs and videos

Notes keep the text of a post; `cook notes media` keeps its media too. It copies each photo, GIF and video into a staging folder, `.notes-media/` (add it to `.gitignore`), strips any location data, and names the file by its content, like `notes/3fa9c0d2b71e4a58.jpg`. The note's media entry gets `key`, `type`, `width` and `height`; a video also gets a `poster`, a still frame made with `ffmpeg`.

```bash
cook notes media --mastodon ~/exports/mastodon --twitter ~/exports/twitter
```

Run it once with `--mastodon` and `--twitter` pointing at your export folders, because those posts' files live only there. Bluesky media is fetched from Bluesky's own hosts, so it needs no flag. Leave a flag out and that service's media is skipped. A file that is missing, too big (100 MB) or not a photo, GIF or video is skipped with one line, and the run goes on. Running it again copies only what is new.

Then send the copies to Cloudflare R2. The bucket must exist first (`npx wrangler r2 bucket create <name>`) and wrangler must be logged in:

```bash
cook notes media upload --bucket thomasapowell-media
```

Cook uploads only the files your notes reference and `data/notes-media.json` does not list, and adds each one to that list as soon as it is sent, so a run that is stopped keeps what it sent. A failed upload is reported and tried again next time. If wrangler cannot run at all, or three uploads in a row fail with the same error, Cook stops, prints one line, and reports the rest as not tried. The command exits with an error only for bad arguments or when every upload failed.

A Bluesky video's download is stopped after three minutes and skipped.

## Offline

Set `COOK_OFFLINE=1` and `cook notes sync` makes no requests. It prints one note and leaves the archive alone.

`cook notes media` and `cook notes media upload` always run when you call them; they do not check `COOK_OFFLINE`. If your site's build script runs them before a build, have the script decide when not to:

- Skip both while `COOK_OFFLINE=1` (or your site's own offline flag) is set.
- Skip both on CI builds (for example when `CI` or Cloudflare's `WORKERS_CI=1` is set). A cloud build has no export folders, may have no `ffmpeg`, and may not be allowed to write to the bucket, so run media on your own machine. Commit `data/notes-media.json` with `data/notes`, and a cloud build still shows the media it lists.
- Give each step a time limit, and let a failure or a timeout print one line and the build continue without the new media.

Run them yourself when you are online.
