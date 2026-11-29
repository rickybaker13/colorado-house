// Join the direct-booking list from the /direct page (the in-house card's QR code).
import { getServiceClient } from '@/lib/supabase';
import { sendTelegramText } from '@/lib/notify';

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;

export async function POST(request: Request) {
  try {
    const body = await request.json();
    if (body.website) return Response.json({ ok: true }); // honeypot: bots fill every field
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) return Response.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    const name = body.name ? String(body.name).trim().slice(0, 100) : null;
    const source = ['direct-page', 'house-card'].includes(body.source) ? body.source : 'direct-page';
    const { error } = await getServiceClient()
      .from('mailing_list')
      .upsert({ email, name, source, unsubscribed_at: null }, { onConflict: 'email' });
    if (error) throw error;
    await sendTelegramText(`📬 New direct-booking subscriber${name ? `: ${name}` : ''} (${source})`).catch(() => {});
    return Response.json({ ok: true });
  } catch (err) {
    console.error('Subscribe failed:', err);
    return Response.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
