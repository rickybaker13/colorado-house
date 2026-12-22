// /.well-known/receipt-keys.json: the public keys that anyone can use to check
// a booking receipt from this house (a standard JSON Web Key Set).
import { receiptPublicKeys } from '@/lib/booking-receipt';

export const dynamic = 'force-dynamic';

export function GET() {
  const keys = receiptPublicKeys();
  if (!keys.length) return Response.json({ error: 'Receipts are not enabled on this host.' }, { status: 404 });
  return Response.json(
    { keys: keys.map((k) => ({ ...k, use: 'sig', alg: 'EdDSA' })) },
    { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' } },
  );
}
