import { signedPayload } from './crypto.ts';
import { decodeBody } from './dm.ts';
import { unwrapKey } from './sealed.ts';
import type { BotSession } from './session.ts';
import { open, SenderKeys } from './verify.ts';

/**
 * How long to wait before asking the keyring again for a version this bot does
 * not hold. Long enough that an unsealed rotation is not a per-message round
 * trip, short enough that a bot picks up the seal within one human moment of a
 * member opening the channel.
 */
const KEY_REFETCH_MS = 30_000;

/** The most rows one read asks for. */
const PAGE = 200;

/**
 * How long a read waits on a version with no key while messages under
 * versions it holds keep coming after it. A real rotation is sealed to this
 * bot by the first member who opens the channel, and they open it to write,
 * so a missing key with members writing past it is a row stamped with a
 * version the channel never had. Any member could stall a moderation bot for
 * good with one; after this long it is skipped, and said.
 */
export const STALL_LIMIT_MS = 5 * 60_000;

/** One read of a channel, from {@link ChannelReader.readSince}. */
export interface ChannelPage {
  /** What opened, oldest first. */
  readonly messages: ChannelMessage[];
  /** The last id this read settled, delivered or skipped for good: where the
   *  next read starts. Rows after it wait for a key. */
  readonly readTo: number;
  /** Whether more rows may be waiting past this page. */
  readonly more: boolean;
}

/** One channel message, opened. */
export interface ChannelMessage {
  readonly id: number;
  readonly channelId: string;
  readonly senderId: string;
  readonly text: string;
  readonly sentAt: string;
  /** Which key version it was sealed under. Useful for nothing but debugging a
   *  rotation, and the one number this whole feature turns on. */
  readonly keyVersion: number;
  /** Set when its author edited it. An edit is handed on again with this set:
   *  a moderation bot that saw only the first version could be dodged by
   *  posting something harmless and editing it. */
  readonly editedAt?: string;
}

interface MessageRow {
  id: number;
  channel_id: string;
  sender_id: string | null;
  ciphertext: string;
  nonce: string;
  signature: string | null;
  key_version: number;
  created_at: string;
  edited_at?: string | null;
}

/** What this bot holds for one key version. */
type Held = { key: Buffer } | 'not-yet' | 'unopenable';

const COLUMNS = 'id,channel_id,sender_id,ciphertext,nonce,signature,key_version,created_at,edited_at';

interface KeyRow {
  key_version: number;
  ephemeral_public_key: string;
  ciphertext: string;
  nonce: string;
}

/**
 * Reading a channel the bot has been granted — the one exception in BOTS.md §6.
 *
 * **This is the only thing a bot does that a bot is not supposed to do.**
 * Everywhere else it hears what it is told: a command addressed to it, a press
 * on its own panel, a DM sealed to it. Here it holds the channel key and reads
 * a conversation nobody addressed to it, because a moderation bot cannot work
 * any other way and there is no cryptographic middle ground.
 *
 * Four things make that something you can offer rather than regret, and none of
 * them is enforced here — they are all rows in the database, so a bug in this
 * file cannot widen any of them:
 *
 *   * an admin granted it, per channel, on purpose;
 *   * the grant is **forward-only** — `from_key_version` is one past the
 *     version current when it was made, and `messages_select` reads the same
 *     number the keyring trigger writes against;
 *   * revoking rotates the key *and* stops the reading in the same statement;
 *   * the channel says so, in a message everybody in it can see.
 *
 * What still does not arrive: anything sealed before the grant, anything with
 * `key_version` 0 (webhook posts, system notices, and commands to *other* bots
 * — never sealed, so no grant covers them), somebody else's ephemeral reply,
 * and another bot's button press.
 */
export class ChannelReader {
  readonly session: BotSession;
  readonly channelId: string;

  /** Channel keys by version, unwrapped once. A rotation adds one; none is
   *  ever replaced, because scrollback under the old version stays readable. */
  readonly #keys = new Map<number, Buffer>();
  readonly #senders: SenderKeys;
  /** When the keyring was last fetched, so a missing version is retried on a
   *  budget rather than on every message. */
  #loadedAt = 0;
  /** Versions whose row is there and does not open, or that never came:
   *  waiting cannot change those, so their rows are skipped. */
  readonly #unopenable = new Set<number>();
  /** What went wrong that nobody has been told yet. */
  #problems: string[] = [];
  /** The version a read is held up at while later rows are readable, and since when. */
  #stalled: { version: number; since: number } | null = null;

