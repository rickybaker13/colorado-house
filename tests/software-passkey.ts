// A passkey made in software, for tests. (That this is possible is why the site
// calls a first-time device "new" and never says "identity verified".)
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest();
const bytes = (b: Buffer) => Buffer.concat([Buffer.from([0x58, b.length]), b]); // CBOR, up to 255 bytes
const text = (s: string) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);

export function softwarePasskey(origin: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const id = randomBytes(16);
  const rpHash = sha(new URL(origin).hostname);
  const clientData = (type: string, challenge: string, from: string) => Buffer.from(JSON.stringify({ type, challenge, origin: from, crossOrigin: false }));
  const flags = (unlocked: boolean, extra = 0) => Buffer.from([0x01 | (unlocked ? 0x04 : 0) | extra]);
  const counter = Buffer.alloc(4);

  return {
    id: b64(id),
    register(challenge: string, unlocked = true) {
      const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), bytes(Buffer.from(x!, 'base64url')), Buffer.from([0x22]), bytes(Buffer.from(y!, 'base64url'))]);
      const authData = Buffer.concat([rpHash, flags(unlocked, 0x40), counter, Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
      const attestation = Buffer.concat([Buffer.from([0xa3]), text('fmt'), text('none'), text('attStmt'), Buffer.from([0xa0]), text('authData'), bytes(authData)]);
      return {
        id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(clientData('webauthn.create', challenge, origin)), attestationObject: b64(attestation) },
      };
    },
    approve(challenge: string, { unlocked = true, from = origin } = {}) {
      const authData = Buffer.concat([rpHash, flags(unlocked), counter]);
      const client = clientData('webauthn.get', challenge, from);
      return {
        id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(client), authenticatorData: b64(authData), signature: b64(sign('sha256', Buffer.concat([authData, sha(client)]), privateKey)) },
      };
    },
  };
}
