import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHANNELS,
  FRAME_SAMPLES,
  SAMPLE_RATE,
  audioFrames,
} from '../src/audio_frames.ts';
import {
  VoiceConnection,
  channelKeyAnswer,
  followMediaKey,
  grantAllowsSubscribe,
  memberKeyIndex,
  type VoiceKeyRings,
} from '../src/voice.ts';
import { BotError } from '../src/session.ts';

/// What a bot may hear, and how what it says gets cut up.
///
/// Neither of these needs a WebRTC stack, which is the point of both being
/// reachable without one: the failures they describe are silent. A grant read
/// the wrong way round makes a bot debug an audio pipeline that was never the
/// problem, and a frame boundary off by two bytes is a click you can only hear.

const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * 2;

/** A stream that hands over the chunk sizes a pipe actually hands over. */
async function* chunks(...sizes: number[]) {
  let n = 0;
  for (const size of sizes) {
    const chunk = new Uint8Array(size);
    for (let i = 0; i < size; i++) chunk[i] = n++ & 0xff;
    yield chunk;
  }
}

async function collect(stream: AsyncIterable<Int16Array>): Promise<Int16Array[]> {
  const out: Int16Array[] = [];
  for await (const frame of stream) out.push(frame);
  return out;
}

test('a frame is 10ms of 48kHz stereo', () => {
  // LiveKit's own tick. Larger frames add latency to a skip; smaller ones spend
  // more time crossing the bridge than in the codec.
  assert.equal(SAMPLE_RATE, 48000);
  assert.equal(CHANNELS, 2);
  assert.equal(FRAME_SAMPLES, 480);
  assert.equal(FRAME_BYTES, 1920);
});

test('whole frames come out whole', async () => {
  const frames = await collect(audioFrames(chunks(FRAME_BYTES * 3)));
  assert.equal(frames.length, 3);
  for (const frame of frames) assert.equal(frame.length, FRAME_SAMPLES * CHANNELS);
});

test('a chunk boundary mid-frame carries into the next chunk', async () => {
  // The bug this guards: publishing what is left at the end of a chunk as a
  // short frame. It stores fine, plays, and clicks.
  const frames = await collect(audioFrames(chunks(FRAME_BYTES + 100, FRAME_BYTES - 100)));
  assert.equal(frames.length, 2);
  for (const frame of frames) assert.equal(frame.length, FRAME_SAMPLES * CHANNELS);
});

test('and the samples either side of that boundary are the ones that were sent', async () => {
  // Not just the right *number* of frames — the right bytes, in order. A carry
  // that dropped or repeated its tail would still produce two full frames.
  const [, second] = await collect(audioFrames(chunks(FRAME_BYTES + 2, FRAME_BYTES - 2)));
  const expected = new Uint8Array(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES; i++) expected[i] = (FRAME_BYTES + i) & 0xff;
  assert.deepEqual(
    new Uint8Array(second.buffer, second.byteOffset, FRAME_BYTES),
    expected,
  );
});

test('chunks smaller than a frame accumulate rather than each becoming one', async () => {
  const frames = await collect(audioFrames(chunks(...Array(8).fill(FRAME_BYTES / 4))));
  assert.equal(frames.length, 2);
});

test('a trailing partial frame is dropped, not padded', async () => {
  // Under 10ms at the end of a track. Padding it would mean inventing samples.
  const frames = await collect(audioFrames(chunks(FRAME_BYTES + 7)));
  assert.equal(frames.length, 1);
});

test('a frame does not alias the chunk it came from', async () => {
  // The helper above yields `Uint8Array`, whose `slice` copies. A real pipe
  // yields a Node `Buffer`, whose `slice` is an alias of `subarray` and shares
  // memory — so this is the shape that catches it, and the one every caller
  // actually passes. A frame sits in LiveKit's queue long after the chunk it
  // came from has been reused, and an aliased frame plays whatever landed
  // there next.
  const chunk = Buffer.alloc(FRAME_BYTES);
  chunk.fill(0x11);

  async function* one() {
    yield chunk;
  }
  const [frame] = await collect(audioFrames(one()));

  chunk.fill(0x77);
  assert.equal(frame[0], 0x1111, 'the frame changed when the chunk was reused');
});

