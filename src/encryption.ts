import nacl from 'tweetnacl';
import { encodeAbiParameters, hexToBytes, isAddress, isHex, sha256, stringToBytes, toHex, type Address, type Hex } from 'viem';
import { EncryptionContextMismatchError, EncryptionError } from './errors';

/**
 * End-to-end encryption for Verora queries (X25519 + XSalsa20-Poly1305 via tweetnacl).
 *
 * Wire format (UTF-8 JSON stored as the query/response bytes on-chain):
 * - encrypted query:    { ciphertext, nonce, ephemeralPublicKey, replyPublicKey }
 * - encrypted response: { version: 2, context, ciphertext, nonce, ephemeralPublicKey }
 * Binary fields are base64. Every message uses a fresh ephemeral sender key. `replyPublicKey` is the
 * requester's long-lived encryption key that the agent encrypts its response to.
 *
 * Responses are bound to the exact answer slot they were written for: chain ID, QueryConsumer, query ID,
 * and agent ID. XSalsa20-Poly1305 has no associated-data input, so the binding goes into the key:
 *
 *   contextDigest = sha256("Verora encrypted response v2" || abi.encode(chainId, queryConsumer, queryId, agentId))
 *   key           = sha512(x25519+hsalsa20 shared key || contextDigest)[0..32]   (nacl.box.before, nacl.hash)
 *   ciphertext    = secretbox(answer, nonce, key)
 *
 * A ciphertext copied into another query or submitted by another agent therefore never authenticates. The
 * `context` field carries `contextDigest` in the clear only so a mismatch can be reported precisely; it is
 * public information and the binding does not rely on it.
 */

/** Message a wallet signs to derive its encryption key. Must stay identical across app, SDK, and agents. */
export const ENCRYPTION_KEY_MESSAGE =
  'Verora encryption key v1\n\nSign to unlock end-to-end encrypted queries. This does not send a transaction or cost gas.';

/** Version of the encrypted response format; only this version is produced and accepted */
export const ENCRYPTED_RESPONSE_VERSION = 2;

/** Domain separator of the response context digest. Part of the wire format. */
const RESPONSE_CONTEXT_DOMAIN = 'Verora encrypted response v2';

const CONTEXT_DIGEST_BYTES = 32;

export interface EncryptionKeyPair {
  publicKey: string;
  secretKey: Uint8Array;
}

export interface EncryptedMessage {
  ciphertext: string;
  nonce: string;
  ephemeralPublicKey: string;
}

export interface EncryptedQuery extends EncryptedMessage {
  replyPublicKey: string;
}

export interface EncryptedResponse extends EncryptedMessage {
  version: typeof ENCRYPTED_RESPONSE_VERSION;
  /** base64 `contextDigest` of the slot the response was encrypted for */
  context: string;
}

/**
 * The answer slot an encrypted response belongs to. An `AgentQueryRequest` already has these fields, so an
 * agent passes its (verified) request as is.
 */
export interface ResponseContext {
  chainId: number;
  queryConsumer: Address;
  queryId: Hex;
  agentId: Hex;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decodes standard (padded) base64; throws `EncryptionError` on anything else */
export function fromBase64(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    throw new EncryptionError('Invalid base64');
  }
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

export function isValidPublicKey(publicKey: string): boolean {
  try {
    return fromBase64(publicKey).length === nacl.box.publicKeyLength;
  } catch {
    return false;
  }
}

/**
 * Derives a deterministic encryption key pair from a wallet signature of `ENCRYPTION_KEY_MESSAGE`.
 * The same wallet always gets the same key, so responses stay decryptable after reloads without
 * storing any secret. Requires a deterministic signer (standard EOAs sign deterministically).
 *
 * Only ask users to sign `ENCRYPTION_KEY_MESSAGE` on origins you trust (your own app or backend): anyone who
 * obtains that signature can derive the key and read every encrypted answer sent to it.
 */
export async function deriveEncryptionKeyPair(signMessage: (message: string) => Promise<Hex>): Promise<EncryptionKeyPair> {
  const signature = await signMessage(ENCRYPTION_KEY_MESSAGE);
  const seed = hexToBytes(sha256(signature));
  const keyPair = nacl.box.keyPair.fromSecretKey(seed);
  return { publicKey: toBase64(keyPair.publicKey), secretKey: keyPair.secretKey };
}

/** Generates a random key pair (agents typically use one long-lived key pair) */
export function generateEncryptionKeyPair(): EncryptionKeyPair {
  const keyPair = nacl.box.keyPair();
  return { publicKey: toBase64(keyPair.publicKey), secretKey: keyPair.secretKey };
}

const isBytes32 = (value: unknown): value is Hex => typeof value === 'string' && isHex(value, { strict: true }) && value.length === 66;

/** `sha256(domain || abi.encode(chainId, queryConsumer, queryId, agentId))` of a validated context */
function responseContextDigest(context: ResponseContext): Uint8Array {
  if (typeof context !== 'object' || context === null) throw new EncryptionError('Invalid response context');
  const { chainId, queryConsumer, queryId, agentId } = context;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) throw new EncryptionError('Invalid response context: chainId');
  if (typeof queryConsumer !== 'string' || !isAddress(queryConsumer, { strict: false })) {
    throw new EncryptionError('Invalid response context: queryConsumer');
  }
  if (!isBytes32(queryId)) throw new EncryptionError('Invalid response context: queryId');
  if (!isBytes32(agentId)) throw new EncryptionError('Invalid response context: agentId');

