import { createHash, randomBytes } from 'node:crypto';

import { signedPayload, sign } from './crypto.ts';
import { imageInfo } from './image.ts';
import { BotError, renewDelayMs, type BotSession } from './session.ts';
import { VOICE_KEY_EVENT, joinVoice, type VoiceConnection, type VoiceOptions } from './voice.ts';
import { DirectMessages, type DirectMessage } from './dm.ts';
import { SenderKeys } from './verify.ts';
import { RealtimeListener } from './realtime.ts';
import { ChannelReader, type ChannelMessage } from './channel.ts';
import {
  parseSuggestRequest,
  suggestionsPayload,
  SUGGEST_EVENT,
  SUGGESTIONS_EVENT,
  type Suggestion,
  type SuggestRequest,
} from './suggest.ts';

/** One command, or one press, as the bot receives it. */
export interface BotMessage {
  readonly id: number;
  readonly channelId: string;
  readonly senderId: string;
  /** The whole line typed, slash included — the SDK does not split arguments,
   *  because only the bot knows what its arguments mean. */
  readonly text: string;
  /** Set when this is a press on a panel: the button's own action id. */
  readonly actionId?: string;
  /** The chosen option's value, for a menu. Absent for a button. */
  readonly actionValue?: string;
  /** The panel that was pressed, for editing it back. */
  readonly panelId?: number;
}

/** Whether somebody pressed something rather than typed something. */
export function isAction(message: BotMessage): boolean {
  return message.actionId !== undefined;
}

/** The verb, lower-cased and without the slash — `/Play a song` → `play`. */
export function command(message: BotMessage): string {
  const body = message.text.trim();
  if (!body.startsWith('/')) return '';
  const end = body.search(/\s/);
  return (end === -1 ? body.slice(1) : body.slice(1, end)).toLowerCase();
}

/** Everything after the verb, trimmed. Empty for a bare command. */
export function args(message: BotMessage): string {
  const body = message.text.trim();
  const end = body.search(/\s/);
  return end === -1 ? '' : body.slice(end).trim();
}

/** One block of a panel. See `WIRE.md` §5 for the vocabulary. */
export type PanelBlock = Record<string, unknown>;

export interface PanelOptions {
  /**
   * A member's user id: only they see the panel. Check a press on it came from
   * them all the same — nothing stops another member naming a panel id they
   * cannot see.
   */
  readonly onlyFor?: string;

  /**
   * This is the bot's current panel — a player while it plays. Rift draws it in
   * the bar above the channel's message box rather than in the history, while
   * the bot is connected, so it does not scroll away. Redraw with `live: false`
   * (or leave it out) when it stops being current. WIRE.md §5.
   */
  readonly live?: boolean;

  /**
   * The voice channel a live panel plays to. It is then the call's: everyone
   * who can see that channel may read and press it, even from outside the
   * channel it was posted in, and Rift shows it to the people in the call in
   * every channel they read. Check a press came from somebody in the call all
   * the same. Ignored without `live`; a server from before it ignores it too,
   * and keeps the panel to its channel's readers. WIRE.md §5.
   */
  readonly call?: string;
}

/** How a redraw marks the panel. See {@link PanelOptions.live} and {@link PanelOptions.call}. */
export interface EditPanelOptions {
  readonly live?: boolean;
  readonly call?: string;
}

/**
 * How far behind its cursor a command or DM read looks again. Ids are taken
 * when a row is inserted and seen when it commits, so 101 can be read before
 * 100 commits; a cursor at 101 skipped 100 for good. Smaller than
 * {@link PAGE}, so the stretch looked at again can never fill a read.
 */
const OVERLAP = 100;

/** The most command rows one read asks for. */
const PAGE = 500;

/** At most this many askers' suggestions are worked out at once: who asks is
 *  the asking client's claim, and one member naming a fresh asker each time
 *  started a lookup for every one. */
const MAX_SUGGESTING = 8;

/** What the database rings when a channel message is edited or deleted. */
const MESSAGE_CHANGED_EVENT = 'message_changed';
/** The same for a DM. */
const DM_CHANGED_EVENT = 'dm_changed';

/**
 * A cursor that looks back {@link OVERLAP} ids and remembers what it handed on
 * there, so nothing is delivered twice. Never behind where it started: what
 * was there before `listen` is a backlog, not news.
 */
class Cursor {
  start: number;
  after: number;
  readonly delivered = new Set<number>();

  constructor(after = 0) {
    this.start = after;
    this.after = after;
  }

  /** Where the next read starts. */
  get floor(): number {
    return Math.max(this.after - OVERLAP, this.start);
  }

