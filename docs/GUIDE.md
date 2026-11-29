# The bot guide

Everything about writing a Rift bot with this package, past the
[README](../README.md)'s first example. The exact formats are in
[`WIRE.md`](../WIRE.md).

## No build step, and nothing to install for a text bot

```bash
node example/echo_bot.ts <url> <anonKey> <serverId> <seedFile>
```

Node runs TypeScript directly by stripping types, so there is nothing to
compile. And a bot needs exactly four primitives — HMAC-SHA256, an Ed25519
keypair from a seed, one signature, and base64 — all of which `node:crypto` has
had for years.

There is **no Argon2id here at all**. X25519 and AES-GCM are in three places:
`src/sealed.ts` opens a key a member seals for the bot (its media key in a call,
or a channel key an admin granted it), `src/dm.ts` seals and opens its DMs, and
`src/verify.ts` opens a message under one of those keys. The key ladder and the
signing are `src/crypto.ts`, about a hundred lines.

The one piece of TypeScript this package avoids is a constructor parameter
property, which is the only syntax that needs code generation rather than
erasure. Buildless is worth four extra lines.

Voice is the single exception, and it is arranged so it stays one: the media
library is an optional peer imported inside `joinVoice`, so a bot that never
calls it never loads it and never installs it.

## What a bot is

**A user whose seed lives in a config file instead of on a phone.** Same
Sign-in-with-Solana login, same JWT, same row in `users`, same row-level
security. There is no bot API, no bot token format, and no second auth path —
a capability the app has, a bot has, under the same policies, so the two cannot
drift apart.

The seed is the whole identity. Treat it like an SSH key: 32 random bytes, kept
out of the repo, and whoever holds it *is* the bot. Nothing is ever sent to the
server except signatures.

Identity is derived per `(host, serverId)`, so one deployment across N servers
is N keypairs and N sessions. The same seed on two servers is two unrelated
bots, and neither server can correlate them.

## What a bot can hear

**Only what it is addressed.** Not the message before it, not the one that
mentions it, not the rest of the channel it is sitting in. **And not a call it
is sitting in either** — see Voice.

That is not this package being careful. It is `messages_select`:

```sql
AND (NOT app.is_bot()
     OR to_bot = auth.uid()
     OR sender_id = auth.uid()
     OR app.bot_reads_version(channel_id, key_version))
```

A bug in your bot cannot widen it, and neither can a bug in this SDK. The
fourth line is the moderation grant, below.

The reason is that Rift channels are end-to-end encrypted and a bot can never
hold a channel key — a wrapped key *is* read access, it is arithmetic rather
than a rule, and unlike a rule it cannot be taken back. So a bot is not given
one, and the database refuses to record one for it even if every client asked.

The exception is a **moderation grant**: an admin can hand one bot the key to
one channel, from the next key version onward. The channel says so to everyone
in it for as long as it lasts.

```ts
const from = await bot.watchChannel(channelId, async (message) => {
  console.log(`${message.senderId}: ${message.text}`);
});
if (from === null) throw new Error('this bot was never granted that channel');
```

Call it before `listen`, or from a handler later (a `/watch` command). **Check
for null** — an ungranted bot polls forever and receives nothing, which looks
exactly like a quiet channel.

Things it does that are easy to get wrong by hand:

- **Every signature is checked** before a message reaches your handler. A bot
  acting on a row that is not from who it claims is the whole attack.
- **It stops rather than skips** at a message whose key has not been sealed for
  this bot yet. A rotation is sealed by the next member to open the channel, so
  a version can exist for a moment before its key does — and a cursor that
  jumped that gap would drop exactly the stretch you were granted to see.
- **It does not wait for what will never come.** A key row sealed to it that
  does not open is skipped, and so is a key version that never arrives while
  members write on past it (after five minutes). Both are reported through
  `onError`. Waited for, one member sealing nonsense, or stamping one message
  with a version the channel never had, stalled a moderation bot for good.
- **An edit arrives too.** A message edited after it reached your handler
  reaches it again, with `editedAt` set: a bot that saw only the first version
  could be dodged by posting something harmless and editing it.
- **Nothing arrives from before the grant.** Not a policy you have to trust: the
  keys for it were never sealed to this bot.

Also absent: `key_version` 0 rows (webhook posts, system notices, commands to
other bots — never sealed, so no grant covers them), somebody else's ephemeral
reply, and another bot's button press.