  const encoded = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [BigInt(chainId), queryConsumer, queryId, agentId],
  );
  const domain = stringToBytes(RESPONSE_CONTEXT_DOMAIN);
  const body = hexToBytes(encoded);
  const input = new Uint8Array(domain.length + body.length);
  input.set(domain);
  input.set(body, domain.length);
  return sha256(input, 'bytes');
}

/** Secretbox key of a response: the box shared key, bound to the context digest */
function responseKey(sharedKey: Uint8Array, contextDigest: Uint8Array): Uint8Array {
  const input = new Uint8Array(sharedKey.length + contextDigest.length);
  input.set(sharedKey);
  input.set(contextDigest, sharedKey.length);
  return nacl.hash(input).slice(0, nacl.secretbox.keyLength);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return toHex(a) === toHex(b);
}

function seal(plaintext: string, recipientPublicKey: string): EncryptedMessage {
  if (!isValidPublicKey(recipientPublicKey)) throw new EncryptionError('Invalid recipient public key');
  const ephemeral = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const ciphertext = nacl.box(new TextEncoder().encode(plaintext), nonce, fromBase64(recipientPublicKey), ephemeral.secretKey);
  return { ciphertext: toBase64(ciphertext), nonce: toBase64(nonce), ephemeralPublicKey: toBase64(ephemeral.publicKey) };
}

/** Decoded binary fields of an encrypted message, length-checked */
interface SealedBox {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  ephemeralPublicKey: Uint8Array;
}

function decodeField(record: ReadonlyMap<string, unknown>, field: keyof EncryptedQuery | keyof EncryptedResponse, expectedLength?: number): Uint8Array {
  const value = record.get(field);
  if (typeof value !== 'string') throw new EncryptionError(`Encrypted message has no ${field}`);
  const bytes = fromBase64(value);
  if (expectedLength !== undefined && bytes.length !== expectedLength) throw new EncryptionError(`Encrypted message has an invalid ${field}`);
  return bytes;
}

function toSealedBox(record: ReadonlyMap<string, unknown>): SealedBox {
  const ciphertext = decodeField(record, 'ciphertext');
  // box and secretbox share the 16-byte Poly1305 overhead
  if (ciphertext.length < nacl.box.overheadLength) throw new EncryptionError('Encrypted message has an invalid ciphertext');
  return {
    ciphertext,
    nonce: decodeField(record, 'nonce', nacl.box.nonceLength),
    ephemeralPublicKey: decodeField(record, 'ephemeralPublicKey', nacl.box.publicKeyLength),
  };
}

function assertSecretKey(secretKey: Uint8Array): void {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== nacl.box.secretKeyLength) throw new EncryptionError('Invalid secret key');
}

function open(box: SealedBox, secretKey: Uint8Array): string {
  assertSecretKey(secretKey);
  const plaintext = nacl.box.open(box.ciphertext, box.nonce, box.ephemeralPublicKey, secretKey);
  if (!plaintext) throw new EncryptionError('Decryption failed: wrong key or tampered ciphertext');
  return new TextDecoder().decode(plaintext);
}