  /** Whether [id] is new; marks it delivered. */
  take(id: number): boolean {
    if (id <= this.floor || this.delivered.has(id)) return false;
    this.delivered.add(id);
    this.after = Math.max(this.after, id);
    for (const old of this.delivered) if (old <= this.floor) this.delivered.delete(old);
    return true;
  }

  /** Move past rows a read looked at and left out: they never open. */
  readTo(id: number): void {
    this.after = Math.max(this.after, id);
  }
}

/** The edit each message was last handed on at, so a ring for something else
 *  about it (a reaction, a pin) hands nothing on. */
class Edits {
  readonly #seen = new Map<number, string>();

  isNew(id: number, editedAt: string): boolean {
    if (this.#seen.get(id) === editedAt) return false;
    if (this.#seen.size >= 1000) this.#seen.clear();
    this.#seen.set(id, editedAt);
    return true;
  }
}

/** A panel row's `blocks` column: `live` only when it is, and `call` only on a live one. */
function panelBlocks(blocks: PanelBlock[], options: EditPanelOptions): Record<string, unknown> {
  if (!options.live) return { v: 1, blocks };
  return options.call ? { v: 1, live: true, call: options.call, blocks } : { v: 1, live: true, blocks };
}

/**
 * A running bot: poll for what it is addressed, answer it.
 *
 * **It only ever sees what it was addressed.** That is not this class being
 * careful — `messages_select` will not return anything else, so a bug here
 * cannot widen it, and neither can a bug in your bot. What the class saves you
 * is the same two queries and the same signature every time.
 */
export class Bot {
  readonly session: BotSession;

  /// How often the backstop poll runs. Not the way messages normally arrive —
  /// see [listen] — which is why it is half a minute rather than two seconds.
  readonly pollMs: number;

  /// Null when [listen] was told not to use Realtime.
  #realtime: RealtimeListener | null = null;
  /** The calls this bot is in, told when a member seals it a media key. */
  readonly #voiceKeyListeners = new Set<(channelId: string) => void>();
  /// The server's presence topic, where the bot says it is running — the dot
  /// beside it in a member's list. Nothing is read from it.
  #presence: RealtimeListener | null = null;
  readonly #useRealtime: boolean;

  /// Set while a drain is queued from a broadcast, so a burst of them — a
  /// message, its reaction, an edit — costs one pass rather than one each.
  #queued: ReturnType<typeof setTimeout> | null = null;

  #commands = new Cursor();
  #dmCursor = new Cursor();
  readonly #dmEdits = new Edits();
  /** Edits rung since the last pass, for it to read again. */
  #rung: { messages: { channelId: string; id: number }[]; dms: number[] } = { messages: [], dms: [] };
  readonly #senders: SenderKeys;
  #timer: NodeJS.Timeout | null = null;
  /// When the session is signed in again, a little before it runs out.
  #renewal: NodeJS.Timeout | null = null;

  /// Direct messages, which are the one thing a bot both opens and seals. See
  /// [DirectMessages] — they are held apart from channel replies because the
  /// two have different reach, and mixing up which one an answer went to is the
  /// mistake worth making impossible.
  readonly dms: DirectMessages;

  /// One tick at a time. `setInterval` does not wait for the previous callback,
  /// so a slow handler — or a slow network — lets two ticks run the same query
  /// before either advances `#lastSeen`, and the same message is delivered
  /// twice. For a bot that echoes, that is a duplicate; for one that awards a
  /// point or plays a track, it is a wrong answer. Found by pressing a button
  /// once and watching a poll go up by two.
  #draining = false;
  /** Set by a drain asked for while one runs, for that one to go round again:
   *  thrown away, a command committed after its read waited for the next
   *  poll, half a minute. */
  #again = false;

  #onDirectMessage: ((message: DirectMessage) => void | Promise<void>) | null = null;

  #onError: ((error: BotError) => void) | null = null;

  #onSuggest: ((request: SuggestRequest) => Suggestion[] | Promise<Suggestion[]>) | null = null;

  /// Per asker: whether a suggestion is being worked out, and the newest
  /// request that came in meanwhile. Someone typing fast sends one per pause;
  /// only the last is worth answering, and answering each in turn would land
  /// a stale menu after the right one.
  readonly #suggesting = new Map<string, SuggestRequest | null>();

  /// Channels this bot was granted and is reading, by id, each with its own
  /// cursor. A cursor per channel rather than one shared: they advance
  /// independently, and one channel stalled on an unsealed rotation must not
  /// hold up another.
  readonly #watched = new Map<
    string,
    {
      reader: ChannelReader;
      lastSeen: number;
      handler: (message: ChannelMessage) => void | Promise<void>;
      edits: Edits;
    }
  >();

  /**
   * [pollMs] is the backstop, not the delivery: with Realtime on, a message
   * arrives when the database announces it, and the poll is what catches
   * anything a dropped frame lost. Pass `{ realtime: false }` to go back to
   * polling alone, and then a short [pollMs] is what you want again.
   */
  constructor(session: BotSession, pollMs = 30_000, options: { realtime?: boolean } = {}) {
    this.session = session;
    this.pollMs = pollMs;
    this.#useRealtime = options.realtime ?? true;
    this.dms = new DirectMessages(session);
    this.#senders = new SenderKeys(session);
  }

  /**
   * Answer direct messages too.
   *
   * Best before {@link listen}; added after, it hears what arrives from then
   * on. A DM edited after it was handed on is handed on again, with
   * `editedAt` set. A DM to a bot is private from the *server* as
   * well as from every member (BOTS.md §3) — it is sealed to the two of you and
   * nothing else can read it, which is exactly why it is the one place a bot
   * does real chat crypto rather than writing plaintext.
   */
  onDirectMessage(handler: (message: DirectMessage) => void | Promise<void>): void {
    this.#onDirectMessage = handler;
  }

  /**
   * Read a channel this bot has been **granted** — BOTS.md §6, the one place a
   * bot sees what it was not addressed.
   *
   * Call before {@link listen}. Returns the grant's `from_key_version`, or
   * **null when this bot was never granted this channel** — which is worth
   * checking, because an ungranted bot polls forever and receives nothing, and
   * that looks exactly like a quiet channel. Nothing here can widen the grant:
   * `messages_select` decides, so a bug in your handler cannot read a word more
   * than an admin allowed.
   *
   * Reading starts from *now*, like {@link listen}. Scrollback before the grant
   * is not readable at all — the keys for it were never sealed to this bot. A
   * message edited after it was handed on is handed on again, with `editedAt`
   * set: one seen only as first posted could be edited into anything.
   */
  async watchChannel(
    channelId: string,
    handler: (message: ChannelMessage) => void | Promise<void>,
  ): Promise<number | null> {
    // Called *before* `listen`, which is where the login normally happens — so
    // without this the grant lookup runs as nobody: `session.userId` is null,
    // the query asks for `bot_id=eq.null`, and the request carries
    // `Bearer null`. That came back 401 and threw out of a method documented to
    // answer "were you granted this?", so `example/watch_bot.ts` could not run
    // at all. Logging in is cheap, idempotent and derives from the seed.
    if (this.session.userId === null) await this.session.login();

    const reader = new ChannelReader(this.session, channelId);
    const grantedFrom = await reader.grantedFrom();
    if (grantedFrom === null) return null;
    this.#watched.set(channelId, {
      reader,
      lastSeen: await reader.newestId(),
      handler,
      edits: new Edits(),
    });
    return grantedFrom;
  }