test('an unaligned buffer is still cut into frames', async () => {
  // `new Int16Array(ab, byteOffset, …)` throws outright when the offset is odd,
  // and a Buffer handed out of Node's pool carries whatever offset the pool
  // had. Failing here would be an exception mid-track rather than a click.
  const backing = Buffer.alloc(FRAME_BYTES * 2 + 1);
  const odd = backing.subarray(1, 1 + FRAME_BYTES * 2);
  assert.equal(odd.byteOffset % 2, 1, 'the fixture must actually be misaligned');

  async function* one() {
    yield odd;
  }
  assert.equal((await collect(audioFrames(one()))).length, 2);
});

test('stopping ends the stream at the next chunk', async () => {
  let going = true;
  const stream = audioFrames(chunks(FRAME_BYTES, FRAME_BYTES, FRAME_BYTES), () => going);
  const out: Int16Array[] = [];
  for await (const frame of stream) {
    out.push(frame);
    going = false;
  }
  assert.equal(out.length, 1);
});

/** A LiveKit token with the given video grant, unsigned — only the claims are read. */
function tokenWith(video: unknown): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part({ video })}.signature`;
}

test('a bot with no grant is told it cannot hear', () => {
  assert.equal(grantAllowsSubscribe(tokenWith({ canPublish: true, canSubscribe: false })), false);
});

test('a granted bot is told it can', () => {
  assert.equal(grantAllowsSubscribe(tokenWith({ canPublish: true, canSubscribe: true })), true);
});

test('an absent flag means yes, which is what LiveKit does', () => {
  assert.equal(grantAllowsSubscribe(tokenWith({ canPublish: true })), true);
});

test('a token that cannot be read means no', () => {
  // Pessimism is the safe direction: it reports less than the bot has, never
  // more, and "cannot hear" is the answer that sends somebody to the admin
  // rather than into their own audio code.
  assert.equal(grantAllowsSubscribe('not a jwt'), false);
});

/** A room that can be ended from outside, the way the server ends one. */
class FakeRoom {
  #onDisconnected: (() => void) | null = null;
  async connect(): Promise<void> {}
  async getRtcStats(): Promise<unknown> {
    return [];
  }
  async disconnect(): Promise<void> {
    this.end();
  }
  once(_event: 'disconnected', listener: () => void): void {
    this.#onDisconnected = listener;
  }
  end(): void {
    const listener = this.#onDisconnected;
    this.#onDisconnected = null;
    listener?.();
  }
}

function connectionIn(room: FakeRoom): VoiceConnection {
  // Nothing here reaches the media module: `closed` is about the room alone.
  return new VoiceConnection('channel', false, {} as never, room, 0);
}

test('a room the server ends settles `closed`, and the connection says so', async () => {
  // F-23: a `/disconnect` in a private channel never reached the bot, which
  // kept a dead connection and failed every later `/play` there.
  const room = new FakeRoom();
  const voice = connectionIn(room);
  assert.equal(voice.connected, true);

  room.end();
  await voice.closed;
  assert.equal(voice.connected, false);
  await assert.rejects(voice.play(chunks(FRAME_BYTES)), /left its room/);
});

test('leaving settles `closed` too', async () => {
  const room = new FakeRoom();
  const voice = connectionIn(room);
  await voice.leave();
  await voice.closed;
  assert.equal(voice.connected, false);
});

/** A session that records what it was asked, on a server with or without the call. */
function keySession(url: string, hasRpc: boolean) {
  const asked: string[] = [];
  return {
    asked,
    session: {
      url,
      async rpc<T>(name: string, params: Record<string, unknown>): Promise<T> {
        asked.push(`rpc ${name} ${JSON.stringify(params)}`);
        if (!hasRpc) {
          throw new BotError('404: {"code":"PGRST202","message":"Could not find the function"}', 404);
        }
        return { my_voice_key: null, current_version: 1 } as T;
      },
      async callFunction(name: string, body: unknown) {
        asked.push(`fn ${name} ${JSON.stringify(body)}`);
        return { my_voice_key: null };
      },
    },
  };
}

test('a voice key is the database call on a server that has it', async () => {
  const { session, asked } = keySession('https://new.example', true);
  const answer = await channelKeyAnswer(session, 'c1');
  assert.equal(answer.current_version, 1);
  assert.deepEqual(asked, ['rpc my_channel_key {"p_channel":"c1"}']);
});

test('an older server is asked the edge function, and not the call again', async () => {
  const { session, asked } = keySession('https://old.example', false);
  await channelKeyAnswer(session, 'c1');
  await channelKeyAnswer(session, 'c1');
  assert.deepEqual(asked, [
    'rpc my_channel_key {"p_channel":"c1"}',
    'fn get_channel_key {"channel_id":"c1"}',
    'fn get_channel_key {"channel_id":"c1"}',
  ]);
});

test('a refusal from the call is not taken for an older server', async () => {
  const session = {
    url: 'https://refusing.example',
    async rpc<T>(): Promise<T> {
      throw new BotError('400: {"code":"P0001","message":"channel_not_found"}', 400);
    },
    async callFunction() {
      throw new Error('asked the function');
    },
  };
  await assert.rejects(channelKeyAnswer(session, 'c1'), /channel_not_found/);
});

/// A call following its media key (self-host 088). A rotation mid-call left a
/// bot encrypting under the old key, heard by nobody until it was summoned
/// again (live test, Nov 27 2026).

/** Rings the test sends by hand, and whether anybody still listens. */
function rings() {
  const listeners = new Set<(channelId: string) => void>();
  const subscribe: VoiceKeyRings = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { subscribe, ring: (channelId: string) => listeners.forEach((l) => l(channelId)), listeners };
}

/** The media key a bot holds at one version. */
function media(version: number, isChannelKey = false, tag = '') {
  return { key: Buffer.from(`key-${version}${tag}`), keyVersion: version, isChannelKey };
}

/** Keys the server has for this bot, newest last, and every read counted. */
function keys(...versions: number[]) {
  const state = { versions, reads: 0 };
  const read = async () => {
    state.reads++;
    const v = state.versions.at(-1);
    return v === undefined ? null : media(v);
  };
  return { state, read };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('a ring for its channel takes the newer key', async () => {
  const r = rings();
  const k = keys(13);
  const set: string[] = [];
  let end!: () => void;
  followMediaKey({
    channelId: 'voice', held: media(13), read: k.read,
    setKey: (m) => set.push(m.key.toString()),
    closed: new Promise((resolve) => { end = resolve; }),
    keyRings: r.subscribe, recheckMs: 60_000,
  });
  k.state.versions.push(14);
  r.ring('voice');
  await settle();
  assert.deepEqual(set, ['key-14']);
  end();
});

test('a ring for another channel reads nothing', async () => {
  const r = rings();
  const k = keys(13, 14);
  let end!: () => void;
  followMediaKey({
    channelId: 'voice', held: media(13), read: k.read, setKey: () => assert.fail('set'),
    closed: new Promise((resolve) => { end = resolve; }),
    keyRings: r.subscribe, recheckMs: 60_000,
  });
  r.ring('lounge');
  await settle();
  assert.equal(k.state.reads, 0);
  end();
});

test('a key no newer than the one held is not taken', async () => {
  const r = rings();
  const k = keys(13);
  let end!: () => void;
  followMediaKey({
    channelId: 'voice', held: media(13), read: k.read, setKey: () => assert.fail('set'),
    closed: new Promise((resolve) => { end = resolve; }),
    keyRings: r.subscribe, recheckMs: 60_000,
  });
  r.ring('voice');
  k.state.versions.push(12);
  r.ring('voice');
  await settle();
  assert.equal(k.state.reads >= 1, true);
  end();
});

test('with no ring at all, the recheck still finds it', async () => {
  const k = keys(13, 14);
  const set: string[] = [];
  let end!: () => void;
  followMediaKey({
    channelId: 'voice', held: media(13), read: k.read,
    setKey: (m) => set.push(m.key.toString()),
    closed: new Promise((resolve) => { end = resolve; }),
    recheckMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(set, ['key-14']);
  end();
});

test('a closed call stops listening and reading', async () => {
  const r = rings();
  const k = keys(13);
  let end!: () => void;
  const closed = new Promise<void>((resolve) => { end = resolve; });
  followMediaKey({
    channelId: 'voice', held: media(13), read: k.read, setKey: () => assert.fail('set'),
    closed, keyRings: r.subscribe, recheckMs: 5,
  });
  end();
  await closed;
  await settle();
  const reads = k.state.reads;
  k.state.versions.push(14);
  r.ring('voice');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(r.listeners.size, 0);
  assert.equal(k.state.reads, reads);
});

test('the same version sealed again as the other kind is taken', async () => {
  // A listening grant changed while the bot plays deletes its rows, and the
  // next member seals the other kind at the version it already had.
  const r = rings();
  let next = media(13);
  const set: boolean[] = [];
  let end!: () => void;
  followMediaKey({
    channelId: 'voice', held: media(13), read: async () => next,
    setKey: (m) => set.push(m.isChannelKey),
    closed: new Promise((resolve) => { end = resolve; }),
    keyRings: r.subscribe, recheckMs: 60_000,
  });
  r.ring('voice');
  await settle();
  assert.deepEqual(set, [], 'the same key again is not news');
  next = media(13, true, '-channel');
  r.ring('voice');
  await settle();
  assert.deepEqual(set, [true]);
  end();
});

test('a listener holds the channel key in the slot members encrypt in', () => {
  assert.equal(memberKeyIndex(1), 1);
  assert.equal(memberKeyIndex(16), 0);
  assert.equal(memberKeyIndex(35), 3);
});

/// Playing, against a stand-in for rtc-node: what is published and taken
/// down, and what a stop reaches.

class FakeSource {
  closed = false;
  cleared = 0;
  frames = 0;
  async captureFrame(): Promise<void> {
    if (this.closed) throw new Error('AudioSource is closed');
    this.frames++;
  }
  clearQueue(): void {
    this.cleared++;
  }
  async waitForPlayout(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
}

function fakeRtc() {
  const sources: FakeSource[] = [];
  return {
    sources,
    module: {
      AudioSource: class {
        constructor() {
          const source = new FakeSource();
          sources.push(source);
          return source;
        }
      },
      LocalAudioTrack: { createAudioTrack: () => ({}) },
      AudioFrame: class {},
      TrackPublishOptions: class {
        source = 0;
      },
      TrackSource: { SOURCE_MICROPHONE: 2 },
    },
  };
}

class PublishingRoom extends FakeRoom {
  published = new Set<string>();
  #next = 0;
  localParticipant = {
    publishTrack: async () => {
      const sid = `TR_${++this.#next}`;
      this.published.add(sid);
      return { sid };
    },
    unpublishTrack: async (sid: string) => {
      this.published.delete(sid);
    },
  };
}

