import { deriveServerIdentity, signSiws, type ServerIdentity } from './crypto.ts';
import { deriveChatIdentity, type ChatIdentity } from './sealed.ts';
import { parseInvite } from './invite.ts';

/** Anything the server refused. */
export class BotError extends Error {
  /**
   * The HTTP status, when there was one.
   *
   * Here because the polling loop has to tell two failures apart that used to
   * look identical: a session that expired an hour after it was minted, which
   * is recovered by signing again and is nobody's business, and a request the
   * server refused on its merits — a bot with no media key for a call, a
   * command it may not send. Treating the second as the first meant logging in
   * and carrying on in silence, so a bot that could not do the thing it was
   * asked reported nothing at all and looked like a bot nobody had asked.
   */
  readonly status?: number;

  /**
   * The refusal's code, when the server gave one: an edge function's `code`
   * (`token_invalid`, `not_authorized`, …) or PostgREST's (`PGRST202`,
   * `42501`, …). An edge function answers 200 whatever went wrong, so this is
   * what says which refusal it was. An expired session there (`token_invalid`)
   * is given `status` 401 as well, so one check covers both kinds of call.
   */
  readonly code?: string;

  constructor(message: string, status?: number, options: { code?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.status = status;
    this.code = options.code;
  }

  /** A session that ran out, which {@link Bot.renewSession} recovers. */
  get isExpiredSession(): boolean {
    return this.status === 401 || this.code === 'token_invalid';
  }
}

/** The length of a seed: 32 bytes, as every other Rift tool reads one. */
export const SEED_BYTES = 32;

/**
 * A bot's connection to one self-hosted Rift server.
 *
 * There is no bot API to speak of, which is the point: a bot authenticates the
 * way a person does, over the same `login` function, and is subject to the same
 * row-level security. A capability the app has a bot has, and neither can drift
 * away from the other.
 *
 * The seed is the whole identity — 32 random bytes, kept out of the repo, and
 * whoever holds it *is* the bot. Nothing but signatures ever reaches the server.
 */
export class BotSession {
  readonly url: string;
  readonly serverId: string;
  readonly identity: ServerIdentity;

  /** The X25519 identity members seal things to.
   *
   *  A bot has one for exactly one reason — its media key in an encrypted call
   *  (BOTS.md §6b) — and it is derived here rather than from a stored seed so
   *  the seed itself does not have to live on this object. */
  readonly chatIdentity: ChatIdentity;

  // Fields declared rather than written as constructor parameter properties:
  // Node runs this file by *stripping* types, and a parameter property is the
  // one piece of TypeScript that has to generate code rather than erase it. The
  // whole package is buildless, and that is worth more than four lines.
  #anonKey: string;
  #token: string | null = null;
  #userId: string | null = null;

  constructor(url: string, anonKey: string, serverId: string, seed: Buffer) {
    // A seed of the wrong length is refused rather than used: an empty file
    // read as base64 is a zero-length seed, and an identity derived from it is
    // one anybody can compute. An empty server id derives the host-only scope,
    // central's, and fails later as an unknown user.
    if (!seed || seed.length !== SEED_BYTES) {
      throw new BotError(`a seed is ${SEED_BYTES} bytes; this one is ${seed?.length ?? 0}`);
    }
    if (typeof serverId !== 'string' || serverId.trim() === '') {
      throw new BotError('no server id: it comes from the saved config, or from join');
    }
    this.url = url.replace(/\/+$/, '');
    this.#anonKey = anonKey;
    this.serverId = serverId;
    this.identity = deriveServerIdentity(seed, new URL(url).hostname, serverId);
    // Per host, not per server, and pinned at v1 — see WIRE.md §2.
    this.chatIdentity = deriveChatIdentity(seed, new URL(url).hostname);
  }

  /**
   * Publish this bot's chat public key so members can seal things to it.
   *
   * Idempotent and cheap. Without it a bot is invisible to the sealing loop:
   * the channel key answer (`my_channel_key`) only lists bots that have published one, so a bot that
   * skipped this would wait forever for a media key nobody can produce.
   */
  publishChatKey(): Promise<void> {
    return this.patchOne(`users?id=eq.${this.#userId}`, {
      chat_public_key: this.chatIdentity.publicKey.toString('base64'),
    });
  }

  /** How far the server's clock is from this machine's, from its last answer. */
  #clockOffsetMs = 0;

  /**
   * Now, in milliseconds, by the server's clock: what a signed `here` is dated
   * by (`WIRE.md` §9), so a bot on a machine whose clock is wrong is still
   * believed. Learned from the `Date` header of every answer.
   */
  serverNowMs(): number {
    return Date.now() + this.#clockOffsetMs;
  }

