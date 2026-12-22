// Makes the secret key that signs booking receipts.
//   node scripts/generate-receipt-key.mjs
// Put the printed value in Vercel as RECEIPT_SIGNING_KEY. Don't paste it into a
// chat, an email or this repo. Keep a copy in your password manager.
import { generateKeyPairSync } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
console.log('RECEIPT_SIGNING_KEY (secret):');
console.log(privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'));
console.log('\nPublic half (safe to share, keep it with the secret one):');
console.log(publicKey.export({ format: 'jwk' }).x);