/** A stream that hands over one frame and then waits, as a stalled ffmpeg does. */
async function* stalled(): AsyncGenerator<Uint8Array> {
  yield new Uint8Array(FRAME_BYTES);
  await new Promise(() => {});
}

test('a play takes its track down when it ends', async () => {
  const rtc = fakeRtc();
  const room = new PublishingRoom();
  const voice = new VoiceConnection('channel', false, rtc.module as never, room, 0);
  await voice.play(chunks(FRAME_BYTES * 3));
  assert.equal(rtc.sources[0].frames, 3);
  assert.equal(room.published.size, 0, 'every song left a track behind sending silence');
});

test('a stop reaches a play waiting on a stalled stream, and empties the queue', async () => {
  const rtc = fakeRtc();
  const room = new PublishingRoom();
  const voice = new VoiceConnection('channel', false, rtc.module as never, room, 0);
  const playing = voice.play(stalled());
  await settle();
  assert.equal(voice.playing, true);
  voice.stop();
  await playing;
  assert.equal(rtc.sources[0].cleared, 1);
  assert.equal(room.published.size, 0);
});

test('stop() then play() is a skip: the old play ends, the new one plays out', async () => {
  // One flag for every play let the stopped song carry on beside the next
  // one, and the old one's end then ended the new.
  const rtc = fakeRtc();
  const room = new PublishingRoom();
  const voice = new VoiceConnection('channel', false, rtc.module as never, room, 0);
  const first = voice.play(stalled());
  await settle();
  voice.stop();
  const second = voice.play(chunks(FRAME_BYTES * 2));
  await assert.rejects(voice.play(chunks(FRAME_BYTES)), /already playing/);
  await first;
  await second;
  assert.equal(rtc.sources.length, 2);
  assert.equal(rtc.sources[1].frames, 2, 'the new song played out');
  assert.equal(room.published.size, 0);
});

test('leaving during a play ends it cleanly rather than rejecting it', async () => {
  const rtc = fakeRtc();
  const room = new PublishingRoom();
  const voice = new VoiceConnection('channel', false, rtc.module as never, room, 0);
  const playing = voice.play(stalled());
  await settle();
  await voice.leave();
  await playing;
  assert.equal(voice.connected, false);
});