function parseMessage(bytes: Hex): ReadonlyMap<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(hexToBytes(bytes)));
  } catch {
    throw new EncryptionError('Payload is not an encrypted Verora message');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new EncryptionError('Payload is not an encrypted Verora message');
  return new Map<string, unknown>(Object.entries(value));
}

function encodeJson(value: object): Hex {
  return toHex(new TextEncoder().encode(JSON.stringify(value)));
}

/** Runs a crypto step and reports any failure as `EncryptionError` */
function guard<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof EncryptionError) throw error;
    throw new EncryptionError(error instanceof Error ? error.message : 'Encryption failed');
  }
}

/** Requester side: encrypts a prompt for an agent; the result is the `queryData` of an `encrypted` query */
export function encryptQuery(prompt: string, agentPublicKey: string, replyPublicKey: string): Hex {
  return guard(() => {
    if (!isValidPublicKey(replyPublicKey)) throw new EncryptionError('Invalid reply public key');
    const query: EncryptedQuery = { ...seal(prompt, agentPublicKey), replyPublicKey };
    return encodeJson(query);
  });
}

/**
 * Requester side: decrypts an agent's response to the query and agent in `context`. Throws
 * `EncryptionContextMismatchError` when the response was encrypted for another slot (for example a
 * ciphertext copied from another query) and `EncryptionError` on any other malformed, unsupported, or
 * foreign payload.
 */
export function decryptResponse(responseData: Hex, secretKey: Uint8Array, context: ResponseContext): string {
  return guard(() => {
    const record = parseMessage(responseData);
    if (record.get('version') !== ENCRYPTED_RESPONSE_VERSION) {
      throw new EncryptionError(`Encrypted response is not in the supported format (version ${ENCRYPTED_RESPONSE_VERSION}, bound to its query and agent)`);
    }
    const contextDigest = responseContextDigest(context);
    if (!sameBytes(decodeField(record, 'context', CONTEXT_DIGEST_BYTES), contextDigest)) throw new EncryptionContextMismatchError();

    const box = toSealedBox(record);
    assertSecretKey(secretKey);
    const key = responseKey(nacl.box.before(box.ephemeralPublicKey, secretKey), contextDigest);
    const plaintext = nacl.secretbox.open(box.ciphertext, box.nonce, key);
    if (!plaintext) throw new EncryptionError('Decryption failed: wrong key or tampered ciphertext');
    return new TextDecoder().decode(plaintext);
  });
}

/** Agent side: decrypts an encrypted query and returns the prompt plus the key to answer to */
export function decryptQuery(queryData: Hex, agentSecretKey: Uint8Array): { prompt: string; replyPublicKey: string } {
  return guard(() => {
    const record = parseMessage(queryData);
    const replyPublicKey = record.get('replyPublicKey');
    if (typeof replyPublicKey !== 'string' || !isValidPublicKey(replyPublicKey)) {
      throw new EncryptionError('Encrypted query has no valid replyPublicKey');
    }
    return { prompt: open(toSealedBox(record), agentSecretKey), replyPublicKey };
  });
}

/**
 * Agent side: encrypts a response for the requester, bound to the query and agent it answers; the result
 * is the agent's `responseData`. Pass the request verified with `verifyAgentQueryRequest` as `context`.
 */
export function encryptResponse(response: string, replyPublicKey: string, context: ResponseContext): Hex {
  return guard(() => {
    if (!isValidPublicKey(replyPublicKey)) throw new EncryptionError('Invalid recipient public key');
    const contextDigest = responseContextDigest(context);
    const ephemeral = nacl.box.keyPair();
    const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const key = responseKey(nacl.box.before(fromBase64(replyPublicKey), ephemeral.secretKey), contextDigest);
    const ciphertext = nacl.secretbox(new TextEncoder().encode(response), nonce, key);
    const sealed: EncryptedResponse = {
      version: ENCRYPTED_RESPONSE_VERSION,
      context: toBase64(contextDigest),
      ciphertext: toBase64(ciphertext),
      nonce: toBase64(nonce),
      ephemeralPublicKey: toBase64(ephemeral.publicKey),
    };
    return encodeJson(sealed);
  });
}

/** Plaintext helpers for non-encrypted queries */
export function encodeText(text: string): Hex {
  return toHex(new TextEncoder().encode(text));
}

export function decodeText(data: Hex): string {
  return new TextDecoder().decode(hexToBytes(data));
}