A granted **private** channel is readable but not speakable: posting needs
`can_see_channel`, which a grant does not give. A role with
`channel_role_access` is what gets a bot in far enough to talk — the same door a
`/` command comes through.

## Being summoned into a call

A bot cannot see a voice channel it was not asked into, so `/play` needs
somewhere to go. Mark the command in your manifest and a member's client writes
the summon when they send it from inside a call:

```ts
await session.publishManifest({
  commands: [
    { name: 'play', description: 'Play something', usage: '<url>', summon: true },
    { name: 'stop', description: 'Stop the track, stay in the call' },
    { name: 'disconnect', description: 'Stop and leave the call', dismiss: true },
  ],
});

const [summon] = await bot.summons();          // newest first
if (summon) await bot.joinVoice(summon.channelId);
```

Rift knows none of those verb names. `summon` and `dismiss` are what **you**
say a command means, and the client acts on them — which is why `stop` and
`disconnect` are two commands rather than one. Ending a track and leaving the
room are different things to want, and a bot with neither flag is simply never
summoned by typing.

`summons()` is the only source that works for a **private** voice channel — the
bot is not in the roster there either. Call `bot.dismissSelf(channelId)` when
you leave: it drops the summon and the media key together, so members stop
seeing the bot listed as in the call.

`dismiss: true` is a backstop as much as a convenience: the client drops the
summon whether or not your bot is still running, so a crashed one still loses
its key and its connection. It lands after the message, so a bot that *is*
running still gets to edit its panel and say it stopped — call
`bot.dismissSelf(channelId)` there and tidy up properly.

A summon lets a bot **publish and nothing else**. Its token still carries
`canSubscribe: false` unless an admin granted listening, and its media key is
derived from the channel key rather than being it, so members hear the bot and
the bot hears nobody.

## Replying

| Call | Who sees it | For |
|---|---|---|
| `bot.reply(m, text)` | everyone in the channel | genuinely public output |
| `bot.replyPrivately(m, text)` | only whoever asked | errors, confirmations |
| `bot.panel(channelId, blocks)` | everyone, and it can be redrawn | living state |
| `bot.panel(channelId, blocks, { onlyFor: m.senderId })` | only that member | a choice that is theirs to make |

A private reply is private from the *channel*, not from the server: it is
stored unencrypted like everything else a bot touches, and enforced by RLS
rather than by clients agreeing to hide it.

## Panels

A panel is a message you keep editing. `bot.panel` returns its id; `editPanel`
redraws it in place, so a queue that changes is one row that changes rather than
forty rows saying what it changed to.

```ts
const id = await bot.panel(channelId, [
  { type: 'heading', text: 'Now playing' },
  { type: 'progress', value: 0.4, text: '1:24 / 3:31' },
  { type: 'actions', items: [{ label: 'Skip', action: 'skip' }] },
]);
```

A panel that is the bot's *current* one — a player while it plays — can be
marked live, and Rift then draws it in a bar on top of the channel's message box
instead of in the history, so it does not scroll away. Pass `live` on the post
and on every redraw, and leave it out (or pass `false`) on the last one: the
panel goes back into the history where it was posted, saying what that redraw
says. Rift shows a live panel only while the bot is connected, and only the
newest of a bot's, so one left marked by a crash is just an ordinary panel —
until the bot comes back. Clear your leftovers when you start, before posting a
new one:

```ts
const leftLive = await bot.session.select<{ id: number; channel_id: string }>(
  `messages?select=id,channel_id&sender_id=eq.${bot.session.userId}&blocks->live=eq.true`,
);
for (const p of leftLive) await bot.editPanel(p.channel_id, p.id, finished);
```

```ts
const id = await bot.panel(channelId, playing, { live: true });
await bot.editPanel(channelId, id, playing, { live: true });
await bot.editPanel(channelId, id, [{ type: 'text', text: 'Left the call' }]);
```

The bar folds a live panel to one line built from its own blocks: the first
`image` as a cover, the first `fields` block's first two values (or the first
`heading`), up to two buttons from the first `actions` block that are not
`danger`, and the first `progress` as a thin line.

`bot.deletePanel(id)` takes a panel away once its job is done — a choice made,
or one nobody answered. A panel posted `onlyFor` one member is hidden from the
rest of the channel, but a press names its panel only by id, so check
`message.senderId` is the member you showed it to before acting on one.

A press arrives through the same `listen` callback with `isAction(message)`
true, `message.actionId` the button's own id, and `message.panelId` the panel to
redraw. It is **not a message**: nobody's channel shows it, no phone rings for
it, and it does not count as unread.