  /**
   * Offer suggestions while somebody types one of this bot's commands —
   * the rows Rift shows above the composer for `/play thats so tr`.
   *
   * Only for a command the manifest marks `suggest: true`; Rift asks for no
   * other. Return up to ten `{label, value}`: the label is the row, and picking
   * it sends `/<command> <value>`, which then arrives through {@link listen}
   * like anything typed.
   *
   * **Look things up; do nothing.** Who asked is the asking client's claim
   * (WIRE.md §7), so a handler that queued a song or changed a setting would
   * do it for anybody who said they were somebody. Needs Realtime, so not with
   * `{ realtime: false }`. Call before {@link listen}.
   */
  onSuggest(handler: (request: SuggestRequest) => Suggestion[] | Promise<Suggestion[]>): void {
    this.#onSuggest = handler;
  }

  #suggest(payload: Record<string, unknown>): void {
    const request = parseSuggestRequest(payload);
    if (!request || !this.#onSuggest) return;
    if (this.#suggesting.has(request.from)) {
      this.#suggesting.set(request.from, request);
      return;
    }
    if (this.#suggesting.size >= MAX_SUGGESTING) return; // The next keystroke asks again.
    this.#suggesting.set(request.from, null);
    void this.#answer(request);
  }

  async #answer(request: SuggestRequest): Promise<void> {
    try {
      const items = await this.#onSuggest!(request);
      await this.session.broadcast(
        `user:${request.from}`,
        SUGGESTIONS_EVENT,
        suggestionsPayload(request, this.session.userId ?? '', items),
      );
    } catch (error) {
      this.#reportError(new BotError(`suggestions for /${request.command}: ${messageOf(error)}`, undefined, { cause: error }));
    } finally {
      const next = this.#suggesting.get(request.from);
      if (next) {
        this.#suggesting.set(request.from, null);
        void this.#answer(next);
      } else {
        this.#suggesting.delete(request.from);
      }
    }
  }

