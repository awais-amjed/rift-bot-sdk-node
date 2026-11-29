import { createDecipheriv } from 'node:crypto';

import { verifySignature } from './crypto.ts';
import type { BotSession } from './session.ts';

/** GCM's tag, which the Dart side puts after the ciphertext. */
const TAG_BYTES = 16;

/**
 * How long a sender's key is trusted from the cache before a signature that
 * fails against it sends the bot to ask again.
 */
const RECHECK_AFTER_MS = 60_000;

/**
 * Open an AES-256-GCM body — a DM under its conversation key, a channel message
 * under the channel key. The tag is the last 16 bytes, concatenated by the Dart
 * side rather than carried beside them.
 */
export function open(ciphertext: string, nonce: string, key: Buffer): string {
  const sealed = Buffer.from(ciphertext, 'base64');
  // Fewer bytes than a tag is not a body: given to Node as it was, a four-byte
  // "ciphertext" became a four-byte tag over nothing, which it accepts.
  if (sealed.length < TAG_BYTES) throw new Error('shorter than its tag');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
  return Buffer.concat([
    decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Ed25519 public keys, by user, fetched once.
 *
 * Every message is verified before a bot acts on it, so this is asked for on
 * every row of every poll — and a member's signing key rarely changes under a
 * running process. A miss is cached as nothing rather than as null so an
 * author who has published no key is not re-fetched forever. When it does
 * change (an account moved to a new identity), a signature that fails sends
 * the bot to ask once more, no more than once a minute per member.
 */
export class SenderKeys {
  readonly session: BotSession;
  readonly #keys = new Map<string, { key: Buffer | null; at: number }>();

  constructor(session: BotSession) {
    this.session = session;
  }

  async publicKeyFor(userId: string): Promise<Buffer | null> {
    const cached = this.#keys.get(userId);
    if (cached !== undefined) return cached.key;
    return this.#fetch(userId);
  }

  async #fetch(userId: string): Promise<Buffer | null> {
    const rows = await this.session.select<{ public_key: string | null }>(
      `users?select=public_key&id=eq.${userId}`,
    );
    const key = rows[0]?.public_key;
    const bytes = key ? Buffer.from(key, 'base64') : null;
    this.#keys.set(userId, { key: bytes, at: Date.now() });
    return bytes;
  }

  /** Whether [userId] signed [payload]. False for a member with no key. */
  async signedBy(userId: string, payload: string, signature: string): Promise<boolean> {
    const key = await this.publicKeyFor(userId);
    if (key && verifySignature(payload, signature, key)) return true;
    const cached = this.#keys.get(userId);
    if (!cached || Date.now() - cached.at < RECHECK_AFTER_MS) return false;
    const fresh = await this.#fetch(userId);
    return fresh !== null && !(key && fresh.equals(key)) && verifySignature(payload, signature, fresh);
  }
}
