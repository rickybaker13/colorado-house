// x402: USDC deposits over HTTP 402, paid by AI agents (or any x402 client).
//
// Environment:
//   X402_PAY_TO         wallet address that receives USDC (enables x402)
//   X402_NETWORK        "base-sepolia" (default, test USDC) or "base" (real USDC)
//   CDP_API_KEY_ID      Coinbase Developer Platform key (required on "base";
//   CDP_API_KEY_SECRET  optional on base-sepolia, which can use a public test facilitator;
//                       X402_FACILITATOR_URL picks which one)
//
// Going live = set X402_NETWORK=base, a mainnet X402_PAY_TO and the CDP keys.
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer } from '@x402/core/server';
import type { HTTPAdapter, HTTPRequestContext, RouteConfig } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { generateJwt } from '@coinbase/cdp-sdk/auth';

const NETWORKS = {
  'base-sepolia': { caip: 'eip155:84532', label: 'Base Sepolia (testnet)', explorer: 'https://sepolia.basescan.org/tx/' },
  base: { caip: 'eip155:8453', label: 'Base', explorer: 'https://basescan.org/tx/' },
} as const;
type NetworkName = keyof typeof NETWORKS;

const PUBLIC_TEST_FACILITATOR = 'https://x402.org/facilitator';
const CDP_FACILITATOR = 'https://api.cdp.coinbase.com/platform/v2/x402';

// Coinbase's hosted facilitator: each call carries a short-lived JWT signed
// with the CDP API key (same scheme as @coinbase/cdp-sdk's x402 helper).
function cdpFacilitator(): HTTPFacilitatorClient {
  const { host, pathname } = new URL(CDP_FACILITATOR);
  const sign = (method: string, path: string) =>
    generateJwt({
      apiKeyId: process.env.CDP_API_KEY_ID!.trim(),
      apiKeySecret: process.env.CDP_API_KEY_SECRET!.trim().replace(/\\n/g, '\n'),
      requestMethod: method,
      requestHost: host,
      requestPath: path,
    }).then((jwt) => ({ Authorization: `Bearer ${jwt}` }));
  return new HTTPFacilitatorClient({
    url: CDP_FACILITATOR,
    createAuthHeaders: async () => {
      const [verify, settle, supported] = await Promise.all([
        sign('POST', `${pathname}/verify`),
        sign('POST', `${pathname}/settle`),
        sign('GET', `${pathname}/supported`),
      ]);
      return { verify, settle, supported };
    },
  });
}

export function x402Network(): NetworkName {
  return process.env.X402_NETWORK?.trim() === 'base' ? 'base' : 'base-sepolia';
}
export const x402NetworkInfo = () => NETWORKS[x402Network()];

function hasCdpKeys(): boolean {
  return Boolean(process.env.CDP_API_KEY_ID?.trim() && process.env.CDP_API_KEY_SECRET?.trim());
}

export function x402Enabled(): boolean {
  const payTo = process.env.X402_PAY_TO?.trim();
  if (!payTo || !/^0x[0-9a-fA-F]{40}$/.test(payTo)) return false;
  // Real USDC needs the authenticated Coinbase facilitator.
  return x402Network() === 'base-sepolia' || hasCdpKeys();
}

// Deposit amount per booking id for the request in flight (set by the route
// right before payment processing; read by the dynamic price below).
const pendingPrice = new Map<string, number>();
export function setDepositPrice(bookingId: string, usd: number) {
  pendingPrice.set(bookingId, usd);
}

let httpServer: x402HTTPResourceServer | null = null;
let ready: Promise<void> | null = null;

function bookingIdFromPath(path: string): string {
  return path.split('/').filter(Boolean).pop() || '';
}

export async function getX402Server(): Promise<x402HTTPResourceServer> {
  if (!httpServer) {
    const net = x402NetworkInfo();
    // Testnet without CDP keys: a public facilitator (X402_FACILITATOR_URL overrides it).
    const facilitator = hasCdpKeys()
      ? cdpFacilitator()
      : new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL?.trim() || PUBLIC_TEST_FACILITATOR });
    const server = new x402ResourceServer(facilitator).register(net.caip, new ExactEvmScheme());
    const route: RouteConfig = {
      accepts: {
        scheme: 'exact',
        network: net.caip,
        payTo: process.env.X402_PAY_TO!.trim(),
        price: (ctx: HTTPRequestContext) => {
          const usd = pendingPrice.get(bookingIdFromPath(ctx.path));
          if (!usd) throw new Error('No deposit amount for this booking');
          return `$${usd.toFixed(2)}`;
        },
        maxTimeoutSeconds: 300,
      },
      description: 'Purgatory Townhouse: 50% booking deposit',
      mimeType: 'application/json',
      serviceName: 'Purgatory Townhouse direct booking',
    };
    httpServer = new x402HTTPResourceServer(server, route);
  }
  if (!ready) {
    ready = httpServer.initialize().catch((err) => {
      ready = null; // retry on the next request
      throw err;
    });
  }
  await ready;
  return httpServer;
}

export function requestContext(request: Request): HTTPRequestContext {
  const url = new URL(request.url);
  const adapter: HTTPAdapter = {
    getHeader: (n) => request.headers.get(n) ?? undefined,
    getMethod: () => request.method,
    getPath: () => url.pathname,
    getUrl: () => request.url,
    getAcceptHeader: () => request.headers.get('accept') || '',
    getUserAgent: () => request.headers.get('user-agent') || '',
    getQueryParams: () => Object.fromEntries(url.searchParams.entries()),
    getQueryParam: (n) => url.searchParams.get(n) ?? undefined,
  };
  return {
    adapter,
    path: url.pathname,
    decodedPath: url.pathname,
    method: request.method,
    paymentHeader: request.headers.get('payment-signature') || request.headers.get('x-payment') || undefined,
  };
}
