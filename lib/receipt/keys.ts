// Ed25519 keys for signing receipts.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { canonicalize } from './canonical';

/** A public key as published for anyone to check receipts with (a JWK). */
export interface PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid: string;
}

export interface Signer {
  keyId: string;
  publicJwk: PublicJwk;
  sign(data: Buffer): string;
}

/** The key's fingerprint (RFC 7638), so an ID can't be reused for another key. */
export function keyIdFor(x: string): string {
  return createHash('sha256').update(canonicalize({ crv: 'Ed25519', kty: 'OKP', x })).digest('base64url');
}

export function publicJwkFromX(x: string): PublicJwk {
  return { kty: 'OKP', crv: 'Ed25519', x, kid: keyIdFor(x) };
}

/** Load a private key made by scripts/generate-receipt-key.mjs. */
export function loadSigner(base64Pkcs8: string): Signer {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(base64Pkcs8.trim(), 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    // Never echo the value or the underlying error: it is a secret.
    throw new Error('The receipt signing key could not be read.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The receipt signing key must be an Ed25519 key.');
  const { x } = createPublicKey(key).export({ format: 'jwk' }) as { x: string };
  const publicJwk = publicJwkFromX(x);
  return { keyId: publicJwk.kid, publicJwk, sign: (data) => sign(null, data, key).toString('base64url') };
}

export function verifySignature(jwk: PublicJwk, data: Buffer, signature: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: 'jwk' });
    return key.asymmetricKeyType === 'ed25519' && verify(null, data, key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** A fresh private key, as the text that loadSigner reads. */
export function generatePrivateKey(): string {
  return generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
}