A panel can show a picture, but never from a URL: upload it, and put the block
you get back where it goes.

```ts
const cover = await bot.uploadImage(channelId, readFileSync('cover.jpg'), {
  alt: 'Album cover',
});
await bot.editPanel(channelId, id, [{ type: 'heading', text: 'Now playing' }, cover]);
// Moving on to the next track: show the new cover, then delete the old file.
await bot.deleteImage(cover.path);
```

The picture goes to the server's own storage, under the channel, **unencrypted**
— the server can see it, as it can see the panel. Only members who can see the
channel can fetch it, and Rift draws it only in a panel in that channel. PNG,
JPEG, WebP or GIF; the size is read from the file so the panel keeps its height
while it loads. It needs `ATTACH_FILES` and counts against the server's storage,
so delete a picture once no panel shows it.

The vocabulary is fixed and versioned — see `../WIRE.md` §5. A block type this
client's Rift does not know is **not drawn**, which is the safety property
rather than a limitation: a bot never controls a pixel, only a structure.

## Suggestions while a command is typed

Mark a command `suggest: true` in the manifest, and Rift asks the bot what to
list once somebody has typed the verb and a space — `/play thats so tr` shows
songs above the composer. Picking a row sends `/<command> <value>`, which
arrives through `listen` like anything typed.

```ts
bot.onSuggest(async (request) => {
  if (request.command !== 'play') return [];
  const songs = await search(request.text);
  return songs.map((s) => ({ label: `${s.title} — ${s.artist}`, value: s.link }));
});
```

Up to ten rows; a label up to 100 characters, a value up to 500 with no line
break. **Look things up and do nothing else**: `request.from` is the asking
client's claim, not something the server checked (`../WIRE.md` §7), so the
place to act is the command, which is signed. The bot answers only the newest
question from each person, so a slow search does not land a stale list after
the right one. Suggestions travel over Realtime, so they need `listen` without
`{ realtime: false }`.

## Checked against the other implementation

```bash
npm test
```

`test/wire.test.ts` verifies this package against `test/wire_vectors.json`.
This package reproduces one of Rift's signatures byte for byte, derives the same
DM key, and opens a blob it sealed. Neither codebase reads the other; they meet
at one JSON file, which is the only arrangement in which "they agree" means
anything.

There was a Dart bot SDK too, and it is gone (BOTS.md §10) — it could never
publish audio, and it fell a feature behind every time this one gained something.
The second implementation that matters is the app itself, and it is still there.

That matters more than it sounds. A payload that differs by one character
stores fine, verifies as false, and renders as nothing: the bot watches it send
and nobody ever sees it. That failure is invisible in both codebases and
obvious in a vector.

## The contract

Two files here are **vendored from the Rift app repository** and must not be
edited in place:

| File | Generated by | Owns |
|---|---|---|
| `test/wire_vectors.json` | `tool/gen_wire_vectors.dart` | the numbers |
| `WIRE.md` | written by hand | the formats |

`rift_crypto` is the reference implementation. Its generator writes the app's
vectors and copies its `WIRE.md` here, both in one run, so a format change made
with both repositories checked out reaches this copy with it. A copy can still
fall behind when the app's `WIRE.md` changes without the generator being run
(it did, from Oct 28 to Nov 29 2026), so run it before releasing this package.

`WIRE.md` is the complete specification a second implementation has to match.
`BOTS.md` and `ARCHITECTURE.md` are referenced throughout the source for the
*reasoning* behind a rule; both live in the Rift app repository, and neither is
needed to write a bot.

## DMs

```ts
bot.onDirectMessage(async (dm) => {
  await bot.dms.reply(dm, `You said: ${dm.text}`);
});
await bot.listen(async () => {});   // one tick drives both
```

`example/dm_bot.ts` is the whole thing.

**A DM to a bot is private from the server too**, not just from every member —
it is sealed exactly like a DM between two people, and the bot is one of the two
ends. That makes it the only place a bot does real chat crypto: everything it
writes in a channel is signed but not sealed, because it holds no channel key.

The conversation key is derived, never distributed:

```
dmKey = HMAC-SHA256(X25519(myChatPrivate, theirChatPublic), "dm:v1")
```

Both ends compute the same bytes from opposite halves, so nothing is stored and
nothing is sent — the only thing published is a public key, which `listen` does
for you.

