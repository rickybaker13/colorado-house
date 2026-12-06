// /.well-known/x402: x402 capability manifest (draft-hawkins-x402-dns-discovery).
// Tells agents and indexers that this site takes booking deposits in USDC over x402.
import { SITE_URL } from '@/lib/agent/property';
import { x402Enabled, x402Network, x402NetworkInfo } from '@/lib/payments/x402';

export const dynamic = 'force-dynamic';

const USDC: Record<string, string> = {
  'eip155:8453': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'eip155:84532': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
};

export function GET() {
  // Only advertise once it takes real USDC.
  if (!x402Enabled() || x402Network() !== 'base') {
    return Response.json({ error: 'x402 is not enabled on this host.' }, { status: 404 });
  }
  const net = x402NetworkInfo().caip;
  return Response.json(
    {
      x402Version: 2,
      kind: 'resource-server',
      name: 'Purgatory Townhouse direct booking',
      description:
        'Vacation home across from Purgatory Resort near Durango, Colorado (sleeps 10). AI agents can request a booking through the MCP server and, after the owner approves, pay the 50% deposit in USDC over x402.',
      resources: [
        {
          url: `${SITE_URL}/api/x402/deposit/{bookingId}`,
          method: 'GET',
          description:
            '50% booking deposit. Priced per booking. The booking-specific URL (with its access token) is returned by the townhouse_request_booking tool of the MCP server; it answers 409 until the owner approves.',
          scheme: 'exact',
          network: net,
          asset: { symbol: 'USDC', decimals: 6, address: USDC[net] },
          price: 'varies (50% of the booking total)',
        },
      ],
      mcp: `${SITE_URL}/api/mcp`,
      docs: `${SITE_URL}/llms.txt`,
      attestation: { type: 'none' },
      updated: '2026-12-05T00:00:00Z',
    },
    { headers: { 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' } }
  );
}
