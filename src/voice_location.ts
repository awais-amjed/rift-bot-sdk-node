import { claimHerePayload, sign } from './crypto.ts';
import { BotError, type BotSession } from './session.ts';

/**
 * Where this bot is in voice, said the way a member's app says it.
 *
 * A member's sidebar draws who is in which voice channel from two things: a
 * roster read from LiveKit when the app connects, and a broadcast on
 * `voice:<server id>` each time somebody moves. A bot used to say nothing, so
 * it was drawn from the roster read alone. A member whose app connected before
 * the bot arrived did not see it come in, and one whose app read the roster
 * while the bot was there saw it stay after it left — online, so still
 * believed — until that member restarted the app. So a bot says where it is
 * on joining and on leaving, like everybody else.
 *
 * The message is the app's own (`VoiceLocations` in `rift-app`): `here`, with
 * `{v: 1, userId, channelId}`, a null channel meaning "in none", and `t` and
 * `sig`: the bot's signature over it, dated by the server's clock
 * (`WIRE.md` §9). The apps take an unsigned one only from an older SDK, and
 * will stop.
 */
export const VOICE_LOCATION_EVENT = 'here';
export const VOICE_LOCATION_VERSION = 1;

export function voiceLocationTopic(serverId: string): string {
  return `voice:${serverId}`;
}

export function voiceLocation(
  userId: string,
  channelId: string | null,
  signed?: { t: number; sig: string },
): { v: number; userId: string; channelId: string | null; t?: number; sig?: string } {
  return { v: VOICE_LOCATION_VERSION, userId, channelId, ...signed };
}

/**
 * The voice channels one session is connected to, oldest first.
 *
 * A member's app holds one channel per person, so a bot in two calls at once
 * can only be drawn in one of them. It is the newest: leaving that one moves
 * it to the one before, and only leaving the last says "in none".
 */
export class VoicePlaces {
  #channels: string[] = [];

  /** Joined [channelId]: where to say this bot is now. */
  enter(channelId: string): string {
    this.#channels.push(channelId);
    return channelId;
  }

  /** Left [channelId]: where to say this bot is now, or null for nowhere. */
  leave(channelId: string): string | null {
    const at = this.#channels.lastIndexOf(channelId);
    if (at >= 0) this.#channels.splice(at, 1);
    return this.#channels.at(-1) ?? null;
  }
}

/** How far from a reader's clock a signed `here` may be (`WIRE.md` §9). */
const HERE_WINDOW_MS = 120_000;

/**
 * The time to sign the next `here` with, at [now] by the server's clock:
 * later than [lastAt], or a reader takes it for a replay. Unless the last is
 * further ahead than any reader takes: dated by a clock since put right,
 * nobody took it, and every one after it would be refused too.
 */
function nextAt(now: number, lastAt: number): number {
  if (now > lastAt || lastAt - now > HERE_WINDOW_MS) return now;
  return lastAt + 1;
}

const places = new WeakMap<
  BotSession,
  { places: VoicePlaces; said: Promise<void>; lastAt: number }
>();

/**
 * Move this bot's place with [move] and tell the server's members.
 *
 * One message at a time per session, in order: a join and a quick leave sent
 * side by side could arrive the wrong way round and leave the bot drawn in a
 * call it had already left.
 *
 * Never throws. Losing this message is what every bot did before it existed,
 * and a member's next roster read puts it right; failing a join or a leave
 * over it would be worse.
 */
export function announcePlace(
  session: BotSession,
  move: (places: VoicePlaces) => string | null,
): Promise<void> {
  let entry = places.get(session);
  if (!entry) {
    entry = { places: new VoicePlaces(), said: Promise.resolve(), lastAt: 0 };
    places.set(session, entry);
  }
  const channelId = move(entry.places);
  const said = entry;
  entry.said = entry.said.then(() => {
    said.lastAt = nextAt(session.serverNowMs(), said.lastAt);
    return say(session, channelId, said.lastAt);
  });
  return entry.said;
}

async function say(session: BotSession, channelId: string | null, at: number): Promise<void> {
  const userId = session.userId;
  if (userId === null) return;
  const sig = sign(
    claimHerePayload(session.serverId, userId, at, channelId, false, null),
    session.identity.privateKey,
  );
  const send = () =>
    session.broadcast(
      voiceLocationTopic(session.serverId),
      VOICE_LOCATION_EVENT,
      voiceLocation(userId, channelId, { t: at, sig }),
    );
  try {
    await send();
  } catch (error) {
    // An hour into a song the session has run out. Once more, signed in again.
    if (!(error instanceof BotError) || error.status !== 401) return;
    try {
      await session.login();
      await send();
    } catch {
      // See above: the roster read is the fallback.
    }
  }
}
