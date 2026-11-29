import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { Bot, type BotMessage } from '../src/bot.ts';
import { deriveServerIdentity, sign, signedPayload } from '../src/crypto.ts';
import { BotError, type BotSession } from '../src/session.ts';

/**
 * The poll a bot hears its commands through. Every case here is something
 * that failed without a word: a forged command acted on, a handler's error
 * ending the process, a row that landed mid-pass left for the next poll.
 */

const member = deriveServerIdentity(randomBytes(32), 'server.invalid', 'server-1');

/** A member's command row, signed the way the app signs one. */
function commandRow(id: number, text: string, signer = member) {
  return {
    id,
    channel_id: 'c',
    sender_id: 'm',
    ciphertext: text,
    nonce: '',
    key_version: 0,
    signature: sign(signedPayload('c', 0, '', text), signer.privateKey),
    action_id: null,
    action_value: null,
    reply_to: null,
  };
}

/** A session holding [rows] for the bot, answering as PostgREST would. */
function fakeSession(rows: Record<string, unknown>[], extra: Partial<Record<string, unknown>> = {}) {
  const calls = { logins: 0 };
  const session = {
    url: 'https://server.invalid',
    serverId: 'server-1',
    userId: 'bot-1',
    token: 'jwt',
    async login() {
      calls.logins++;
    },
    async publishChatKey() {},
    async select(query: string) {
      if (query.startsWith('users?select=public_key')) {
        return [{ public_key: member.publicKey.toString('base64') }];
      }
      if (query.includes('order=id.desc')) return [];
      if (query.startsWith('messages?')) {
        const after = Number(/id=gt\.(\d+)/.exec(query)?.[1] ?? 0);
        return rows.filter((r) => (r.id as number) > after).sort((a, b) => (a.id as number) - (b.id as number));
      }
      return [];
    },
    ...extra,
  } as unknown as BotSession;
  return { session, calls };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a command its sender did not sign is dropped', async () => {
  const other = deriveServerIdentity(randomBytes(32), 'server.invalid', 'server-1');
  const unsigned = { ...commandRow(6, '/ban everyone'), signature: null };
  const rows = [commandRow(5, '/ban everyone', other), unsigned, commandRow(7, '/hello')];
  const { session } = fakeSession(rows);
  const bot = new Bot(session, 20, { realtime: false });
  const got: number[] = [];
  await bot.listen((m: BotMessage) => {
    got.push(m.id);
  });
  await wait(80);
  bot.stop();
  assert.deepEqual(got, [7]);
});

test('a handler that throws is reported, and the rows after it are still handed on', async () => {
  const rows = [commandRow(5, '/boom'), commandRow(6, '/fine')];
  const { session } = fakeSession(rows);
  const bot = new Bot(session, 20, { realtime: false });
  const errors: string[] = [];
  bot.onError((e) => errors.push(e.message));
  const got: number[] = [];
  await bot.listen((m) => {
    if (m.text === '/boom') throw new TypeError('the handler fell over');
    got.push(m.id);
  });
  await wait(80);
  bot.stop();
  assert.deepEqual(got, [6]);
  assert.ok(errors.some((e) => e.includes('the handler fell over')), errors.join(', '));
});

test('a sign-in that fails while the session is renewed is reported, not thrown', async () => {
  // The login failing while the server restarts used to escape the poll as an
  // unhandled rejection, which ends the process.
  let first = true;
  const { session } = fakeSession([], {
    async login() {
      if (first) {
        first = false;
        return;
      }
      throw new BotError('login failed: 503', 503);
    },
    async select(query: string) {
      if (query.includes('order=id.desc')) return [];
      throw new BotError('messages: 401: JWT expired', 401);
    },
  });
  const bot = new Bot(session, 20, { realtime: false });
  const errors: BotError[] = [];
  bot.onError((e) => errors.push(e));
  await bot.listen(() => {});
  await wait(80);
  bot.stop();
  assert.ok(errors.some((e) => e.status === 503));
});

test('an onError that throws does not take the process with it', async () => {
  const rows = [commandRow(5, '/boom')];
  const { session } = fakeSession(rows);
  const bot = new Bot(session, 20, { realtime: false });
  bot.onError(() => {
    throw new Error('the error handler fell over too');
  });
  await bot.listen(() => {
    throw new Error('boom');
  });
  await wait(60);
  bot.stop();
});

test('a command that lands while a handler runs is read when it returns, not at the next poll', async () => {
  const rows = [commandRow(5, '/play')];
  const { session } = fakeSession(rows);
  // The poll ticks once while /play is joining: that tick finds a pass
  // running, and the pass goes round again rather than leaving /stop for the
  // tick after.
  const bot = new Bot(session, 300, { realtime: false });
  const got: { id: number; at: number }[] = [];
  const start = Date.now();
  await bot.listen(async (m) => {
    got.push({ id: m.id, at: Date.now() - start });
    if (m.id === 5) {
      rows.push(commandRow(6, '/stop'));
      await wait(450);
    }
  });
  await wait(1_000);
  bot.stop();
  assert.deepEqual(got.map((g) => g.id), [5, 6]);
  assert.ok(got[1].at < 850, `/stop waited until ${got[1].at} ms`);
});

test('a second listen is refused', async () => {
  const { session } = fakeSession([]);
  const bot = new Bot(session, 1_000, { realtime: false });
  await bot.listen(() => {});
  await assert.rejects(bot.listen(() => {}), /already listening/);
  bot.stop();
});
