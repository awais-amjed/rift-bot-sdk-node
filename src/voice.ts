import { BotError, type BotSession } from './session.ts';
import { unwrapKey, type Wrapped } from './sealed.ts';
import {
  CHANNELS,
  FRAME_SAMPLES,
  KEY_RING_SIZE,
  SAMPLE_RATE,
  audioFrames,
} from './audio_frames.ts';
import { announcePlace } from './voice_location.ts';

/**
 * A bot in a voice channel.
 *
 * **A bot publishes; it does not hear.** Two things hold that, and only the
 * second is arithmetic. The token is minted with `canSubscribe: false` unless
 * an admin granted listening. And the call is end-to-end
 * encrypted, so what a bot can decrypt is decided by which key it was given:
 *
 *     botKey = HMAC-SHA256(channelKey, "voicebot:v1:<botId>")
 *
 * Every member holds `channelKey` and derives `botKey`, so the room hears the
 * bot. The bot is sealed only `botKey`, and HMAC does not run backwards, so it
 * cannot reach `channelKey` — a music bot is audible and deaf at the same time,
 * which one shared room key cannot express (BOTS.md §2, §6b).
 *
 * A member's client seals that key; the bot never derives it and never sees the
 * channel key. Until some member has been in the channel, there is no key and
 * `get_channel_token` says so rather than letting the bot join inaudibly.
 *
 * The media itself is `@joinrift/rtc-node`'s, imported here and nowhere else and
 * only when {@link Bot.joinVoice} is called. That is why it is an optional
 * dependency rather than a real one: a bot that answers `/echo` should not
 * install a WebRTC stack it never loads, and most bots are that bot. It is
 * LiveKit's `@livekit/rtc-node` with native bindings that publish a
 * two-channel track in stereo; upstream's are always mono (`RIFT.md` in the
 * fork).
 */

/**
 * The ring slot a bot's media always occupies — see the note in `joinVoice`.
 * Members read a bot's key from here rather than from its version's slot.
 */
export const BOT_KEY_INDEX = 0;

/** Just enough of rtc-node's E2EE manager to put a key in the right slot. */
interface RtcE2EEManager {
  keyProvider?: { setSharedKey(key: Uint8Array, keyIndex: number): void };
}

/** The shape of `@joinrift/rtc-node` this file uses, so the rest stays typed. */
interface RtcModule {
  Room: new () => RtcRoom;
  AudioSource: new (sampleRate: number, channels: number) => RtcAudioSource;
  LocalAudioTrack: { createAudioTrack(name: string, source: RtcAudioSource): unknown };
  AudioFrame: new (
    data: Int16Array,
    sampleRate: number,
    channels: number,
    samplesPerChannel: number,
  ) => unknown;
  /** A protobuf message: the constructor takes its fields, nested ones as plain objects. */
  TrackPublishOptions: new (fields?: Record<string, unknown>) => { source: number };
  TrackSource: { SOURCE_MICROPHONE: number };
}

interface RtcRoom {
  connect(url: string, token: string, options?: unknown): Promise<void>;
  disconnect(): Promise<void>;
  /** rtc-node's `RoomEvent.Disconnected`, once — whoever ended the room. */
  once(event: 'disconnected', listener: () => void): unknown;
  localParticipant?: {
    publishTrack(track: unknown, options: unknown): Promise<{ sid?: string } | unknown>;
    unpublishTrack?(trackSid: string, stopOnUnpublish?: boolean): Promise<void>;
  };
  getRtcStats(): Promise<unknown>;
}

interface RtcAudioSource {
  captureFrame(frame: unknown): Promise<void>;
  clearQueue?(): void;
  waitForPlayout?(): Promise<void>;
  close?(): Promise<void>;
}

/** One {@link VoiceConnection.play}: its own stop, so a stop reaches only it. */
interface Play {
  stopped: boolean;
  stop(): void;
  readonly whenStopped: Promise<typeof STOPPED>;
  readonly done: Promise<void>;
  readonly source: RtcAudioSource;
}