  constructor(session: BotSession, channelId: string) {
    this.session = session;
    this.channelId = channelId;
    this.#senders = new SenderKeys(session);
  }

  /**
   * The first key version this bot may hold here, or null if it was never
   * granted this channel.
   *
   * Worth calling before {@link listen}: an ungranted bot polling forever
   * receives nothing and has no way to tell that from a quiet channel. This is
   * the difference, and it is one row.
   */
  async grantedFrom(): Promise<number | null> {
    const rows = await this.session.select<{ from_key_version: number }>(
      `bot_channel_keys?select=from_key_version&channel_id=eq.${this.channelId}` +
        `&bot_id=eq.${this.session.userId}`,
    );
    return rows.length === 0 ? null : rows[0].from_key_version;
  }

  /**
   * The newest id here, so a restart does not replay a backlog.
   *
   * Through `channel_messages` rather than the table, because
   * `messages?channel_id=eq.…&order=id.desc&limit=1` is a shape the planner
   * answers by walking the primary key: every channel's messages share one
   * table and one sequence, so it crosses everything said anywhere on the
   * server since this channel last spoke. Seconds on a busy server, for one
   * row. The RPC takes it off `idx_messages_channel` instead.
   *
   * Before self-host 1.9.1 the RPC picked its row without the caller's
   * visibility and then dropped it under the policy, so a newest row this bot
   * may not see (a webhook post, a press, somebody's private reply) answered
   * nothing, and starting from 0 handed the handler the whole backlog as new.
   * The table is asked then instead.
   */
  async newestId(): Promise<number> {
    const rows = await this.session.select<{ id: number }>(
      `rpc/channel_messages?p_channel=${this.channelId}&p_limit=1&select=id`,
    );
    if (rows.length > 0) return rows[0].id;
    const fallback = await this.session.select<{ id: number }>(
      `messages?select=id&channel_id=eq.${this.channelId}&order=id.desc&limit=1`,
    );
    return fallback.length === 0 ? 0 : fallback[0].id;
  }

  /**
   * Readable messages here after [afterId], oldest first, one page of them.
   *
   * **Stops at the first message whose key has not arrived yet**, rather than
   * skipping it. A rotation is sealed for this bot by the next member to open
   * the channel, so a version can exist for a moment before its key does — and
   * a caller that advanced past those rows would drop exactly the stretch of
   * conversation a moderation bot was granted to see, silently and forever.
   *
   * A row that is unopenable for any other reason — unsigned, wrongly signed,
   * never sealed, a key row that does not open, a version that never came
   * while members wrote past it — is skipped, because no amount of waiting
   * changes it. Use {@link readSince} to move a cursor past those too.
   */
  async since(afterId: number): Promise<ChannelMessage[]> {
    return (await this.readSince(afterId)).messages;
  }

  /** {@link since}, saying where the next read starts. */
  async readSince(afterId: number): Promise<ChannelPage> {
    const rows = await this.session.select<MessageRow>(
      `messages?select=${COLUMNS}&channel_id=eq.${this.channelId}` +
        `&id=gt.${afterId}&order=id.asc&limit=${PAGE}`,
    );
    const messages: ChannelMessage[] = [];
    let readTo = afterId;
    let more = rows.length >= PAGE;
    for (let at = 0; at < rows.length; at++) {
      const row = rows[at];
      if (row.sender_id && row.signature && row.key_version >= 1) {
        const held = await this.#keyFor(row.key_version);
        if (held === 'not-yet') {
          const later = rows.slice(at + 1).map((r) => r.key_version);
          if (!this.#givenUpOn(row.key_version, later)) {
            more = false;
            break;
          }
        }
      }
      const message = await this.#open(row);
      if (message) messages.push(message);
      readTo = row.id;
    }
    return { messages, readTo, more };
  }

  /** One message by id, opened, or null when it is gone or does not open. What
   *  an edit's ring is answered with. */
  async readOne(id: number): Promise<ChannelMessage | null> {
    const rows = await this.session.select<MessageRow>(
      `messages?select=${COLUMNS}&channel_id=eq.${this.channelId}&id=eq.${id}`,
    );
    return rows.length === 0 ? null : this.#open(rows[0]);
  }

  /** What went wrong reading this channel since last asked, for the bot to report. */
  takeProblems(): string[] {
    const problems = this.#problems;
    this.#problems = [];
    return problems;
  }