Incoming DMs are **opened and signature-checked before they reach your
handler**, and a row that fails either is dropped rather than passed on. A bot
acting on a message that is not from who it claims is the whole attack, and it
is not a decision worth leaving to each bot author. Commands and button presses
are checked the same way, against the signature the member's app puts on them.

A DM edited after it reached your handler reaches it again, with `editedAt`
set.

## Voice

```ts
const voice = await bot.joinVoice(channelId);
await voice.play(ffmpeg.stdout);   // signed 16-bit PCM, 48kHz stereo
await voice.leave();
```

`example/music_bot.ts` is the whole thing: `/play <url>` joins the channel you
are in, decodes with `ffmpeg`, and puts a Stop button on a panel.

**Playing music, say so:** `voice.play(pcm, { quality: 'music' })`. The default
is LiveKit's, made for a voice — about 32 kbps and DTX, which sends next to
nothing while it is quiet — and a song played through it came out dull and
smeared. `music` is 128 kbps stereo with DTX off. Stereo needs
`@joinrift/rtc-node` rather than LiveKit's `@livekit/rtc-node`, which never
tells the server a two-channel track is stereo, so everything it sends is
mono. Rift 1.5.0-beta.1 or newer plays the stereo; an older Rift plays it in
mono. Rift's
desktop clients play up to about 15 kHz (see the app's CALLS.md, *How a
call is played out on the desktop*), so that is the ceiling a listener hears
whatever is sent.

Each `play()` publishes a track and takes it down when it ends. One plays at a
time: a second `play()` while one runs is refused, and `voice.stop()` then
`voice.play(next)` is a skip, the new one waiting the moment it takes the
stopped one to take its track down. A stop ends the stream it was playing (a
Node stream is destroyed, which ends an `ffmpeg` writing into it) and empties
what was queued. Up to 0.2.3 every play left its track up, sending silence
until the bot left, and a stop then a play could run both songs at once.

`voice.stats()` hands back WebRTC's own figures for the connection — what is
actually going out, at what bitrate, with which codec settings. Look there
before guessing at settings when something sounds wrong.

**The room can end without the bot being told why.** A member's client acts on a
`dismiss: true` command by dropping the summon, and the server takes the bot out
of the room — in a private channel before the bot could even look the channel up.
`voice.closed` settles whenever the bot is out, by `leave()` or not, and
`voice.connected` says the same thing now. A closed connection cannot play again:
drop it, stop what was feeding it, and `joinVoice` afresh next time, as the
example does.

**A key rotation mid-call is followed.** Removing somebody from a channel
rotates its key, and the bot's key is derived from it. The members in the call
move to the new key within a second and seal the bot its own under it; the
server then rings the bot (`voice_key`, Rift self-host 1.9.1 or newer) and the
connection takes the new key. Without the ring, on an older server or from
`joinVoice(session, …)` outside a `Bot`, it reads its key again every 30
seconds. Either way what was in flight under the old key is lost, a beat of
silence. Earlier versions set the key once, at the join, and a bot playing
through a rotation went unheard until it joined again.

**Members see the bot come and go.** `joinVoice` tells the server's members
which channel the bot is in, and the connection tells them again when it
closes, for any reason. It is the same message a member's app sends when it
moves. Before 0.1.3 a bot said nothing, and a member's sidebar could keep
drawing it in a call it had left until that member restarted Rift. Call
`leave()` rather than just exiting: it resolves once members have been told.

**Calls are end-to-end encrypted**, and a bot is audible and deaf at the same
time. Two things hold that, and only the second is arithmetic:

- its token is minted `canSubscribe: false`, and
- it is given a **different key** from the members:

```
memberKey = channelKey
botKey    = HMAC-SHA256(channelKey, "voicebot:v1:<botId>")
```

Members hold the channel key, derive the bot's, and hear it. The bot is sealed
only its own, and HMAC does not run backwards — so it cannot reach the channel
key and cannot decrypt a single member's audio. Two bots in one call cannot
decrypt each other either.

With one shared room key none of that is expressible: encrypting is what makes a
bot audible, and the key that encrypts also decrypts (BOTS.md §2). Two keys and
a one-way function are what buy it.

**A music bot needs no grant.** Speaking was never the half that had to be
allowed. A bot that genuinely needs to listen — transcription, an AI that answers
out loud — is granted the channel key itself by an admin, per voice channel, and
the channel shows a marker saying so. That is a key grant with everything §6 says
about one: it cannot be taken back, only rotated past. Check `voice.canHear`
rather than wondering why no audio arrives.