/** What a wait raced against a stop answers when the stop won. */
const STOPPED: unique symbol = Symbol('stopped');

/** How long {@link VoiceConnection.leave} waits for a play to take its track down. */
const LEAVE_PLAY_WAIT_MS = 5_000;


export interface VoiceOptions {
  /**
   * Distinguishes two connections held by the same bot. Identity is
   * `<userId>~<deviceId>`, and a second connection reusing the first's id
   * disconnects it — so a bot playing in two channels at once needs two.
   * Defaults to the channel id, which is unique by construction.
   */
  deviceId?: string;

  /**
   * Hears a failure to follow the call's key while it lasts: a re-read that
   * was refused, a key that does not open. Without it they go to
   * `console.error`; {@link Bot.joinVoice} passes its own `onError`. Silent,
   * the next rotation left the bot unheard with nothing said.
   */
  onError?: (error: BotError) => void;
}

/** How {@link VoiceConnection.play} publishes. */
export interface PlayOptions {
  /**
   * `voice` (the default) leaves LiveKit's settings alone, which are made for
   * somebody talking: Opus at WebRTC's default of about 32 kbps, and DTX, which
   * sends next to nothing while it is quiet.
   *
   * `music` is 128 kbps stereo with DTX off. At the defaults a song came
   * through dull and smeared — the high end gone and every quiet passage
   * coded as near-silence — which is the first thing anybody playing music
   * into a call hears. RED, which sends each packet twice against loss, is off
   * too: at this bitrate it would double what every listener downloads, and
   * Opus has its own loss recovery.
   */
  quality?: 'voice' | 'music';
}

/** {@link PlayOptions} `music`: LiveKit's `MUSIC_HIGH_QUALITY_STEREO` preset. */
export const MUSIC_BITRATE = 128_000;

export class VoiceConnection {
  readonly channelId: string;

  /**
   * Whether this bot was granted listening here.
   *
   * Read from the token's own grant rather than from the table, because the
   * token is what LiveKit will actually enforce. Worth surfacing: a
   * transcription bot that was never granted would otherwise sit in the room
   * receiving nothing and look like a bug in its own audio pipeline.
   */
  readonly canHear: boolean;

  /**
   * Settles once the bot is out of the room, for any reason: {@link leave}, or
   * the server taking it out — a member's client dropping the summon on a
   * `dismiss: true` command, the bot's role losing the channel, the room
   * closing.
   *
   * The second kind is the one a bot cannot see coming. The command that
   * caused it may never reach the bot at all (a dismissal in a private channel
   * is acted on by the client first, and the summon it would look the channel
   * up by is already gone), so the connection is the only thing that knows. A
   * bot holding connections in a map drops this one here and stops whatever
   * fed it; a closed connection cannot play again — join anew.
   *
   * Members are told the bot left either way (`voice_location.ts`).
   */
  readonly closed: Promise<void>;

  readonly #rtc: RtcModule;
  readonly #room: RtcRoom;
  /** The play running, or on its way out after a stop. */
  #current: Play | null = null;
  #connected = true;
  /** Telling members this bot left, once it has. */
  #saidLeft: Promise<void> = Promise.resolve();

  /**
   * Which slot in LiveKit's key ring this bot's key occupies.
   *
   * Always {@link BOT_KEY_INDEX}, never `keyVersion % KEY_RING_SIZE` — see the
   * note in {@link joinVoice}. It used to report the version's slot, which is
   * where a *member's* key goes and is not where this one is, so anybody who
   * trusted it was reading a number the frame cryptor disagreed with.
   */
  readonly keyIndex: number;

