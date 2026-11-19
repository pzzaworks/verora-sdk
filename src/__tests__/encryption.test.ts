import nacl from 'tweetnacl';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import {
  decodeText,
  decryptQuery,
  decryptResponse,
  deriveEncryptionKeyPair,
  encodeText,
  encryptQuery,
  encryptResponse,
  fromBase64,
  generateEncryptionKeyPair,
  isValidPublicKey,
  toBase64,
  type ResponseContext,
} from '../encryption';
import { EncryptionContextMismatchError, EncryptionError } from '../errors';

const requester = privateKeyToAccount('0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a');

const context: ResponseContext = {
  chainId: 11155111,
  queryConsumer: '0x5FC8d32690cc91D4c39d9d3abcBD16989F875707',
  queryId: `0x${'aa'.repeat(32)}`,
  agentId: `0x${'bb'.repeat(32)}`,
};

/**
 * Fixed response produced by `encryptResponse` for `context`, sealed to the key pair derived from 32 bytes of
 * 0x07. It pins the wire format: the app's decryption (verora-app `src/lib/encryption.ts`) is tested against the
 * same vector, so any change to the context digest or key derivation breaks both suites.
 */
const VECTOR_SECRET_KEY = new Uint8Array(32).fill(7);
const VECTOR_PLAINTEXT = '{"answer":"bound to its slot"}';
const VECTOR_RESPONSE: Hex =
  '0x7b2276657273696f6e223a322c22636f6e74657874223a226e636f747050324a465254316d4e327430472b5879454a79646f31466f57736632322f63684c4b51714f513d222c2263697068657274657874223a2255364453534e316b336435654a5930435536426c6d74463273517871766f4f76567a345666396278485762316c616a565064724c7048787943584c6230673d3d222c226e6f6e6365223a22414d716d357439515443334b4976724574435a6a6d474b79767138586a447849222c22657068656d6572616c5075626c69634b6579223a224a532f52745679775446577458433638447437685831794d396d6c30734c762f6176466f34504d634977513d227d';