  async #request(url: string, init: RequestInit = {}): Promise<Response> {
    const res = await request(url, init);
    const date = Date.parse(res.headers.get('date') ?? '');
    if (!Number.isNaN(date)) this.#clockOffsetMs = date - Date.now();
    return res;
  }

  /**
   * The JWT this session signs its requests with, or null before the first
   * {@link login}. For a listener that has to carry the same one, and be
   * given the next: see `RealtimeListener.setToken`.
   */
  get token(): string | null {
    return this.#token;
  }

  /** The anon key this session reads tables with. Save it — see {@link join}. */
  get anonKey(): string {
    return this.#anonKey;
  }

  /**
   * What a bot needs to come back as itself, minus the seed.
   *
   * Persist this next to the seed after a first {@link join}. The invite is
   * spent once and cannot be replayed, which is the point of an invite.
   */
  get config(): { url: string; anonKey: string; serverId: string } {
    return { url: this.url, anonKey: this.#anonKey, serverId: this.serverId };
  }

  /**
   * Claim an invite and come back a member. The first run, and only the first.
   *
   * BOTS.md §1: a bot is added by invite, the same as a person, because an
   * invite already carries exactly the right thing — a per-server grant of
   * scoped permissions, revocable by whoever minted it. This is what makes that
   * one paste rather than an expedition: the admin sends the same link they
   * would send a person, and everything else is derived or handed back.
   *
   * The order is forced and worth stating. The identity is scoped to
   * `(host, serverId)`, so the invite has to be resolved *before* the keypair
   * exists; the SIWS login creates the auth identity that `register` then binds
   * a profile to. Getting it the other way round derives a keypair for a server
   * you turn out not to be joining.
   *
   * Save {@link config} afterwards and construct a [BotSession] directly on
   * every later run: an invite is spent, and a second `join` with the same one
   * fails as it should.
   */
  static async join(options: {
    /** The invite link, in any of its three shapes. */
    invite: string;
    /** 32 random bytes, kept out of the repo. Whoever holds it *is* the bot. */
    seed: Buffer;
    username: string;
    displayName?: string;
  }): Promise<BotSession> {
    const invite = parseInvite(options.invite);
    if (!invite) {
      // The text is not repeated: a mistyped invite carries its code, and this
      // message ends up in whatever logs the error.
      throw new BotError(
        'Not an invite. Expected "<server-url>#<code>", or the rift:// or ' +
          'https:// form of the same thing.',
      );
    }

    // The server id first — the identity is scoped to it.
    const resolved = await callUnauthenticated(invite.serverUrl, 'resolve_invite', {
      invite_code: invite.inviteCode,
    });
    const serverId = resolved.server_id;
    if (typeof serverId !== 'string' || serverId === '') {
      throw new BotError('resolve_invite returned no server id');
    }

    // A session with no anon key: `login` and `register` are edge functions and
    // need none. Nothing touches a table until `register` hands one back.
    const session = new BotSession(invite.serverUrl, '', serverId, options.seed);
    await session.login();

    const context = await session.callFunction('register', {
      invite_code: invite.inviteCode,
      public_key: session.identity.publicKey.toString('base64'),
      stable_id: session.identity.stableId,
      username: options.username,
      display_name: options.displayName ?? options.username,
    });

    const anonKey = context.supabase_key as string | undefined;
    if (!anonKey) {
      throw new BotError('register returned no anon key, so no table is readable');
    }
    session.#anonKey = anonKey;
    // `register` issues no token — the one from `login` is already the caller's
    // — but the profile row now exists, and the claims a policy reads come from
    // a fresh one.
    await session.login();
    return session;
  }

  /** This bot's user id on this server. Null until the first {@link login}. */
  get userId(): string | null {
    return this.#userId;
  }

  /**
   * Sign in, or refresh a session that has expired.
   *
   * Cheap enough to call before anything: the key comes from the seed, so there
   * is no prompt, no stored refresh token to lose, and no state to recover if
   * the process restarts. A bot that crashes comes back as itself.
   */
  async login(): Promise<void> {
    const signed = signSiws(this.identity);
    const data = await this.callFunction('login', {
      message: signed.message,
      signature: signed.signature,
    });
    const token = data.access_token;
    if (typeof token !== 'string') throw new BotError('login returned no token');
    this.#token = token;
    this.#userId = subjectOf(token);
  }

  /** Publish what this bot answers to, and what it does with what it is given. */
  publishManifest(manifest: Record<string, unknown>): Promise<void> {
    return this.patchOne(`users?id=eq.${this.#userId}`, { manifest });
  }

  async select<T = Record<string, unknown>>(query: string): Promise<T[]> {
    const res = await this.#request(`${this.url}/rest/v1/${query}`, { headers: this.#headers() });
    await this.#throwIfFailed(res, query);
    return (await res.json()) as T[];
  }

  async insert(table: string, row: Record<string, unknown>): Promise<void> {
    const res = await this.#request(`${this.url}/rest/v1/${table}`, {
      method: 'POST',
      headers: { ...this.#headers(), Prefer: 'return=minimal' },
      body: JSON.stringify(row),
    });
    await this.#throwIfFailed(res, table);
  }