A member's client is what seals the key, so a bot cannot be the first thing in a
channel. Until somebody has been in it, `get_channel_token` says so rather than
letting the bot join and publish frames nobody can open.

### Installing it

Media is `@joinrift/rtc-node`, an **optional peer dependency**, imported only by
`joinVoice`. A bot that answers `/echo` never loads a WebRTC stack.

```bash
npm install @joinrift/rtc-node  # in *your* bot's package
```

Inside this repo it is already a devDependency, because the examples need it —
a plain `npm install` is enough to run `music_bot.ts`. (Running
`npm install @joinrift/rtc-node` *here* does nothing: npm will not install a
package the root declares as an optional peer of itself.)

Decoding is yours. This package publishes PCM and has no opinion about codecs,
which is what keeps "a URL" an `ffmpeg` flag rather than a dependency tree.

## How a bot hears the server

`listen` holds one connection to the server's Realtime and joins the bot's own
topic, `user:<bot id>`, which nobody else may join. The database announces what
the bot may hear there: a message addressed to it, a button press, a DM, and
anything written in a channel it has been **granted**. Nothing else reaches it,
and what does is only ids — every read still goes through the same queries and
the same policies, so a broadcast can never widen what a bot sees.

A slow poll runs behind that, every 30 seconds by default (`pollMs`), and it is
the backstop rather than the delivery: a broadcast is best-effort, and a bot
that missed one and waited for the next would have stopped working without
saying so. `new Bot(session, 2000, { realtime: false })` goes back to polling
alone.

`listen` also joins the server's presence topic and announces the bot there,
which is what shows it as online in members' lists while it runs. Nothing is
read from that topic. A bot polling alone joins neither, so it shows as offline.

A session lasts an hour, and Realtime closes the bot's topics the second it
runs out. So `listen` signs in again five minutes before that and hands the
sockets the new token, and a topic the server closed anyway — a restart, a
token that ran out while the bot was asleep — is joined again and the bot
announced again. A bot that waited for a refusal instead went offline an hour
after every start (fixed in 0.2.1). The poll still signs in again on a 401, and
a call of your own can get one first — the machine slept through the renewal —
so catch a `BotError` with `isExpiredSession` (or `status === 401`), call
`bot.renewSession()`, and try once more. Calling `session.login()` instead
leaves the socket on the old token. An edge function answers 200 whatever went
wrong; its refusal's code is the error's `code` (`token_invalid`,
`not_authorized`, …), and `token_invalid` is given `status` 401 too.

A handler that throws is reported through `onError`, and the bot carries on with
what is next: nothing a handler, the poll or a renewal throws ends the process.
A command that arrives while a handler is still running is read as soon as it
returns, not at the next poll. Panel redraws and deletes fail, with the code
`not_found`, when the panel is gone.

Replies, panels and DMs need no announcement of their own — the database makes
it when the row is written, which is also why a bot's answers now appear for
members who have the channel open even when the bot writes them through the
REST API.

## Letting people find it

A finished bot can be listed in the central directory. A server admin
browses it from **Manage server → Bots → Browse bots**, or from **+ → Bots**
on the server rail. Listing is under **List a bot** in that browser, and needs
only a Rift account, not a server of your own: a name, a description, tags,
and a link to the source. Ten per account, delistable, withdrawable.

Nothing is verified, and the listing carries no invite — a bot has no address
for one to point at. Adding your bot is the *admin's* server minting a
single-use invite marked `is_bot` and handing the string to whoever runs the
program, which is exactly the `BotSession.join` at the top of this file.
Central never hears that it happened.

So the only thing on a listing anybody can check is the source link, and the
directory ranks on likes rather than installs for the same reason: an install
happens entirely on somebody else's server.

Publish `manifest` from the running bot and the listing can carry a copy, so
the browser shows your commands and your data-use sentence *before* somebody
installs — which is the one moment that sentence is still a decision.

## What this package does not do yet

- **Hearing a call.** The grant exists, the token honours it, and a granted bot
  holds the key where members encrypt, but this package has no `onAudio`:
  reading the frames is `@joinrift/rtc-node`'s API on `voice.room` for now.
- **Attachments.** A bot's reply is text or a panel, in a channel or a DM. A
  panel can show a picture (`uploadImage`), but a bot cannot attach a file to a
  message.
- **Speaking in a private channel it only *reads*.** A grant is read access; a
  seat is what lets a bot post. Give it a role with `channel_role_access` if it
  needs to answer in there.
