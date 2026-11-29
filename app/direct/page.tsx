// Landing page for the "book direct" card left in the house (QR code points
// here with ?src=card). Explains the direct price and collects opt-ins.
import type { Metadata } from 'next';
import Link from 'next/link';
import SubscribeForm from './SubscribeForm';

export const metadata: Metadata = {
  title: 'Book Direct Next Time | Purgatory Townhouse',
  description: 'Book the Purgatory Townhouse directly at 15% below Airbnb, and get open dates first.',
};

export default async function DirectPage({ searchParams }: { searchParams: Promise<{ src?: string }> }) {
  const { src } = await searchParams;
  return (
    <div className="min-h-screen bg-charcoal pt-28 pb-20">
      <div className="max-w-xl mx-auto px-4 space-y-8 font-sans">
        <div>
          <p className="text-xs uppercase tracking-wider text-white/40">Purgatory Townhouse</p>
          <h1 className="font-display text-display-md mt-2 text-snow">Come back for less</h1>
          <p className="text-white/60 mt-3">
            Booking directly with us costs 15% less than Airbnb for the same nights, with the same cleaning fee and no service fee.
            You deal with us, the owners, from request to checkout.
          </p>
        </div>
        <Link href="/booking" className="block w-full text-center py-4 rounded-full bg-stone text-charcoal font-semibold text-sm uppercase tracking-wider hover:bg-stone-light transition-colors">
          See dates and direct prices
        </Link>
        <section className="bg-charcoal-light rounded-2xl p-6 border border-white/5 space-y-3">
          <h2 className="font-display text-xl text-snow">Get open dates first</h2>
          <p className="text-sm text-white/60">A few emails a year with open dates and direct-booking offers. Unsubscribe anytime.</p>
          <SubscribeForm source={src === 'card' ? 'house-card' : 'direct-page'} />
        </section>
      </div>
    </div>
  );
}