  /**
   * Whether to stop waiting for [version]: {@link STALL_LIMIT_MS} has passed
   * with rows after it under versions this bot holds. Waiting starts over when
   * there are none, which is a rotation nobody has written past yet.
   */
  #givenUpOn(version: number, later: number[]): boolean {
    if (!later.some((v) => this.#keys.has(v))) {
      this.#stalled = null;
      return false;
    }
    if (this.#stalled?.version !== version) {
      this.#stalled = { version, since: Date.now() };
      return false;
    }
    if (Date.now() - this.#stalled.since < STALL_LIMIT_MS) return false;
    this.#stalled = null;
    this.#unopenable.add(version);
    this.#problems.push(
      `channel ${this.channelId}: no key arrived for version ${version} while members wrote ` +
        'past it; its messages are skipped',
    );
    return true;
  }

  /** For the test: as if the stall began [ms] earlier. */
  backdateStallForTest(ms: number): void {
    if (this.#stalled) this.#stalled.since -= ms;
  }

  /**
   * Open one row, or null if it cannot be trusted or cannot be opened.
   *
   * Both are silent and both are ordinary. A signature that does not check out
   * means the row is not from who it claims, and a bot acting on it is the
   * whole attack. A body that will not decrypt is one sealed under a version
   * this bot was not granted — which the policy already withholds, so reaching
   * this is a rotation landing mid-poll rather than anything wrong.
   */
  async #open(row: MessageRow): Promise<ChannelMessage | null> {
    // A row with no sender is a webhook post or a system notice. Neither is
    // sealed and neither is signed, so there is nothing here to verify against
    // and nothing to open — the policy withholds them anyway.
    if (!row.sender_id || !row.signature || row.key_version < 1) return null;

    const held = await this.#keyFor(row.key_version);
    if (typeof held === 'string') return null;

    const payload = signedPayload(
      this.channelId,
      row.key_version,
      row.nonce,
      row.ciphertext,
    );
    // A failed request is passed up, so the pass stops short of this row
    // and reads it again; only a row that will never verify is left out.
    if (!(await this.#senders.signedBy(row.sender_id, payload, row.signature))) {
      return null;
    }
    try {
      return {
        id: row.id,
        channelId: row.channel_id,
        senderId: row.sender_id,
        text: decodeBody(open(row.ciphertext, row.nonce, held.key)),
        sentAt: row.created_at,
        keyVersion: row.key_version,
        ...(row.edited_at ? { editedAt: row.edited_at } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * The channel key for one version.
   *
   * A miss means a rotation this bot has not been sealed into yet, so it
   * refetches — but no more than once every {@link KEY_REFETCH_MS}, or a
   * channel waiting on a member to come online would turn every poll into two
   * round trips forever. It keeps retrying rather than giving up: the seal
   * arrives whenever the next member opens the channel, which may be hours.
   */
  async #keyFor(version: number): Promise<Held> {
    const held = (): Held | null => {
      const key = this.#keys.get(version);
      if (key) return { key };
      return this.#unopenable.has(version) ? 'unopenable' : null;
    };
    const known = held();
    if (known) return known;
    if (Date.now() - this.#loadedAt < KEY_REFETCH_MS) return 'not-yet';
    await this.#loadKeys();
    return held() ?? 'not-yet';
  }

  async #loadKeys(): Promise<void> {
    this.#loadedAt = Date.now();
    const rows = await this.session.select<KeyRow>(
      'channel_keyring?select=key_version,ephemeral_public_key,ciphertext,nonce' +
        `&channel_id=eq.${this.channelId}&user_id=eq.${this.session.userId}`,
    );
    for (const row of rows) {
      if (this.#keys.has(row.key_version)) continue;
      try {
        this.#keys.set(row.key_version, unwrapKey(this.session.chatIdentity, row));
        this.#unopenable.delete(row.key_version);
      } catch {
        // Sealed to a chat key this bot no longer has, or nonsense: that
        // version's rows are skipped rather than waited on, and said. Waited
        // on, any member could stall a moderation bot for good by sealing it
        // garbage.
        if (!this.#unopenable.has(row.key_version)) {
          this.#unopenable.add(row.key_version);
          this.#problems.push(
            `channel ${this.channelId}: the key sealed for this bot at version ` +
              `${row.key_version} does not open; its messages are skipped`,
          );
        }
      }
    }
  }
}
