/**
 * Listening to a Rift server's Realtime, in as little code as that takes.
 *
 * A bot used to ask the server for new messages every two seconds — its own,
 * its DMs, and one query per channel it watched. The database announces all of
 * it now, addressed to the bot's own
 * topic, `user:<bot id>`, which nobody else may join.
 *
 * Realtime speaks Phoenix's protocol over a WebSocket: join a topic, hold it
 * open with a heartbeat, and read the frames that come back. That is short
 * enough to write out, and writing it out is what keeps this package
 * dependency-free — `WebSocket` is built into Node 22, which the package
 * already requires.
 *
 * What arrives is a nudge, never the message: the payload is ids, and the bot
 * reads the row it names through the same queries and the same policies as
 * before. A dropped frame therefore costs latency and nothing else, which is
 * why {@link Bot} keeps a slow poll behind this.
 */

/** One broadcast: what happened, and the ids it happened to. */
export interface RealtimeEvent {
  event: string;
  payload: Record<string, unknown>;
}

const HEARTBEAT_MS = 25_000;

/**
 * How long the socket may take to open. Without a deadline a server that took
 * the connection and never finished the handshake held the listener for good.
 */
const CONNECT_TIMEOUT_MS = 15_000;

/** `WebSocket.OPEN`, without needing the class to read it. */
const OPEN = 1;

/** Backoff between reconnects: quick at first, then out of the way. */
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/**
 * Keep a timer from holding the process open on its own.
 *
 * Listening is not by itself a reason for a program to stay alive — the bot's
 * own loop is — and a heartbeat that counted would keep a finished script, or
 * a test run, alive for as long as the socket lasted.
 */