  /**
   * Hear about a tick that failed on its merits — not an expired session, which
   * is recovered silently and is nobody's business.
   *
   * Without a handler these go to `console.error`, because the alternative is
   * what this replaced: nothing at all.
   */
  onError(handler: (error: BotError) => void): void {
    this.#onError = handler;
  }

  #reportError(error: unknown): void {
    const botError = asBotError(error);
    if (this.#onError) {
      // An `onError` that throws must not take the process with it: this is
      // called from timers and sockets, where nothing would catch it.
      try {
        this.#onError(botError);
      } catch (thrown) {
        console.error(`[rift] onError threw: ${messageOf(thrown)}`);
      }
      return;
    }
    console.error(`[rift] ${botError.message}`);
  }

  /**
   * Start answering. Called once per message, in id order.
   *
   * Starts from *now*: a bot restarting does not replay a backlog of commands
   * people gave up on minutes ago and act on all of them at once.
   *
   * The database announces what this bot may hear on its own topic,
   * and this listens there: a message addressed to it, a button
   * press, a DM, and anything written in a channel it has been granted. What
   * arrives is ids, so every read still goes through the same queries and the
   * same policies — a broadcast cannot widen what a bot sees.
   *
   * The poll stays behind it, slowly. A broadcast is best-effort by design,
   * and a bot that missed one and waited for the next would have stopped
   * working without saying so.
   */
  ///
  /// Everything that can fail is done before anything starts, so an error
  /// here leaves nothing running. A second `listen` is refused.
  async listen(onMessage: (message: BotMessage) => void | Promise<void>): Promise<void> {
    if (this.#timer) throw new BotError('this bot is already listening');
    await this.session.login();
    // So members can seal this bot things — today that means its media key for
    // an encrypted call. Idempotent, and a bot that skipped it would simply
    // never appear in the sealing loop.
    await this.session.publishChatKey();
    const newestCommand = await this.#newestId();
    // Read whether or not a DM handler is set yet, so one added later starts
    // from here rather than from every DM the bot ever had.
    const newestDm = await this.dms.newestId();
    const presence = this.#useRealtime ? await this.#presenceEntry() : null;
    if (this.#timer) throw new BotError('this bot is already listening');
    this.#commands = new Cursor(newestCommand);
    this.#dmCursor = new Cursor(newestDm);
    this.#timer = setInterval(() => void this.#drain(onMessage), this.pollMs);
    this.#renewSoon();
    if (presence) {
      this.#startRealtime(onMessage);
      this.#startPresence(presence);
    }
  }

  /**
   * Sign in again after the session expired, and hand the new token to the
   * realtime socket.
   *
   * `listen` does this itself five minutes before the session runs out, and
   * the polling loop when one of its reads comes back 401. Call it when one of
   * *your* calls does — the machine slept through the renewal — and retry the
   * call. Logging in through `session.login()` alone would leave the socket on
   * the old token.
   */
  async renewSession(): Promise<void> {
    await this.session.login();
    this.#realtime?.setToken(this.session.token ?? '');
    this.#presence?.setToken(this.session.token ?? '');
    if (this.#timer) this.#renewSoon();
  }

  /**
   * Sign in again before the session runs out, so the socket's topics never
   * close under it. Rescheduled by every renewal, this one's or a 401's; a
   * failed one is tried again shortly, and the poll's 401 still backs it up.
   */
  #renewSoon(): void {
    if (this.#renewal) clearTimeout(this.#renewal);
    this.#renewal = setTimeout(() => {
      this.#renewal = null;
      this.renewSession().catch((error) => {
        this.#reportError(error);
        if (this.#timer) this.#renewSoon();
      });
    }, renewDelayMs(this.session.token ?? '', Date.now()));
    this.#renewal.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#renewal) clearTimeout(this.#renewal);
    this.#renewal = null;
    if (this.#queued) clearTimeout(this.#queued);
    this.#queued = null;
    this.#realtime?.stop();
    this.#realtime = null;
    this.#presence?.stop();
    this.#presence = null;
  }

  /** Whether the bot is hearing the server rather than asking it. */
  get listening(): boolean {
    return this.#realtime?.connected ?? false;
  }

  #startRealtime(onMessage: (message: BotMessage) => void | Promise<void>): void {
    const userId = this.session.userId;
    if (userId === null) return;
    this.#realtime = new RealtimeListener({
      url: this.session.url,
      anonKey: this.session.anonKey,
      token: this.session.token ?? '',
      topic: `user:${userId}`,
      // Every event here means "something you can read has changed", and one
      // drain answers all of them: the cursors decide what is actually new.
      // ...apart from a request for suggestions, which carries what it asks
      // and reads nothing, and a new media key, which is news for a call and
      // not for the messages.
      onEvent: (event) => {
        if (event.event === SUGGEST_EVENT) return this.#suggest(event.payload);
        if (event.event === VOICE_KEY_EVENT) {
          const channelId = (event.payload as { channel_id?: unknown })?.channel_id;
          if (typeof channelId === 'string') {
            for (const listener of this.#voiceKeyListeners) listener(channelId);
          }
          return;
        }
        // An edit: that one row is read again in the next pass.
        const { message_id: id, channel_id: channelId } = event.payload as {
          message_id?: unknown;
          channel_id?: unknown;
        };
        if (event.event === MESSAGE_CHANGED_EVENT && typeof id === 'number' && typeof channelId === 'string') {
          this.#rung.messages.push({ channelId, id });
        } else if (event.event === DM_CHANGED_EVENT && typeof id === 'number') {
          this.#rung.dms.push(id);
        }
        return this.#soon(onMessage);
      },
      onError: (error) => this.#reportError(new BotError(error.message)),
    });
    this.#realtime.start();
  }

  /** What this bot announces on the server's presence topic: the entry a
   *  member's app reads `userId` and `displayName` from. */
  async #presenceEntry(): Promise<{ userId: string; displayName: string } | null> {
    const userId = this.session.userId;
    if (userId === null) return null;
    const rows = await this.session.select<{ display_name: string | null }>(
      `users?select=display_name&id=eq.${userId}`,
    );
    return { userId, displayName: rows[0]?.display_name ?? '' };
  }

  /** Be online: announce [presence] on the server's presence topic. */
  #startPresence(presence: { userId: string; displayName: string }): void {
    this.#presence = new RealtimeListener({
      url: this.session.url,
      anonKey: this.session.anonKey,
      token: this.session.token ?? '',
      topic: `presence:${this.session.serverId}`,
      presence,
      onEvent: () => {},
      onError: (error) => this.#reportError(new BotError(error.message)),
    });
    this.#presence.start();
  }

  /** Coalesce a burst of announcements into one pass, a tick from now. */
  #soon(onMessage: (message: BotMessage) => void | Promise<void>): void {
    if (this.#queued) return;
    this.#queued = setTimeout(() => {
      this.#queued = null;
      void this.#drain(onMessage);
    }, 50);
  }

  /** Answer in the channel, where everybody can see it. */
  reply(to: BotMessage, text: string): Promise<void> {
    return this.#post(to, text, null);
  }

  /**
   * Answer only the person who asked.
   *
   * Genuinely private from the *channel* — `messages_select` enforces it, so no
   * member ever receives the row — and not from the server, which stores it
   * unencrypted like everything else a bot touches.
   */
  replyPrivately(to: BotMessage, text: string): Promise<void> {
    return this.#post(to, text, to.senderId);
  }

  /**
   * Say something in a channel that nobody asked for.
   *
   * The shape a watching bot needs: it noticed something rather than being
   * addressed, so there is no message to reply to. In the clear like everything
   * else a bot writes — signed but not sealed — so a member can always tell
   * which half of the room a line came from, even in a channel this bot can
   * read.
   *
   * Posting still needs `can_see_channel`, which a grant does not give: a bot
   * granted a *private* channel can read it and cannot speak in it. Getting in
   * far enough to speak is a role with `channel_role_access`, the same door a
   * `/` command comes through.
   */
  async post(channelId: string, text: string): Promise<void> {
    await this.session.insert('messages', {
      channel_id: channelId,
      ...this.#envelope(channelId, text),
    });
  }

  /**
   * Post a panel, and return its id.
   *
   * Hold on to it. A queue that posts a new panel per track is the log a panel
   * exists to replace.
   *
   * With [options.onlyFor], one member sees it and nobody else: a choice that
   * is theirs to make, like which of five search results they meant. Private
   * from the channel the way {@link replyPrivately} is, and no further.
   */
  async panel(channelId: string, blocks: PanelBlock[], options: PanelOptions = {}): Promise<number | null> {
    // Signed over the empty body, not over the blocks: the signature attests
    // *who wrote the row*, and the panel is structure the client validates
    // itself. Signing a JSON encoding would make that encoding part of the
    // signature, and then a whitespace change would break every panel.
    const envelope = this.#envelope(channelId, '');
    const rows = await this.session.insertReturning<{ id: number }>('messages', {
      channel_id: channelId,
      ...envelope,
      blocks: panelBlocks(blocks, options),
      ...(options.onlyFor ? { ephemeral_for: options.onlyFor } : {}),
    });
    return rows.length === 0 ? null : rows[0].id;
  }

  /**
   * Take a panel away. Only the bot that posted it may.
   *
   * For a panel whose job is done — a choice made, a prompt nobody answered —
   * where redrawing it to say so would leave a row behind for nothing.
   */
  async deletePanel(panelId: number): Promise<void> {
    // Fails with the code `not_found` when there was no such panel of this bot's.
    await this.session.removeOne(`messages?id=eq.${panelId}`);
  }

  /**
   * Store a picture for a panel in [channelId], and get the block that shows it.
   *
   * The picture goes to this server's own attachment bucket, under the channel
   * — never a URL, because a URL would make every member's client fetch from
   * wherever it pointed (BOTS.md §5). Only members who can see the channel can
   * read it, and the client draws it only in a panel in that same channel.
   *
   * **It is stored unencrypted**, like the panel itself: the server can see it.
   * PNG, JPEG, WebP or GIF; its size is read from the header so the panel holds
   * room for it. Needs `ATTACH_FILES`, which `@everyone` has unless a server
   * took it away, and counts against the server's storage like any upload.
   *
   * Every call stores a new file. When a panel moves on to another picture,
   * {@link deleteImage} the old one, or a music bot leaves one cover per track
   * behind until the channel's own history is swept.
   */
  async uploadImage(
    channelId: string,
    bytes: Uint8Array,
    options: { alt?: string } = {},
  ): Promise<PanelBlock & { path: string }> {
    const info = imageInfo(bytes);
    if (!info) throw new BotError('uploadImage: not a PNG, JPEG, WebP or GIF');
    const path = `${channelId}/${randomBytes(16).toString('hex')}.${info.extension}`;
    await this.session.uploadObject(this.#bucket, path, bytes, info.contentType);
    return {
      type: 'image',
      path,
      sha256: createHash('sha256').update(bytes).digest('base64'),
      ...(info.width ? { width: info.width, height: info.height } : {}),
      ...(options.alt ? { text: options.alt } : {}),
    };
  }

  /** Delete a picture {@link uploadImage} stored, by the block's `path`. */
  async deleteImage(path: string): Promise<void> {
    await this.session.removeObject(this.#bucket, path);
  }

  /** The server's attachment bucket: one per server, `chat-<server id>`. */
  get #bucket(): string {
    return `chat-${this.session.serverId}`;
  }

  /**
   * The voice channels this bot has been summoned to, newest first.
   *
   * How a bot answers `/play` with somewhere to go. It cannot see a voice
   * channel it was not asked into — a summon is permission to publish there,
   * not membership — so this row is the only way it learns the id.
   *
   * A member's client writes one when they send a command the bot's manifest
   * marked `voice: true`, so the usual shape is: take the command, read this,
   * `joinVoice` the newest one. Empty means nobody has asked, which for a
   * command that needs a call is worth saying rather than failing silently.
   */
  async summons(): Promise<{ channelId: string; summonedBy: string | null }[]> {
    const rows = await this.session.select<{
      channel_id: string;
      summoned_by: string | null;
    }>(
      `bot_voice_summons?select=channel_id,summoned_by&bot_id=eq.${this.session.userId}` +
        '&order=summoned_at.desc',
    );
    return rows.map((r) => ({
      channelId: r.channel_id,
      summonedBy: r.summoned_by,
    }));
  }

  /**
   * Leave, and give back the welcome.
   *
   * Dropping the summon drops the media key with it, so a bot that stops
   * playing stops being able to arrive. Worth calling rather than just
   * disconnecting: the row is what members see as "this is in the call", and
   * one left behind is a bot that looks present and is not.
   */
  async dismissSelf(channelId: string): Promise<void> {
    await this.session.rpc('dismiss_bot_from_voice', {
      p_bot: this.session.userId,
      p_channel: channelId,
    });
  }

  /**
   * Join a voice channel, and get something to publish audio through.
   *
   * **The bot publishes; it does not hear.** Its token is minted with
   * `canSubscribe: false` unless an admin granted it listening on this channel
   * — check {@link VoiceConnection.canHear} rather than wondering why no audio
   * arrives. A music bot is unaffected: playing is the half that never needed
   * a grant.
   *
   * Needs `@joinrift/rtc-node`, which is an optional dependency and is imported
   * only by this call. A text bot never loads a WebRTC stack.
   */
  joinVoice(channelId: string, options?: VoiceOptions): Promise<VoiceConnection> {
    const withErrors = { onError: (error: BotError) => this.#reportError(error), ...options };
    return joinVoice(this.session, channelId, withErrors, (listener) => {
      this.#voiceKeyListeners.add(listener);
      return () => this.#voiceKeyListeners.delete(listener);
    });
  }

  /**
   * Redraw a panel in place. Only the bot that posted it may.
   *
   * [channelId] is no longer used for anything and is kept so calls do not
   * have to change: the database announces the edit itself, to everyone who
   * may see the channel it is in.
   *
   * Pass `live` (and `call`) on every redraw of a live panel: a redraw without
   * it takes the panel out of the bar and back into the history.
   *
   * Fails, with the code `not_found`, when the panel is gone (a moderator
   * deleted it) or is not this bot's: post a new one.
   */
  async editPanel(
    channelId: string,
    panelId: number,
    blocks: PanelBlock[],
    options: EditPanelOptions = {},
  ): Promise<void> {
    void channelId;
    await this.session.patchOne(`messages?id=eq.${panelId}`, {
      blocks: panelBlocks(blocks, options),
    });
  }

  /**
   * One pass over everything this bot can hear, and nothing ever escapes it:
   * it is called from a timer and a socket, where a rejection nobody catches
   * ends the process. One at a time; a drain asked for while one runs makes
   * that one go round again.
   */
  async #drain(onMessage: (message: BotMessage) => void | Promise<void>): Promise<void> {
    if (this.#draining) {
      this.#again = true;
      return;
    }
    this.#draining = true;
    try {
      let renewed = false;
      do {
        this.#again = false;
        const errors = await this.#drainOnce(onMessage);
        // A session expires an hour after it is minted, and the only recovery
        // is the one that needs no state: sign again with the key the seed
        // derives, and go round once more for what the refusal held up.
        //
        // An expired session and nothing else. Not 403, which is RLS refusing
        // on the merits and will refuse again after a fresh login; and **not**
        // a `BotError` with no status, which is this SDK's own — "no media key
        // for this channel yet" is the one a summoned bot hits, and sending it
        // round the login path is how it stayed invisible.
        let expired = false;
        for (const error of errors) {
          if (error instanceof BotError && error.isExpiredSession) expired = true;
          else this.#reportError(error);
        }
        if (expired && !renewed) {
          renewed = true;
          try {
            await this.renewSession();
            this.#again = true;
          } catch (error) {
            // Reported, and the next tick tries again. Thrown from here, a
            // login that failed while the server restarted ended the bot.
            this.#reportError(error);
          }
        }
      } while (this.#again);
    } catch (error) {
      this.#reportError(error);
    } finally {
      this.#draining = false;
    }
  }

  /**
   * Every source, each on its own: one that fails is reported, and the others
   * are still read. A handler that throws is reported and the rows after it
   * are still handed on: its row is not given again.
   */
  async #drainOnce(onMessage: (message: BotMessage) => void | Promise<void>): Promise<unknown[]> {
    const errors: unknown[] = [];
    const run = async (handler: () => void | Promise<void>) => {
      try {
        await handler();
      } catch (error) {
        // A handler's own call refused for an expired session signs the bot
        // in again, as the poll's would; anything else is the handler's.
        if (error instanceof BotError && error.isExpiredSession) errors.push(error);
        else this.#reportError(error);
      }
    };

    try {
      for (;;) {
        const more = await this.#drainCommands(onMessage, run);
        if (!more) break;
      }
    } catch (error) {
      errors.push(error);
    }

    // The same tick, not a second timer: one cursor per source, but one
    // drain, so a slow handler cannot let the two overlap each other.
    const dmHandler = this.#onDirectMessage;
    if (dmHandler) {
      try {
        for (;;) {
          const page = await this.dms.readSince(this.#dmCursor.floor);
          for (const dm of page.messages) {
            if (this.#dmCursor.take(dm.id)) await run(() => dmHandler(dm));
          }
          this.#dmCursor.readTo(page.readTo);
          if (!page.more) break;
        }
      } catch (error) {
        errors.push(error);
      }
    }

    for (const watch of this.#watched.values()) {
      // Advanced by what was settled, not by the newest row on the server: a
      // read stops at a message whose key has not been sealed for this bot
      // yet, and jumping the cursor past it would drop that stretch of the
      // conversation for good. Rows that will never open move it on.
      try {
        for (;;) {
          const page = await watch.reader.readSince(watch.lastSeen);
          for (const problem of watch.reader.takeProblems()) this.#reportError(new BotError(problem));
          watch.lastSeen = page.readTo;
          for (const message of page.messages) await run(() => watch.handler(message));
          if (!page.more) break;
        }
      } catch (error) {
        errors.push(error);
      }
    }

    await this.#drainEdits(errors, run);
    return errors;
  }

  /**
   * Commands and presses, each checked against its sender's signature as
   * channel rows and DMs are: the one thing every bot acts on rested on the
   * server's insert policy alone. One that fails is dropped without a word, as
   * the app drops one. True when the page was full and more may wait.
   */
  async #drainCommands(
    onMessage: (message: BotMessage) => void | Promise<void>,
    run: (handler: () => void | Promise<void>) => Promise<void>,
  ): Promise<boolean> {
    const cursor = this.#commands;
    const rows = await this.session.select<Record<string, unknown>>(
      'messages?select=id,channel_id,sender_id,ciphertext,nonce,key_version,signature,' +
        'action_id,action_value,reply_to' +
        `&to_bot=eq.${this.session.userId}&id=gt.${cursor.floor}&order=id.asc&limit=${PAGE}`,
    );
    for (const row of rows) {
      const id = row.id as number;
      if (id <= cursor.floor || cursor.delivered.has(id)) continue;
      const text = (row.ciphertext as string | null) ?? '';
      const channelId = row.channel_id as string;
      const senderId = row.sender_id as string;
      const signature = row.signature as string | null;
      const payload = signedPayload(
        channelId,
        (row.key_version as number | null) ?? 0,
        (row.nonce as string | null) ?? '',
        text,
      );
      const signed = signature ? await this.#senders.signedBy(senderId, payload, signature) : false;
      // Settled either way: a forged row does not become genuine.
      cursor.take(id);
      if (!signed) continue;
      await run(() =>
        onMessage({
          id,
          channelId,
          senderId,
          text,
          actionId: (row.action_id as string) ?? undefined,
          actionValue: (row.action_value as string) ?? undefined,
          panelId: (row.reply_to as number) ?? undefined,
        }),
      );
    }
    return rows.length >= PAGE;
  }

  /** Hand on again what was edited since it was delivered, `editedAt` set.
   *  Only behind the cursor: a row past it arrives with the next read. */
  async #drainEdits(errors: unknown[], run: (handler: () => void | Promise<void>) => Promise<void>): Promise<void> {
    const rung = this.#rung;
    this.#rung = { messages: [], dms: [] };
    for (const { channelId, id } of rung.messages) {
      const watch = this.#watched.get(channelId);
      if (!watch || id > watch.lastSeen) continue;
      try {
        const message = await watch.reader.readOne(id);
        if (message?.editedAt && watch.edits.isNew(id, message.editedAt)) {
          await run(() => watch.handler(message));
        }
      } catch (error) {
        errors.push(error);
      }
    }
    const dmHandler = this.#onDirectMessage;
    if (!dmHandler) return;
    for (const id of rung.dms) {
      if (id > this.#dmCursor.after || id <= this.#dmCursor.start) continue;
      try {
        const dm = await this.dms.readOne(id);
        if (dm?.editedAt && this.#dmEdits.isNew(id, dm.editedAt)) await run(() => dmHandler(dm));
      } catch (error) {
        errors.push(error);
      }
    }
  }

  async #newestId(): Promise<number> {
    const rows = await this.session.select<{ id: number }>(
      `messages?select=id&to_bot=eq.${this.session.userId}&order=id.desc&limit=1`,
    );
    return rows.length === 0 ? 0 : rows[0].id;
  }

  /**
   * Signed but not sealed, which is the whole shape of a bot's message.
   *
   * Not sealed: a bot holds no channel key and never will, so a sealed reply is
   * one its readers would have to open with a key it could not have used.
   * Signed: the reply carries the bot's name in a room full of people, and
   * clients drop what they cannot verify — an unsigned reply is an invisible
   * one.
   */
  #envelope(channelId: string, text: string): Record<string, unknown> {
    return {
      ciphertext: text,
      nonce: '',
      key_version: 0,
      signature: sign(signedPayload(channelId, 0, '', text), this.session.identity.privateKey),
    };
  }

  async #post(to: BotMessage, text: string, ephemeralFor: string | null): Promise<void> {
    await this.session.insert('messages', {
      channel_id: to.channelId,
      ...this.#envelope(to.channelId, text),
      reply_to: to.id,
      ...(ephemeralFor ? { ephemeral_for: ephemeralFor } : {}),
    });
  }
}

/** Anything thrown, as the error `onError` is given. */
function asBotError(error: unknown): BotError {
  return error instanceof BotError ? error : new BotError(messageOf(error), undefined, { cause: error });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
