# Lyrics service of chiltuipa

[chiltuipa](https://github.com/chiltuipa/chiltuipa)'s own copy of [Chilpa's lyrics service](https://github.com/vicrodh/chilpa-lyrics-service) by vicrodh (MIT, [LICENSE](LICENSE)), as Chilpa's [FORKS.md](https://github.com/vicrodh/chilpa/blob/main/FORKS.md) asks of builds other than its own. The code is theirs, with its whole history; what differs here:

- **Only two sources are asked**, both open: [LRCLIB](https://lrclib.net) and the [AMLL TTML DB](https://github.com/Steve-xmh/amll-ttml-db). The others are switched off in `wrangler.toml`, and so is the translator.
- **It has an address of its own.** No key is needed, and nothing goes to Chilpa's services.

**What it learns about a listener:** the title, artist, album and length of a song that has no lyrics of its own, and, as every web server does, the address the question comes from, which is used to slow down a client that asks too much. Answers are kept by song, not by listener. Logs are switched off. chiltuipa asks it only when online lyrics are on.

It is not running yet.

The rest of this page is the original description.

---

# Chilpa Lyrics

The service at `https://lyrics.chilpa.app`: one HTTP contract in front of
several lyrics providers. Chilpa asks it for the lyrics of a track that has
none of its own (no file next to it, no tags, nothing from its source); the
service asks the providers, checks that what comes back is that song, and
answers with the best of it in the shape Chilpa draws.

The address is a contract, not a host. A Cloudflare Worker answers there
today (`src/worker.ts`); `src/daemon.ts` serves the same thing from any
machine with Node. Chilpa cannot tell which one it is talking to.

It is separate from `api.chilpa.app` and shares nothing with it.

## The contract

Every request needs `User-Agent: Chilpa...`; anything else gets 403. That is
not authentication, it keeps the service from being used by accident.

### `POST /v1/lyrics/resolve`

```json
{
  "schema": 1,
  "track": {
    "title": "Wasted Years",
    "artist": "Iron Maiden",
    "album": "Somewhere in Time",
    "duration_ms": 306000,
    "isrc": "GBAYE8500152",
    "mbid": "..."
  },
  "preferences": { "minimum_sync": "unsynced", "language": null }
}
```

`title` and `artist` are required; everything else is optional and should be
sent whenever it is known: the length and the ISRC are what keep another
recording's lyrics out. `minimum_sync` is `unsynced`, `line`, `word` or
`syllable`; lyrics timed less finely are not an answer. `language` is
reserved for translations.

Three outcomes, never folded into each other:

| Outcome | HTTP | Body |
| --- | --- | --- |
| Found | 200 | `{"schema":1,"status":"found","document":{...}}` |
| None | 200 | `{"schema":1,"status":"none"}` |
| Failed | 503 + `Retry-After` | `{"schema":1,"error":"...","detail":"..."}` |

"None" means every provider that could answer said it has no lyrics for that
song. "Failed" means no acceptable lyrics were found and somebody who might
have had them could not be asked; it is safe to ask again after
`Retry-After`, and it must not be remembered as "none". A request that cannot
be read is 400 with the reason, a client over the rate limit is 429.

Chilpa treats a 429 as "slow down" and pauses every lookup for
`Retry-After`; any other failure is about that one track, and the next track
is asked as usual.

The `document` is Chilpa's lyrics document (`src/model/document.ts`): lines,
each with an optional start and end in milliseconds and optional timed
segments (words or syllables); `timing` is the finest level any line
reaches, read from the lines themselves. `document.source` says which
provider gave it and what recording that provider said it was for:

```json
"source": { "provider": "lrclib", "name": "LRCLIB", "result_id": "<64 lowercase hex characters>",
            "claim": { "title": "...", "artist": "...", "album": "...", "duration_ms": 307000, "isrc": "..." } }
```

`test/golden/*.json` are whole request and answer pairs. This repository's
tests make them and Chilpa's client tests read them.

### `POST /v1/lyrics/reject`

I exclude one provider result for one recording across this deployment's
clients. I accept the track object from `resolve`, its `source.provider`,
and its `source.result_id` as `fingerprint`:

```json
{
  "schema": 1,
  "track": { "title": "Song", "artist": "Artist", "duration_ms": 200000 },
  "provider": "lrclib",
  "fingerprint": "<the result_id returned by resolve>"
}
```

I return `200 {"schema":1,"status":"rejected"}` for a cached result or an
already recorded report. An unknown result is 409; invalid input is 400;
unavailable report storage is 503. The existing client gate and request
limit also apply. I send no lyric text in a report.

I hash the provider's original lead text with SHA-256, without translation
or timing, before any timing repair. I keep reports in a separate SQLite/D1
table, without expiry. Normal cache eviction does not remove them. Another
provider or different text can still answer for this recording.
A retry can use the existing `providers` allowlist to ask another source.

### `POST /v1/lyrics/translate`

Lyrics Chilpa already has, translated line by line:

```json
{
  "schema": 1,
  "language": "es",
  "from": "en",
  "track": { "title": "Wasted Years", "artist": "Iron Maiden" },
  "lines": ["From the coast of gold, across the seven seas", "I'm travelling on, far and wide"]
}
```

`language` is the language wanted; `from`, the one sung, and `track` are
optional and help the translator. At most 200 lines of 500 characters.

| Outcome | HTTP | Body |
| --- | --- | --- |
| Found | 200 | `{"schema":1,"status":"found","layer":{"kind":"translation","language":"es","provider":"claude","lines":[{"line":0,"text":"..."}]}}` |
| None | 200 | `{"schema":1,"status":"none"}` |
| Failed | 503 + `Retry-After` | `{"schema":1,"error":"...","detail":"..."}` |

The layer is a `Document.layers` entry, answering by position: `line` is
the index into the lines sent. A line without letters is never translated,
a line that repeats gets the same translation, and a translation that says
the same as its original is left out. "None" means these lines have no
translation here: the translator could not make one, or the service does
not translate. "Failed" means the translator could not be asked (no key,
no credit, a pause); ask again after `Retry-After`. A translation that
takes longer than a few seconds goes on after a 503 with a short
`Retry-After`, and the next request for the same lines finds it made.

Translations are made by a Claude model (`claude-haiku-5-5` unless
`TRANSLATION_MODEL` says otherwise) with the whole song in view, asked for
one numbered line per numbered line, and kept by their lines and language.
Without `ANTHROPIC_API_KEY` the translator is `unconfigured` and the
endpoint answers "none"; a key that is not scoped to one workspace also
needs `ANTHROPIC_WORKSPACE_ID`; `TRANSLATOR=off` leaves it out entirely.
The secrets go in with `sh scripts/put-secrets.sh`.

### `POST /v1/lyrics/romanize`

Pronunciation in Latin script for lyrics the client already has:

```json
{
  "schema": 1,
  "scheme": "standard",
  "from": "ja",
  "track": { "title": "Synthetic", "artist": "Fixture" },
  "lines": ["東京", "Hello", "東京"]
}
```

`from` and `track` are optional. `scheme` defaults to `standard`: modified
Hepburn for Japanese, pronunciation-based Revised Romanization for Korean,
Hanyu Pinyin with tones for Mandarin, and conventional readings for other
scripts. The model receives the complete document, including repeated lines,
and is asked to treat mixed-language passages separately. This operation
does not translate meaning or generate timings.

A successful reply contains a `layer` of kind `romanization`, indexed by the
original line positions, with a Latin-script language tag such as
`ja-Latn-hepburn`. Latin-only lines need no model call. Unknown readings may
be omitted; malformed model output is a failure, never a cached absence.
The response statuses and `Retry-After` behavior match the translate endpoint.

The request limit is 128 KiB of UTF-8, at most 200 lines of 500 characters.
Each service instance permits eight in-flight generations with a 25-second
hard timeout, shares identical work, and serves cached results across clients.
Cache identity includes the full text, source language, scheme, track context,
model and prompt revision; it is separate from translation identity.
Translation and romanization share the client generation allowance and model
health. They use the same model configuration and credentials.

The client must expose pronunciation as an opt-in, disabled by default.
It should use a supplied pronunciation layer first, request generation only
when missing, and preserve the original lines and timing alongside the layer.
Structural and script validation cannot certify every reading, especially a
special sung reading that the original text does not state.

### `GET /v1/health`

The providers, in priority order, each `ok`, `paused` (with
`retry_after_ms` and the last error) or `unconfigured`; and the
`translator`, with its model and the same states.

## How a track is resolved

`src/resolver/resolver.ts`:

1. The cache is read: what each provider already answered for the song.
2. The providers that could still improve on it are asked at once.
3. Every candidate is judged against the track (`src/matching/judge.ts`)
   before anything else: a different ISRC is rejected, timed lyrics more than
   two seconds off the track's length are rejected, lyrics still singing ten
   seconds after the track ends are rejected, and the names must score 0.70
   or more.
   When an edition differs by at most five seconds, the resolver can retain
   its text without timing after checking the song identity again. Original
   timings stay in the cache so a matching edition can still use them. A timed
   answer that fits takes priority over this text fallback.
4. Among what passed: the finest timing wins (syllable, word, line,
   unsynced), then the provider's priority, then the better match
   (`src/ranking/rank.ts`). The first provider to answer does not win by
   being first, and no result is taken because it was first in a list.
5. Waiting stops when no provider still to answer could change the winner.

A provider answers found, none or failed (`src/providers/provider.ts`). A
failure pauses that provider for the time it asked for, or for a time that
doubles with each failure in a row (`src/resolver/health.ts`), and is never
written to the cache.

## Providers

| Priority | Provider | Finest | Layers | Needs |
| --- | --- | --- | --- | --- |
| 1 | LRCLIB (`src/providers/lrclib`) | word | | nothing |
| 2 | Musixmatch (`src/providers/musixmatch`) | word | | `MUSIXMATCH_API_KEY` |
| 3 | AMLL TTML DB (`src/providers/amll`) | syllable | translation, romanization | nothing |
| 4 | NetEase Cloud Music (`src/providers/netease`) | word | translation (zh), romanization | nothing |
| 5 | QQ Music (`src/providers/qq`) | line | translation (zh) | nothing |
| 6 | Kugou (`src/providers/kugou`) | word | translation (zh), romanization | nothing |

Priority only breaks a tie between providers whose lyrics are timed equally
finely. It is set in `src/service.ts`.

`DISABLED_PROVIDERS` (a variable, ids separated by commas or spaces) leaves
providers out: for one that stops answering from where the service runs. A
provider left out is not asked and not listed, and its silence does not turn
"none" into a failure, which a provider that keeps failing does.

LRCLIB brings its best form per record: the Lyricsfile when it times the
words, else the LRC, else the plain text.

Musixmatch is reached through its documented API (`matcher.track.get`, then
`track.richsync.get`, `track.subtitle.get` or `track.lyrics.get`). Without a
key it is listed as `unconfigured` and the service answers with the others.
A key whose plan does not include a form (403) falls back on the next form.
An excerpt marked "not for commercial use" is not served as the song's
lyrics.

AMLL TTML DB is a public repository of TTML files timed by hand. Its index
(one line per song, with names, ISRCs and the file) is downloaded once per
running instance and kept for six hours; a lookup scans it for the title or
the ISRC and fetches at most three files. Its files do not state the length
of the audio, so its candidates are judged on ISRC or names.

NetEase, QQ Music and Kugou are asked the way any anonymous client asks
them: their public search and lyrics endpoints, with this service's own
User-Agent, no account, no cookie and no signed request. What they only give
to signed requests is not fetched: QQ's lyrics by word are out for that
reason, and QQ sends a plain `Referer` on its one lyrics request because
that endpoint asks for it. NetEase and Kugou give words unencrypted.

Translations and romanizations travel as `layers` of the document: each
says its kind and language and, for each of its lines, the position of the
line it sits on.

A new provider is a folder under `src/providers/` implementing `Provider`,
plus a line in `src/service.ts`. Nothing in Chilpa changes.

## The cache

`src/cache/cache.ts` is the interface; the resolver knows nothing else. One
row per song and provider: that provider's best candidate, with what it sent
as it came, or the fact that it had none.

- `MemoryCache`: tests, and a run without storage.
- `SqlCache`: SQLite statements over a two-method driver. D1 in the Worker,
  a SQLite file in the daemon.

Found rows are served for 30 days before the provider is asked again (the
old row keeps answering meanwhile); "none" is believed for 2 days. Rows
carry the version of the reader that made them (`PARSER_VERSION`); after a
bump, old rows are read again from what the provider sent.

Each song also keeps when it was last asked for, written again only once that
date is a week old, so most requests write nothing. Once a day the Worker drops
the "none" rows nobody believes any more and, past 400 MB, the lyrics asked for
longest ago, until the database is a tenth below that. D1's free plan stops
writing at 500 MB. The daemon does not do this: its file grows.

## Running it

```sh
npm install
npm test          # everything, no network
npm run check     # types
```

As a Worker:

```sh
npx wrangler d1 create chilpa-lyrics     # once; put the id in wrangler.toml
npx wrangler deploy
npx wrangler secret put MUSIXMATCH_API_KEY
sh test/smoke.sh https://lyrics.chilpa.app
```

As a daemon:

```sh
PORT=8787 LYRICS_DB=./cache.db MUSIXMATCH_API_KEY=... node src/daemon.ts
sh test/smoke.sh http://127.0.0.1:8787
```

It listens on 127.0.0.1 unless `HOST` says otherwise; put a reverse proxy
with TLS in front of it.

`test/smoke.sh` goes out to the real providers.

## Forks

`lyrics.chilpa.app` is for official Chilpa builds and refuses requests
without a valid signature. If you maintain a fork or ship builds of your
own, please run your own copy:

1. In `wrangler.toml`, put your own domain in `routes` and the id of your
   own D1 database in `database_id`.
2. Deploy it as above. `MUSIXMATCH_API_KEY` and `ANTHROPIC_API_KEY` are
   optional: without the second there is no translation or pronunciation.
3. Remove `UNSIGNED_UNTIL`, or make a key of your own, put it in
   `SERVICE_KEYS` as `name:hex` (64 hex characters) and build with it in
   `CHILPA_SERVICE_KEY`. With the date set and no key, every request gets
   403.
4. Replace `lyrics.chilpa.app` in your fork's source with your address.

The proxy at `api.chilpa.app` is
[a separate repository](https://github.com/vicrodh/chilpa-api#forks).