function unref<T>(timer: T): T {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/** As much of a WebSocket as this uses — the shape a test can stand in for. */
export interface Socketish {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

export interface RealtimeOptions {
  /** The server's URL, as the session holds it (`https://…`). */
  url: string;
  /** The server's publishable key. */
  anonKey: string;
  /** The bot's JWT. Replaceable while connected — see {@link setToken}. */
  token: string;
  /** The topic to join, without Phoenix's `realtime:` prefix. */
  topic: string;
  onEvent: (event: RealtimeEvent) => void;
  /**
   * What to announce on this topic's presence for as long as it is joined —
   * how a member's app knows somebody is online. Absent, the topic is only
   * listened to.
   */
  presence?: Record<string, unknown>;
  /** Told about a connection that failed or was refused. Never fatal. */
  onError?: (error: Error) => void;
  /** How to open the socket. Node's own `WebSocket` unless a test says else. */
  connect?: (url: string) => Socketish;
}

/**
 * A single joined topic, kept open.
 *
 * Reconnects on its own, forever: a bot whose connection dropped at three in
 * the morning should be listening again at three-oh-one, not at the next
 * deploy. {@link stop} is the only thing that ends it.
 */
export class RealtimeListener {
  readonly #options: RealtimeOptions;
  #socket: Socketish | null = null;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #attempt = 0;
  #ref = 0;
  /** The ref of the latest join, so its reply can be told from the others'. */
  #joinRef: string | null = null;
  /** Whether the server accepted the latest join and has not closed it since. */
  #joined = false;
  /** Whether a join is out with no answer yet. */
  #joinPending = false;
  /** Whether anything came back since the last heartbeat went out. A
   *  half-open socket is otherwise noticed only when the OS gives up on it,
   *  minutes later, and the topic is deaf all that time. */
  #heard = true;
  #opening: ReturnType<typeof setTimeout> | null = null;
  #rejoin: ReturnType<typeof setTimeout> | null = null;
  #token: string;
  #stopped = false;

  constructor(options: RealtimeOptions) {
    this.#options = options;
    this.#token = options.token;
  }

  /** Whether the topic is joined right now. */
  get connected(): boolean {
    return this.#socket?.readyState === OPEN && this.#joined;
  }

  start(): void {
    this.#stopped = false;
    this.#open();
  }

  stop(): void {
    this.#stopped = true;
    this.#clearTimers();
    const socket = this.#socket;
    this.#socket = null;
    this.#joined = false;
    this.#joinPending = false;
    socket?.close();
  }

  /**
   * Carry on with a new JWT.
   *
   * A bot's token expires within the hour and it signs in again. A topic still
   * joined is handed the new one; one the server closed when the old one ran
   * out is joined again with it.
   */
  setToken(token: string): void {
    this.#token = token;
    if (this.#socket?.readyState !== OPEN) return;
    if (!this.#joined) {
      // A join already out is left to be answered: a second one makes the
      // server close the first, which used to read as this topic closing, a
      // rejoin a second for good. Refused for its old token, it is joined
      // again with this one.
      if (!this.#joinPending) this.#join();
      return;
    }
    this.#send({
      topic: this.#phoenixTopic,
      event: 'access_token',
      payload: { access_token: token },
      ref: String(++this.#ref),
    });
  }

  get #phoenixTopic(): string {
    return `realtime:${this.#options.topic}`;
  }

  #open(): void {
    if (this.#stopped) return;
    const base = this.#options.url.replace(/^http/, 'ws');
    const url =
      `${base}/realtime/v1/websocket` +
      `?apikey=${encodeURIComponent(this.#options.anonKey)}&vsn=1.0.0`;

    let socket: Socketish;
    try {
      socket = (this.#options.connect ?? ((at: string) => new WebSocket(at)))(url);
    } catch (error) {
      this.#failed(error);
      return;
    }
    this.#socket = socket;
    // Events from a socket this listener has let go of are not its own: a
    // `close` arriving late after a stop and a start dropped the new socket.
    const current = () => this.#socket === socket;
    this.#opening = unref(
      setTimeout(() => {
        if (!current() || socket.readyState === OPEN) return;
        this.#abandon(socket, new Error(`realtime: ${this.#options.topic}: timed out opening the socket`));
      }, CONNECT_TIMEOUT_MS),
    );

    socket.addEventListener('open', () => {
      if (!current()) return;
      if (this.#opening) clearTimeout(this.#opening);
      this.#opening = null;
      // The backoff starts over at a join, not here: a server that takes the
      // socket and closes it at once would otherwise be asked every second.
      this.#heard = true;
      this.#join();
      this.#heartbeat = unref(
        setInterval(() => {
          if (!this.#heard) {
            this.#abandon(socket, new Error(`realtime: ${this.#options.topic}: the server stopped answering heartbeats`));
            return;
          }
          this.#heard = false;
          this.#send({
            topic: 'phoenix',
            event: 'heartbeat',
            payload: {},
            ref: String(++this.#ref),
          });
        }, HEARTBEAT_MS),
      );
    });

    socket.addEventListener('message', (frame) => {
      if (current()) this.#received(frame.data);
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', () => {
      if (current()) this.#failed(null);
    });
  }

  /** Let go of [socket] and reconnect, without waiting for it to close. */
  #abandon(socket: Socketish, error: Error): void {
    this.#socket = null;
    try {
      socket.close();
    } catch {
      // Closing a dead socket can throw; it is let go of either way.
    }
    this.#failed(error);
  }

  /**
   * The topic is private, so the join carries the token the server checks
   * `app.can_use_topic` with. Without `private` it would join a different,
   * public topic of the same name and hear nothing.
   */
  #join(): void {
    if (this.#rejoin) clearTimeout(this.#rejoin);
    this.#rejoin = null;
    this.#joined = false;
    this.#joinPending = true;
    this.#joinRef = String(++this.#ref);
    this.#send({
      topic: this.#phoenixTopic,
      event: 'phx_join',
      payload: {
        config: {
          broadcast: { self: false },
          presence: { key: '', enabled: this.#options.presence !== undefined },
          private: true,
        },
        access_token: this.#token,
      },
      ref: this.#joinRef,
    });
  }

  /**
   * The server let go of the topic and kept the socket: its token ran out, or
   * the topic's process failed. Join again after the same backoff a dropped
   * socket waits, with whatever token is newest by then — a stale one is
   * refused, and the next {@link setToken} joins with the fresh one.
   */
  #lost(): void {
    this.#joined = false;
    this.#joinPending = false;
    if (this.#rejoin || this.#stopped) return;
    const wait = RETRY_MS[Math.min(this.#attempt, RETRY_MS.length - 1)];
    this.#attempt++;
    this.#rejoin = unref(
      setTimeout(() => {
        this.#rejoin = null;
        if (this.#socket?.readyState === OPEN && !this.#joined && !this.#joinPending) this.#join();
      }, wait),
    );
  }

  #received(data: unknown): void {
    if (typeof data !== 'string') return;
    let frame: {
      event?: string;
      payload?: Record<string, unknown>;
      topic?: string;
      ref?: string;
    };
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    this.#heard = true;
    if (frame.topic !== this.#phoenixTopic) return;

    if (frame.event === 'broadcast') {
      const payload = frame.payload ?? {};
      const event = payload.event;
      const body = payload.payload;
      if (typeof event !== 'string') return;
      this.#options.onEvent({
        event,
        payload: (body ?? {}) as Record<string, unknown>,
      });
      return;
    }

    // Realtime drops the older of two joins of one topic and closes it with
    // that join's ref; read as this join's close, the next rejoin closed this
    // one in turn. A close with no ref is the server's own (the token ran out).
    if (frame.event === 'phx_close' || frame.event === 'phx_error') {
      if (frame.ref == null || frame.ref === this.#joinRef) this.#lost();
      return;
    }

    // A refused join answers here rather than closing the socket — the topic
    // is simply never joined, which otherwise looks like a quiet server.
    if (frame.event === 'phx_reply') {
      const payload = frame.payload ?? {};
      // Tracked on every join, a rejoin included: the server forgets an
      // entry when its socket drops, and joining again does not bring it back.
      if (payload.status === 'ok' && frame.ref === this.#joinRef) {
        this.#joined = true;
        this.#joinPending = false;
        if (this.#rejoin) clearTimeout(this.#rejoin);
        this.#rejoin = null;
        this.#attempt = 0;
        this.#track();
        return;
      }
      if (payload.status === 'error') {
        const response = payload.response;
        const reason =
          response && typeof response === 'object' && 'reason' in response
            ? String((response as { reason: unknown }).reason)
            : 'refused';
        // Said to anything sent to a topic the server has already closed,
        // whose own `phx_close` this socket never got.
        if (reason === 'unmatched topic') {
          this.#lost();
          return;
        }
        this.#report(new Error(`realtime: ${this.#options.topic}: ${reason}`));
        // Joined again on the same backoff, with the newest token. A server
        // back from a restart refuses joins for a moment, and a refusal left
        // standing kept the bot off its topic until the next renewal, most of
        // an hour.
        if (frame.ref === this.#joinRef) this.#lost();
      }
    }
  }

  #track(): void {
    const presence = this.#options.presence;
    if (presence === undefined) return;
    this.#send({
      topic: this.#phoenixTopic,
      event: 'presence',
      payload: { type: 'presence', event: 'track', payload: presence },
      ref: String(++this.#ref),
    });
  }

  #send(message: Record<string, unknown>): void {
    try {
      this.#socket?.send(JSON.stringify(message));
    } catch (error) {
      this.#report(error);
    }
  }

  #failed(error: unknown): void {
    this.#clearTimers();
    this.#socket = null;
    this.#joined = false;
    this.#joinPending = false;
    if (error) this.#report(error);
    if (this.#stopped) return;
    const wait = RETRY_MS[Math.min(this.#attempt, RETRY_MS.length - 1)];
    this.#attempt++;
    this.#retry = unref(setTimeout(() => this.#open(), wait));
  }

  #clearTimers(): void {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    if (this.#retry) clearTimeout(this.#retry);
    if (this.#rejoin) clearTimeout(this.#rejoin);
    if (this.#opening) clearTimeout(this.#opening);
    this.#heartbeat = null;
    this.#retry = null;
    this.#rejoin = null;
    this.#opening = null;
  }

  #report(error: unknown): void {
    this.#options.onError?.(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}
