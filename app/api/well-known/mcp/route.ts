// /.well-known/mcp.json: points MCP clients and directories at the booking server.
import { SITE_URL } from '@/lib/agent/property';

export function GET() {
  return Response.json(
    {
      name: 'Purgatory Townhouse',
      description:
        'Check availability, get quotes and request bookings for a 4-bedroom vacation home across from Purgatory Resort near Durango, Colorado. Bookings are confirmed by the owner.',
      url: `${SITE_URL}/api/mcp`,
      transport: 'streamable-http',
      authentication: 'none',
      docs: `${SITE_URL}/llms.txt`,
      tools: [
        'townhouse_get_property_info',
        'townhouse_get_photos',
        'townhouse_get_calendar',
        'townhouse_check_availability',
        'townhouse_get_quote',
        'townhouse_request_booking',
      ],
    },
    { headers: { 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' } }
  );
}