  constructor(
    channelId: string,
    canHear: boolean,
    rtc: RtcModule,
    room: RtcRoom,
    keyIndex: number,
    session: BotSession | null = null,
  ) {
    this.channelId = channelId;
    this.canHear = canHear;
    this.#rtc = rtc;
    this.#room = room;
    this.keyIndex = keyIndex;
    this.closed = new Promise((resolve) => {
      room.once('disconnected', () => {
        this.#connected = false;
        // Settling `closed` ends a running {@link play} at once, rather than
        // leaving it to fail on a source the room has already torn down.
        if (session) this.#saidLeft = announcePlace(session, (p) => p.leave(channelId));
        resolve();
      });
    });
  }

  /** Whether the bot is still in the room. See {@link closed}. */
  get connected(): boolean {
    return this.#connected;
  }

  /**
   * The room, `@joinrift/rtc-node`'s `Room`, for anything this class does not
   * wrap: a bot allowed to hear reads its members' tracks here.
   */
  get room(): unknown {
    return this.#room;
  }

  /**
   * Publish signed 16-bit little-endian PCM at 48kHz stereo, and resolve when
   * it runs out or {@link stop} is called.
   *
   * Anything that yields `Buffer`s works — an `ffmpeg` child process's stdout
   * is the usual one, and it is what turns "a URL" into something publishable
   * without this package having an opinion about codecs.
   *
   * Each play publishes a track and takes it down when it ends. One at a
   * time: a second `play` while one runs is refused, and one after a
   * {@link stop} waits the moment it takes the stopped one to take its track
   * down, so `stop()` then `play(next)` is a skip.
   *
   * The cutting into frames is [audioFrames], which is where the carry between
   * chunks lives.
   */
  async play(pcm: AsyncIterable<Uint8Array>, options: PlayOptions = {}): Promise<void> {
    if (!this.#connected) throw new BotError('this connection has left its room');
    const previous = this.#current;
    if (previous && !previous.stopped) throw new BotError('already playing on this connection');
    // A stopped play on its way out: its track comes down first.
    if (previous) await previous.done;
    if (this.#current && !this.#current.stopped) {
      throw new BotError('already playing on this connection');
    }
    if (!this.#connected) throw new BotError('this connection has left its room');
    const participant = this.#room.localParticipant;
    if (!participant) {
      throw new BotError('@joinrift/rtc-node gave this room no local participant to publish as');
    }

    let stopped!: (value: typeof STOPPED) => void;
    const whenStopped = new Promise<typeof STOPPED>((resolve) => { stopped = resolve; });
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    const source = new this.#rtc.AudioSource(SAMPLE_RATE, CHANNELS);
    const play: Play = {
      stopped: false,
      stop() {
        play.stopped = true;
        stopped(STOPPED);
      },
      whenStopped,
      done,
      source,
    };
    this.#current = play;
    const closed: Promise<typeof STOPPED> = this.closed.then((): typeof STOPPED => STOPPED);
    // Every wait is raced against the stop and the room closing, a stalled
    // stream's included. One flag shared by every play, checked once a chunk,
    // let a stopped song carry on under the next one, or end it.
    const unlessStopped = <T>(work: Promise<T>) => Promise.race([work, whenStopped, closed]);

    let sid: string | undefined;
    const frames = audioFrames(pcm)[Symbol.asyncIterator]();
    try {
      const track = this.#rtc.LocalAudioTrack.createAudioTrack('audio', source);
      const publish = new this.#rtc.TrackPublishOptions(
        options.quality === 'music'
          ? { audioEncoding: { maxBitrate: BigInt(MUSIC_BITRATE) }, dtx: false, red: false }
          : {},
      );
      publish.source = this.#rtc.TrackSource.SOURCE_MICROPHONE;
      const publication = await participant.publishTrack(track, publish);
      sid = (publication as { sid?: string } | undefined)?.sid;

      for (;;) {
        const next = await unlessStopped(frames.next());
        if (next === STOPPED || next.done || play.stopped || !this.#connected) break;
        const captured = await unlessStopped(
          source.captureFrame(new this.#rtc.AudioFrame(next.value, SAMPLE_RATE, CHANNELS, FRAME_SAMPLES)),
        );
        if (captured === STOPPED) break;
      }
      // What is queued plays out, unless a stop comes meanwhile.
      if (!play.stopped && this.#connected && source.waitForPlayout) {
        await unlessStopped(source.waitForPlayout());
      }
    } finally {
      if (play.stopped || !this.#connected) {
        // Ends the stream: a Node stream is destroyed, which ends an ffmpeg
        // writing into it. Not awaited: a stream stalled mid-read answers
        // only once it reads again.
        void frames.return?.(undefined)?.catch(() => {});
      }
      // Taken down, or every song left a track behind sending silence, and
      // every member's client one more subscription, until the bot left.
      if (sid && this.#connected) {
        await participant.unpublishTrack?.(sid).catch(() => {});
      }
      await source.close?.().catch(() => {});
      if (this.#current === play) this.#current = null;
      finished();
    }
  }

  /**
   * Stop the current {@link play} now, what is queued included. The play's
   * stream is ended (a Node stream is destroyed).
   */
  stop(): void {
    const play = this.#current;
    if (!play || play.stopped) return;
    play.stop();
    try {
      play.source.clearQueue?.();
    } catch {
      // Closed already: nothing queued to clear.
    }
  }

  /** Whether a {@link play} is running that has not been stopped. */
  get playing(): boolean {
    return this.#current !== null && !this.#current.stopped;
  }

  /**
   * WebRTC's own numbers for this connection: what is actually being sent —
   * bitrate, codec and its parameters, packets lost. The place to look when
   * the audio sounds wrong, before guessing at settings.
   */
  stats(): Promise<unknown> {
    return this.#room.getRtcStats();
  }

  /**
   * Leave the call. Resolves once members have been told, so a bot that
   * leaves and then exits does not take the message down with it.
   */
  async leave(): Promise<void> {
    // The play is stopped and waited for, not its source closed under it:
    // closed, its next frame threw "AudioSource is closed" and every ordinary
    // leave rejected the play.
    const play = this.#current;
    this.stop();
    if (play) {
      await Promise.race([play.done, new Promise((resolve) => setTimeout(resolve, LEAVE_PLAY_WAIT_MS))]);
    }
    await this.#room.disconnect();
    await this.closed;
    await this.#saidLeft;
  }
}

/**
 * Connect to a channel's room.
 *
 * The token comes from `get_channel_token`, the same edge function the app
 * calls — there is no bot path here either, which is what stops the two
 * drifting. The function decides what the token may do; this only reads it back.
 */
export async function joinVoice(
  session: BotSession,
  channelId: string,
  options: VoiceOptions = {},
  keyRings?: VoiceKeyRings,
): Promise<VoiceConnection> {
  const rtc = await loadRtc();

  // The media key first: without it the bot would connect, publish frames
  // nobody can decrypt, and look like a working bot that everyone has muted.
  const media = await mediaKey(session, channelId);

  const data = await session.callFunction('get_channel_token', {
    channel_id: channelId,
    device_id: options.deviceId ?? channelId,
  });
  const token = data.token as string;
  // A server with more than one region holds each call on one node, and the
  // token is signed for that node alone: any other answers "invalid API key".
  // The reply says which, so the default is only for a server too old to.
  const url = typeof data.livekit_url === 'string' && data.livekit_url
    ? data.livekit_url
    : await livekitUrl(session);

  const room = new rtc.Room();
  await room.connect(url, token, {
    autoSubscribe: true,
    e2ee: { keyProviderOptions: { sharedKey: media.key } },
  });

  // Shared-key mode is right for a bot and only for a bot: it publishes with
  // one key and subscribes to nothing it could decrypt anyway. Members run in
  // per-participant mode, which is what lets them hold a different key for the
  // bot than for each other.
  //
  // **A bot always encrypts in slot 0**, whatever version its key is, and that
  // is not a choice — it is what this SDK is able to do. A frame cryptor is
  // created when its track is published and keeps the index it was born with;
  // moving it needs `FrameCryptor.setKeyIndex`, which throws in
  // `@livekit/rtc-node` because the FFI request it builds omits a `track_sid`
  // the native side requires. Trying and failing is worse than not trying: it
  // leaves the bot inaudible with a stack trace instead of a rule.
  //
  // So the rule is the slot, and Rift's clients read a bot's key from 0 for
  // exactly this reason (`livekit_e2ee.dart`). Slot 0 is where `connect` put it
  // via `keyProviderOptions.sharedKey`; this is the same key again, said out
  // loud, so the agreement is written down in both places rather than resting
  // on a default.
  const manager = (room as unknown as { e2eeManager?: RtcE2EEManager }).e2eeManager;
  const provider = manager?.keyProvider;
  if (!provider) {
    // Through a cast, so a release that moved it would otherwise fail
    // nowhere: the key set at connect, and no rotation followed after it.
    await room.disconnect().catch(() => {});
    throw new BotError('@joinrift/rtc-node has no key provider where this SDK looks for one');
  }
  holdMediaKey(provider, media);

  const connection = new VoiceConnection(
    channelId,
    grantAllowsSubscribe(token),
    rtc,
    room,
    BOT_KEY_INDEX,
    session,
  );
  const onError = options.onError ?? ((error: BotError) => console.error(`[rift] ${error.message}`));
  followMediaKey({
    channelId,
    held: media,
    read: async () => {
      try {
        return await readMediaKey(session, channelId);
      } catch (error) {
        // A call outside `Bot.listen` has nobody renewing its session, and
        // an hour in every read was refused: sign in again once, here.
        if (!(error instanceof BotError && error.isExpiredSession)) throw error;
        await session.login();
        return readMediaKey(session, channelId);
      }
    },
    setKey: (key) => holdMediaKey(provider, key),
    closed: connection.closed,
    keyRings,
    onError: (error) =>
      onError(error instanceof BotError ? error : new BotError(`following the call's key: ${String(error)}`)),
  });
  // Not awaited: members hearing of the arrival a moment late is no reason
  // to hold the first song back.
  void announcePlace(session, (p) => p.enter(channelId));
  return connection;
}

/** This bot's media key in one channel, and what kind it is. */
export interface MediaKey {
  key: Buffer;
  keyVersion: number;
  /** The channel key itself, sealed to a bot allowed to hear. */
  isChannelKey: boolean;
}

/**
 * Put a media key where it is used: slot 0, which the bot's own frames carry,
 * and, when it is the channel key, the slot members encrypt in at its version.
 * A bot allowed to hear held it in slot 0 alone, so it subscribed to everyone
 * and decrypted no one at fifteen versions in sixteen.
 */
function holdMediaKey(
  provider: { setSharedKey(key: Uint8Array, keyIndex: number): void },
  media: MediaKey,
): void {
  provider.setSharedKey(media.key, BOT_KEY_INDEX);
  if (media.isChannelKey) provider.setSharedKey(media.key, memberKeyIndex(media.keyVersion));
}

/** The slot members encrypt their own frames in at a key version. Exported for its test. */
export function memberKeyIndex(version: number): number {
  return ((version % KEY_RING_SIZE) + KEY_RING_SIZE) % KEY_RING_SIZE;
}

/**
 * What the database rings on the bot's own topic when a member seals it a
 * media key (self-host 088): `{channel_id, key_version}`, never the key.
 */
export const VOICE_KEY_EVENT = 'voice_key';

/**
 * The channels a member just sealed this bot a media key in, as the bot hears
 * them on its own topic (`voice_key`, self-host 088): subscribe a listener,
 * get back the way to stop.
 */
export type VoiceKeyRings = (listener: (channelId: string) => void) => () => void;

/**
 * How often a bot in a call reads its media key again with no ring to say it
 * changed: the backstop for a ring that never arrived, as the message poll is
 * for messages. A ring is how it normally hears, within a second.
 */
export const MEDIA_KEY_RECHECK_MS = 30_000;

/**
 * Keep a call on the newest media key for as long as it lasts.
 *
 * A channel's key rotates when somebody is removed, and the members move the
 * room to the new one within a second and seal this bot its media key under
 * it: from then on they read the bot's frames with the new key, in the one
 * slot a bot has. A bot still encrypting under the old one is heard by nobody
 * (found live Nov 27 2026, silent until summoned again). So the key is read
 * again when a member seals one and every {@link MEDIA_KEY_RECHECK_MS} in case
 * that ring was lost, and taken only when it is newer: a ring names nothing to
 * believe, it only says when to look, and what is read comes through the same
 * rules as at the join.
 *
 * The old key is overwritten in place rather than added beside it, because a
 * bot's frames always carry slot 0; what was in flight under it is lost,
 * which is the beat of silence a bot hears at a rotation.
 *
 * A key sealed again at the same version is taken too when it differs: a
 * listening grant changed while the bot plays deletes its rows, and the next
 * member seals the other kind at the version it already had.
 *
 * Exported for its test.
 */
export function followMediaKey(follow: {
  channelId: string;
  held: MediaKey;
  read: () => Promise<MediaKey | null>;
  setKey: (key: MediaKey) => void;
  closed: Promise<void>;
  keyRings?: VoiceKeyRings;
  recheckMs?: number;
  onError?: (error: unknown) => void;
}): void {
  let held = follow.held;
  let reading = false;
  let again = false;
  let open = true;
  const look = async (): Promise<void> => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        const newer = await follow.read();
        const differs = (a: MediaKey, b: MediaKey) =>
          a.isChannelKey !== b.isChannelKey || !a.key.equals(b.key);
        if (
          open &&
          newer &&
          (newer.keyVersion > held.keyVersion ||
            (newer.keyVersion === held.keyVersion && differs(newer, held)))
        ) {
          follow.setKey(newer);
          held = newer;
        }
      } while (again && open);
    } catch (error) {
      follow.onError?.(error);
    } finally {
      reading = false;
    }
  };
  const timer = setInterval(() => void look(), follow.recheckMs ?? MEDIA_KEY_RECHECK_MS);
  // A bot that is only waiting on this should still be able to exit.
  timer.unref?.();
  const unsubscribe = follow.keyRings?.((channelId) => {
    if (channelId === follow.channelId) void look();
  });
  void follow.closed.then(() => {
    open = false;
    clearInterval(timer);
    unsubscribe?.();
  });
}

/** How long {@link mediaKey} waits for a member to seal one, and how often. */
const MEDIA_KEY_WAIT_MS = 15_000;
const MEDIA_KEY_POLL_MS = 500;

/**
 * The key this bot's media is encrypted with in [channelId], and its ring slot.
 *
 * Sealed by a member and read back here — the bot cannot derive it, which is
 * the point: it is a one-way function of a channel key the bot does not have.
 *
 * **Waited for, not merely asked for.** The summon is what *causes* the
 * sealing: a member's client sees it and seals in response. So the first
 * `/play` into a channel is a race this end always used to lose — measured at
 * 0.7 s between the summon landing and the key appearing, with the bot having
 * asked once in between and given up. That is not an edge case, it is every
 * bot's first summon into every channel.
 *
 * It still gives up, because waiting cannot help when there is nobody there to
 * seal: a channel no member has opened has no key and will not grow one.
 */
async function mediaKey(session: BotSession, channelId: string): Promise<MediaKey> {
  const deadline = Date.now() + MEDIA_KEY_WAIT_MS;
  for (;;) {
    const media = await readMediaKey(session, channelId);
    if (media) return media;
    if (Date.now() >= deadline) {
      throw new BotError(
        'No media key for this channel after waiting. A member has to be ' +
          'there to seal one — their client is what does it, in answer to the ' +
          'summon, and nobody answered.',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, MEDIA_KEY_POLL_MS));
  }
}

/** The newest media key sealed for this bot in [channelId], if any. One read. */
async function readMediaKey(session: BotSession, channelId: string): Promise<MediaKey | null> {
  const data = await channelKeyAnswer(session, channelId);
  const sealed = data.my_voice_key as
    | (Wrapped & { key_version: number; is_channel_key?: boolean })
    | null;
  if (!sealed) return null;
  return {
    key: unwrapKey(session.chatIdentity, sealed),
    keyVersion: sealed.key_version,
    isChannelKey: sealed.is_channel_key === true,
  };
}

/** Servers without `my_channel_key`, which are asked the edge function from then on. */
const keyByFunction = new Set<string>();

/**
 * This bot's answer about [channelId]'s keys: `my_channel_key`, one database
 * call, on a server that has it (self-host 1.9.1), and the `get_channel_key`
 * edge function, which answers the same, on one that does not.
 *
 * Exported for its test.
 */
export async function channelKeyAnswer(
  session: Pick<BotSession, 'url' | 'rpc' | 'callFunction'>,
  channelId: string,
): Promise<Record<string, unknown>> {
  if (!keyByFunction.has(session.url)) {
    try {
      return (
        (await session.rpc<Record<string, unknown> | null>('my_channel_key', {
          p_channel: channelId,
        })) ?? {}
      );
    } catch (err) {
      if (!(err instanceof BotError && err.status === 404 && err.message.includes('PGRST202'))) {
        throw err;
      }
      keyByFunction.add(session.url);
    }
  }
  return session.callFunction('get_channel_key', { channel_id: channelId });
}

/**
 * Where this server's LiveKit lives, for a server whose token reply does not
 * say (one from before voice regions).
 *
 * On the server's own `servers` row, which every member can read — the API
 * secret is the part that is hidden, and a bot never needs it because it never
 * mints its own token.
 */
async function livekitUrl(session: BotSession): Promise<string> {
  const rows = await session.select<{ livekit_url: string }>(
    `servers?select=livekit_url&id=eq.${session.serverId}`,
  );
  const url = rows[0]?.livekit_url;
  if (!url) throw new BotError('this server has no LiveKit URL configured');
  return url;
}

/**
 * `video.canSubscribe` out of the LiveKit JWT, which defaults to true.
 *
 * Exported for its test. Unreadable is false, not true: a bot told it can hear
 * when it cannot spends its time debugging its audio pipeline, and one told it
 * cannot when it can is merely pessimistic.
 */
export function grantAllowsSubscribe(token: string): boolean {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
    );
    return payload?.video?.canSubscribe !== false;
  } catch {
    return false;
  }
}

/**
 * `@joinrift/rtc-node`, or an error that says what to install.
 *
 * A bare "Cannot find module" from a dynamic import inside a dependency is one
 * of the less helpful things a runtime says, and the fix here is one command.
 */
async function loadRtc(): Promise<RtcModule> {
  try {
    return (await import('@joinrift/rtc-node')) as unknown as RtcModule;
  } catch (error) {
    // "Not installed" only when it is not: on Alpine, or with a native binding
    // missing or mismatched, the package is there and the import fails all
    // the same, and telling the author to install it hid the real error.
    const e = error as { code?: string; message?: string };
    const missing =
      (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'MODULE_NOT_FOUND') &&
      (e.message ?? '').includes('@joinrift/rtc-node');
    throw new BotError(
      missing
        ? 'Voice needs @joinrift/rtc-node, which this package does not install by ' +
            'default. Run: npm install @joinrift/rtc-node'
        : `@joinrift/rtc-node is installed but would not load: ${e.message ?? String(error)}`,
      undefined,
      { cause: error },
    );
  }
}