describe('encryption', () => {
  it('derives the same key pair from the same wallet every time', async () => {
    const sign = (message: string) => requester.signMessage({ message });
    const first = await deriveEncryptionKeyPair(sign);
    const second = await deriveEncryptionKeyPair(sign);

    expect(first.publicKey).toBe(second.publicKey);
    expect(isValidPublicKey(first.publicKey)).toBe(true);
  });

  it('round-trips an encrypted query and response between requester and agent', async () => {
    const requesterKeys = await deriveEncryptionKeyPair((message) => requester.signMessage({ message }));
    const agentKeys = generateEncryptionKeyPair();

    const queryData = encryptQuery('What is the BTC price?', agentKeys.publicKey, requesterKeys.publicKey);
    expect(decodeText(queryData)).not.toContain('BTC');

    const { prompt, replyPublicKey } = decryptQuery(queryData, agentKeys.secretKey);
    expect(prompt).toBe('What is the BTC price?');
    expect(replyPublicKey).toBe(requesterKeys.publicKey);

    const responseData = encryptResponse('{"price":45000}', replyPublicKey, context);
    expect(decodeText(responseData)).not.toContain('45000');
    expect(decryptResponse(responseData, requesterKeys.secretKey, context)).toBe('{"price":45000}');
  });

  it('decrypts the pinned wire-format vector', () => {
    expect(decryptResponse(VECTOR_RESPONSE, nacl.box.keyPair.fromSecretKey(VECTOR_SECRET_KEY).secretKey, context)).toBe(VECTOR_PLAINTEXT);
    const sealed = JSON.parse(decodeText(VECTOR_RESPONSE)) as Record<string, unknown>;
    expect(Object.keys(sealed)).toEqual(['version', 'context', 'ciphertext', 'nonce', 'ephemeralPublicKey']);
    expect(sealed.version).toBe(2);
  });

  it('binds a response to its chain, QueryConsumer, query, and agent', () => {
    const replyKeys = generateEncryptionKeyPair();
    const responseData = encryptResponse('secret', replyKeys.publicKey, context);
    const elsewhere: ResponseContext[] = [
      { ...context, chainId: 31337 },
      { ...context, queryConsumer: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' },
      { ...context, queryId: `0x${'cc'.repeat(32)}` },
      { ...context, agentId: `0x${'dd'.repeat(32)}` },
    ];
    for (const other of elsewhere) {
      expect(() => decryptResponse(responseData, replyKeys.secretKey, other)).toThrow(EncryptionContextMismatchError);
    }
    // Address and hex casing are not part of the binding
    const recased = { ...context, queryConsumer: context.queryConsumer.toLowerCase() as Hex, queryId: context.queryId.toUpperCase().replace('0X', '0x') as Hex };
    expect(decryptResponse(responseData, replyKeys.secretKey, recased)).toBe('secret');
  });

  it('does not rely on the clear-text context field: a relabelled copy still fails to authenticate', () => {
    const replyKeys = generateEncryptionKeyPair();
    const otherQuery = { ...context, queryId: `0x${'cc'.repeat(32)}` as Hex };
    const copied = JSON.parse(decodeText(encryptResponse('secret', replyKeys.publicKey, otherQuery))) as Record<string, unknown>;
    // An attacker swaps in the digest of the target slot, taken from any honest response to it
    const honest = JSON.parse(decodeText(encryptResponse('x', replyKeys.publicKey, context))) as Record<string, unknown>;
    const relabelled = encodeText(JSON.stringify({ ...copied, context: honest.context }));

    const error: unknown = (() => {
      try {
        decryptResponse(relabelled, replyKeys.secretKey, context);
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(EncryptionError);
    expect((error as Error).message).toMatch(/Decryption failed/);
  });

  it('rejects responses in the unbound pre-v2 format with a clear error', () => {
    const replyKeys = generateEncryptionKeyPair();
    const ephemeral = nacl.box.keyPair();
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const legacy = encodeText(
      JSON.stringify({
        ciphertext: toBase64(nacl.box(new TextEncoder().encode('old answer'), nonce, fromBase64(replyKeys.publicKey), ephemeral.secretKey)),
        nonce: toBase64(nonce),
        ephemeralPublicKey: toBase64(ephemeral.publicKey),
      }),
    );
    expect(() => decryptResponse(legacy, replyKeys.secretKey, context)).toThrow(/not in the supported format \(version 2/);
  });

  it('fails closed on the wrong key, tampering, and invalid input', () => {
    const agentKeys = generateEncryptionKeyPair();
    const replyKeys = generateEncryptionKeyPair();
    const responseData = encryptResponse('secret', replyKeys.publicKey, context);

    expect(() => decryptResponse(responseData, generateEncryptionKeyPair().secretKey, context)).toThrow(EncryptionError);

    const sealed = JSON.parse(decodeText(responseData)) as { ciphertext: string };
    const bytes = fromBase64(sealed.ciphertext);
    bytes[0] ^= 0xff;
    const tampered = encodeText(JSON.stringify({ ...JSON.parse(decodeText(responseData)), ciphertext: toBase64(bytes) }));
    expect(() => decryptResponse(tampered, replyKeys.secretKey, context)).toThrow(EncryptionError);

    expect(() => encryptQuery('x', 'not-a-key', replyKeys.publicKey)).toThrow(EncryptionError);
    expect(() => encryptQuery('x', agentKeys.publicKey, 'not-a-key')).toThrow(EncryptionError);
    expect(() => encryptResponse('x', 'not-a-key', context)).toThrow(EncryptionError);
    expect(() => decryptResponse(encodeText('plain text'), replyKeys.secretKey, context)).toThrow(EncryptionError);
  });

  it('rejects an invalid response context', () => {
    const keys = generateEncryptionKeyPair();
    const invalid: ResponseContext[] = [
      { ...context, chainId: 0 },
      { ...context, chainId: 1.5 },
      { ...context, queryConsumer: '0x1234' },
      { ...context, queryId: '0x1234' },
      { ...context, agentId: `0x${'zz'.repeat(32)}` as Hex },
    ];
    for (const other of invalid) {
      expect(() => encryptResponse('x', keys.publicKey, other)).toThrow(/Invalid response context/);
    }
  });

  it('rejects malformed encrypted payloads with EncryptionError', () => {
    const keys = generateEncryptionKeyPair();
    const sealed = JSON.parse(decodeText(encryptResponse('secret', keys.publicKey, context))) as Record<string, unknown>;
    const variants: unknown[] = [
      [],
      42,
      { ...sealed, version: '2' },
      { ...sealed, context: undefined },
      { ...sealed, context: toBase64(new Uint8Array(31)) },
      { ...sealed, nonce: undefined },
      { ...sealed, nonce: toBase64(new Uint8Array(12)) },
      { ...sealed, ephemeralPublicKey: toBase64(new Uint8Array(31)) },
      { ...sealed, ciphertext: 'not base64!' },
      { ...sealed, ciphertext: toBase64(new Uint8Array(4)) },
    ];
    for (const variant of variants) {
      expect(() => decryptResponse(encodeText(JSON.stringify(variant)), keys.secretKey, context)).toThrow(EncryptionError);
    }
    expect(() => decryptResponse(encodeText(JSON.stringify(sealed)), new Uint8Array(5), context)).toThrow(EncryptionError);
    expect(() => decryptQuery(encodeText(JSON.stringify(sealed)), keys.secretKey)).toThrow(EncryptionError);
    expect(() => fromBase64('abc')).toThrow(EncryptionError);
  });

  it('encodes base64 compatibly with Node', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(Array.from(fromBase64(toBase64(bytes)))).toEqual(Array.from(bytes));
  });
});