  /** An insert that hands the row back — needed only where the id matters. */
  async insertReturning<T = Record<string, unknown>>(
    table: string,
    row: Record<string, unknown>,
  ): Promise<T[]> {
    const res = await this.#request(`${this.url}/rest/v1/${table}`, {
      method: 'POST',
      headers: { ...this.#headers(), Prefer: 'return=representation' },
      body: JSON.stringify(row),
    });
    await this.#throwIfFailed(res, table);
    return (await res.json()) as T[];
  }

  /**
   * Call a database function.
   *
   * Distinct from {@link callFunction}, which reaches an edge function: this
   * one is PostgREST, so the permission check happens inside the database and
   * this bot's JWT is what it is made against.
   */
  async rpc<T = unknown>(name: string, params: Record<string, unknown>): Promise<T> {
    const res = await this.#request(`${this.url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: this.#headers(),
      body: JSON.stringify(params),
    });
    await this.#throwIfFailed(res, `rpc/${name}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  async patch(query: string, body: Record<string, unknown>): Promise<void> {
    const res = await this.#request(`${this.url}/rest/v1/${query}`, {
      method: 'PATCH',
      headers: { ...this.#headers(), Prefer: 'return=minimal' },
      body: JSON.stringify(body),
    });
    await this.#throwIfFailed(res, query);
  }

  /**
   * Send one Realtime broadcast without joining its topic — somebody else's
   * `user:` topic, which the rules let a member send to but never hear.
   */
  async broadcast(topic: string, event: string, payload: Record<string, unknown>): Promise<void> {
    const res = await this.#request(`${this.url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { ...this.#headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic, event, payload, private: true }] }),
    });
    await this.#throwIfFailed(res, 'broadcast');
  }

  async remove(query: string): Promise<void> {
    const res = await this.#request(`${this.url}/rest/v1/${query}`, {
      method: 'DELETE',
      headers: { ...this.#headers(), Prefer: 'return=minimal' },
    });
    await this.#throwIfFailed(res, query);
  }

  /**
   * A {@link patch} that must change a row, for a write whose target can be
   * gone: PostgREST answers 204 to one that matched nothing, so a panel a
   * moderator deleted was redrawn, unseen, for as long as the song played.
   * Fails with the code `not_found`. [query] names its rows, with no `select`.
   */
  async patchOne(query: string, body: Record<string, unknown>): Promise<void> {
    const res = await this.#request(`${this.url}/rest/v1/${query}&select=id`, {
      method: 'PATCH',
      headers: { ...this.#headers(), Prefer: 'return=representation' },
      body: JSON.stringify(body),
    });
    await this.#throwIfFailed(res, query);
    expectARow((await res.json()) as unknown[], query);
  }

  /** {@link remove}, for the same reason as {@link patchOne}. */
  async removeOne(query: string): Promise<void> {
    const res = await this.#request(`${this.url}/rest/v1/${query}&select=id`, {
      method: 'DELETE',
      headers: { ...this.#headers(), Prefer: 'return=representation' },
    });
    await this.#throwIfFailed(res, query);
    expectARow((await res.json()) as unknown[], query);
  }

  /**
   * Put a file in one of this server's Storage buckets. Refuses to overwrite:
   * a name is used once, so a client holding the old picture is never shown a
   * different one under it.
   */
  async uploadObject(bucket: string, path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const res = await this.#request(`${this.url}/storage/v1/object/${bucket}/${path}`, {
      method: 'POST',
      headers: {
        apikey: this.#anonKey,
        Authorization: `Bearer ${this.#token}`,
        'Content-Type': contentType,
        'x-upsert': 'false',
      },
      // fetch's types refuse a view that might sit on a SharedArrayBuffer.
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    await this.#throwIfFailed(res, 'storage');
  }

  /** Delete a file this bot uploaded. Storage lets an uploader remove its own. */
  async removeObject(bucket: string, path: string): Promise<void> {
    const res = await this.#request(`${this.url}/storage/v1/object/${bucket}/${path}`, {
      method: 'DELETE',
      headers: { apikey: this.#anonKey, Authorization: `Bearer ${this.#token}` },
    });
    await this.#throwIfFailed(res, 'storage');
  }

  async callFunction(name: string, body: unknown): Promise<Record<string, unknown>> {
    const res = await this.#request(`${this.url}/functions/v1/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.#token ? { Authorization: `Bearer ${this.#token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return envelopeData(name, res);
  }

  #headers(): Record<string, string> {
    return {
      apikey: this.#anonKey,
      Authorization: `Bearer ${this.#token}`,
      'Content-Type': 'application/json',
    };
  }

  async #throwIfFailed(res: Response, what: string): Promise<void> {
    if (res.ok) return;
    const text = await res.text();
    let code: string | undefined;
    try {
      const body = JSON.parse(text) as { code?: unknown };
      if (typeof body?.code === 'string') code = body.code;
    } catch {
      // Not JSON: Storage and Realtime may answer in plain text.
    }
    throw new BotError(`${pathOf(what)}: ${res.status}: ${text}`, res.status, { code });
  }
}

/** A query's path, without the ids its query string carries. */
function pathOf(query: string): string {
  return query.split('?')[0];
}

function expectARow(rows: unknown[], what: string): void {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new BotError(`${pathOf(what)}: no such row, or not this bot's to change`, undefined, {
      code: 'not_found',
    });
  }
}

/**
 * An edge function's `{success, data, error, code}`, as data or as a
 * {@link BotError} that keeps the code. They answer 200 whatever went wrong.
 */
async function envelopeData(name: string, res: Response): Promise<Record<string, unknown>> {
  let json: Record<string, unknown>;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new BotError(`${name}: ${res.status}: not a JSON answer`, res.status);
  }
  if (json?.success !== true) {
    const code = typeof json?.code === 'string' ? json.code : undefined;
    throw new BotError(`${name} failed: ${json?.error ?? res.status}`, code === 'token_invalid' ? 401 : res.status, {
      code,
    });
  }
  return json.data as Record<string, unknown>;
}

/** How long one request may take, start to end, before it is given up on. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * `fetch`, with a deadline, and the body already read.
 *
 * Without the deadline one request that never answered — the network dropping
 * mid-request was enough — left the bot deaf for good: the poll skips a tick
 * while the last one is still running, so it waited on that request forever
 * and never asked for a command again. Now it fails as a {@link BotError},
 * which the poll reports and gets over by the next tick.
 *
 * The body is read inside the deadline too, since a server can send its
 * headers and then stall.
 */
async function request(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const body = await res.arrayBuffer();
    // A 204 (every `return=minimal` write) may not be given a body, not even
    // an empty one: the constructor throws.
    const empty = [204, 205, 304].includes(res.status);
    return new Response(empty ? null : body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  } catch (error) {
    // Built without `new URL`, which throws for the very input (no scheme)
    // that made fetch fail, and the caller got a TypeError instead.
    let path = url;
    try {
      path = new URL(url).pathname;
    } catch {
      path = url.split('?')[0];
    }
    throw new BotError(`${path}: ${(error as Error).message}`, undefined, { cause: error });
  }
}

/** How long before a session runs out a bot signs in again. */
const RENEW_EARLY_MS = 5 * 60_000;

/** The soonest a renewal is tried again: never a tight loop. */
const RENEW_SOONEST_MS = 30_000;

/**
 * The longest a bot waits before signing in again, whatever the token says.
 * Past about 24.8 days `setTimeout` fires at once, and an absurd expiry would
 * have renewed in a loop.
 */
const RENEW_LATEST_MS = 24 * 3_600_000;

/**
 * How long from `nowMs` until the session in `token` should be renewed.
 *
 * Ahead of time, because Realtime closes a topic the second its token runs
 * out: a bot that waited for a refusal was already offline when it got one.
 */
export function renewDelayMs(token: string, nowMs: number): number {
  let exp: unknown;
  try {
    exp = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).exp;
  } catch {
    return RENEW_SOONEST_MS;
  }
  if (typeof exp !== 'number') return RENEW_SOONEST_MS;
  const wait = exp * 1000 - RENEW_EARLY_MS - nowMs;
  if (!Number.isFinite(wait)) return RENEW_SOONEST_MS;
  return Math.min(Math.max(wait, RENEW_SOONEST_MS), RENEW_LATEST_MS);
}

/** The `sub` claim — this bot's user id, which `users.id` is. */
function subjectOf(token: string): string {
  const payload = token.split('.')[1];
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).sub;
}

/**
 * POST to an edge function with no session at all.
 *
 * `resolve_invite` runs before the caller is anybody — it is what hands out the
 * server id the identity is scoped to — so there is nothing to authenticate
 * with yet, and deliberately nothing it grants: you already hold the code.
 */
async function callUnauthenticated(
  url: string,
  name: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const res = await request(`${url}/functions/v1/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return envelopeData(name, res);
}
