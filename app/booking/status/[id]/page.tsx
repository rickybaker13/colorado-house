// Private booking page for a guest (or their AI agent): status, amounts,
// and, once the owners approve, how to pay the deposit.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getServiceClient } from '@/lib/supabase';
import { verifyBookingToken } from '@/lib/payments/link';
import { cardEnabled, isEnabled, methodDetails, methodLabel, normalizeMethod } from '@/lib/payments/methods';
import { addDays, todayAtProperty } from '@/lib/agent/dates';
import { approvalState, approvalTerms, canApprove, depositBlocked } from '@/lib/approval';
import { holdEnd, holdEndText, holdExpired } from '@/lib/holds';
import ApproveOnPhone from './ApproveOnPhone';
import PayByCard from './PayByCard';
import PayByLightning from './PayByLightning';
import { btcUsd, lightningEnabled } from '@/lib/payments/lightning';
import { autoReleaseDate, balanceFormOpen, cardDamageMethod, damageFormOpen, releaseDate } from '@/lib/payments/stay';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Your stay at Casa de Oso | Purgatory Townhouse', robots: { index: false, follow: false } };

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const longDate = (s: string) =>
  new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

const STATUS: Record<string, { title: string; body: string; tone: string }> = {
  pending_approval: { title: 'Request received', body: 'The owners are reviewing your request, usually within a day. Your dates are held while they decide.', tone: 'text-stone-light' },
  requested: { title: 'Approved: deposit due', body: 'Your request is approved. Pay the 50% deposit below to confirm the booking.', tone: 'text-amber-300' },
  confirmed: { title: 'Confirmed', body: 'Your booking is confirmed. See you in the mountains!', tone: 'text-green-400' },
  denied: { title: 'Not available', body: "Sorry, the owners couldn't accept this request. Nothing was charged; any card hold has been released.", tone: 'text-red-300' },
  cancelled: { title: 'Cancelled', body: 'This booking was cancelled.', tone: 'text-red-300' },
  expired: { title: 'This request has ended', body: "It wasn't approved within 24 hours, so the dates opened up again. Nothing was charged. If you still want this stay, ask your agent to send a new request, or book at skipurgatoryhouse.com.", tone: 'text-stone-light' },
};

export default async function BookingStatusPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ t?: string }>;
}) {
  const { id } = await params;
  const { t } = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !verifyBookingToken(id, t)) notFound();

  const { data: b } = await getServiceClient().from('bookings').select('*').eq('id', id).single();
  if (!b) notFound();

  const total = Number(b.final_total);
  const deposit = Math.round(total * 50) / 100;
  const balance = Math.round((total - deposit) * 100) / 100;
  const balanceDue = addDays(b.check_in, -30);
  const method = normalizeMethod(b.payment_method);
  // An agent's request: the traveler has to approve before any deposit, and has a time limit.
  const needsTraveler = depositBlocked(b);
  const heldUntil = holdEnd(b);
  const status = holdExpired(b) ? 'expired' : b.status;
  const st = needsTraveler && status === 'pending_approval' && heldUntil
    ? { title: 'Your approval is needed', body: `These dates are held until ${holdEndText(heldUntil)}. Approve the stay below before then. The owners are reviewing the request too.`, tone: 'text-amber-300' }
    : needsTraveler && status === 'requested'
      ? { title: 'The owners said yes', body: `Now it's your turn. Approve the stay below${heldUntil ? ` by ${holdEndText(heldUntil)}` : ''}, and then you can pay the deposit.`, tone: 'text-amber-300' }
      : STATUS[status] ?? { title: b.status, body: '', tone: 'text-snow' };
  const awaitingDeposit = b.status === 'requested' && b.payment_status === 'pending' && !needsTraveler;
  const details = awaitingDeposit && method && method !== 'credit_card' && isEnabled(method) ? methodDetails(method) : [];
  const price = method === 'bitcoin' && awaitingDeposit ? await btcUsd() : null;
  const showLightning = awaitingDeposit && method === 'bitcoin' && lightningEnabled();
  const reference = `Purgatory ${id.slice(0, 8)}`;

  // An AI agent sent this request: ask the traveler to approve it themselves.
  const approval = approvalState(b);
  const askApproval = canApprove(b) && 'traveler_approved_at' in b; // the column arrives with the migration
  const { terms, termsHash } = approvalTerms(b);

  // Balance and damage deposit (after the booking deposit).
  const today = todayAtProperty();
  const balancePaid = ['charged', 'paid'].includes(b.balance_status);
  const damage = Number(b.damage_deposit) || 0;
  const offCard = method !== 'credit_card';
  const balanceDueNow = b.status === 'confirmed' && b.payment_status === 'deposit_paid' && !balancePaid && today >= balanceDue;
  const showBalanceCard = cardEnabled() && balanceFormOpen(b, today);
  const showDamageCard = cardEnabled() && damageFormOpen(b, today) && !(offCard && b.damage_status === 'due');
  const offCardDue = balanceDueNow && offCard ? Math.round((balance + (b.damage_status === 'due' ? damage : 0)) * 100) / 100 : 0;
  const offCardDetails = offCardDue > 0 && method && isEnabled(method) ? methodDetails(method) : [];
  const offCardPrice = offCardDue > 0 && method === 'bitcoin' ? await btcUsd() : null;
  const damageText = (() => {
    switch (b.damage_status) {
      case 'held': return `On hold on your card (not charged). Released ${longDate(autoReleaseDate(b))} if there's no damage.`;
      case 'charged': return `Charged; refunded ${longDate(autoReleaseDate(b))} if there's no damage.`;
      case 'collected': return `Received; sent back about ${longDate(releaseDate(b))} if there's no damage.`;
      case 'released': case 'return_due': return 'Returned.';
      case 'claimed': return Number(b.damage_claimed) >= damage ? 'Kept for damage.' : `$${Number(b.damage_claimed)} kept for damage; the rest returned.`;
      case 'failed': return 'Your card was declined for the hold. Please add it below.';
      default:
        return method === 'credit_card'
          ? cardDamageMethod(b) === 'hold'
            ? `Hold placed on your card the morning of ${longDate(b.check_in)}; released 3 days after checkout.`
            : `Charged to your card on ${longDate(b.check_in)} and refunded 3 days after checkout (longer stays can't use a hold).`
          : 'Send it with your balance; returned about 3 days after checkout.';
    }
  })();

  return (
    <div className="min-h-screen bg-charcoal pt-28 pb-20">
      <div className="max-w-2xl mx-auto px-4 space-y-6 font-sans">
        <div>
          <p className="text-xs uppercase tracking-wider text-white/40">Casa de Oso · Purgatory Townhouse</p>
          <h1 className={`font-display text-display-md mt-2 ${st.tone}`}>{st.title}</h1>
          <p className="text-white/60 mt-3">{st.body}</p>
        </div>

        {askApproval && (
          <section className="bg-charcoal-light rounded-2xl p-6 border border-amber-400/40 space-y-4 text-sm">
            <h2 className="font-display text-xl text-snow">Is this the stay you want?</h2>
            <p className="text-white/70">
              An AI agent sent this request for you. Check it, then approve it yourself so the owners know it&apos;s really what you asked for.
            </p>
            <div className="space-y-2">
              <Row k="Dates" v={`${longDate(terms.deal.check_in)} to ${longDate(terms.deal.check_out)}`} />
              <Row k="Guests" v={`${terms.deal.guests}${terms.deal.pets ? `, ${terms.deal.pets} pet${terms.deal.pets > 1 ? 's' : ''}` : ''}`} />
              <Row k="Total" v={usd(terms.deal.total)} strong />
              <Row k="Deposit, after the owners approve" v={usd(terms.deal.deposit)} />
              <Row k={`Balance, due by ${longDate(terms.deal.balance_due_date)}`} v={usd(terms.deal.balance)} />
              {terms.deal.refundable_damage_deposit > 0 && <Row k="Refundable damage deposit" v={usd(terms.deal.refundable_damage_deposit)} />}
            </div>
            <div className="space-y-1">
              <h3 className="text-snow font-semibold">Cancellation</h3>
              <p className="text-white/60">{terms.cancellation_policy}</p>
            </div>
            <details className="text-white/60">
              <summary className="cursor-pointer text-snow font-semibold">House rules, pets and damage deposit</summary>
              <div className="space-y-3 pt-3">
                <p>Check-in: {terms.check_in}. Check-out: {terms.check_out}.</p>
                <ul className="list-disc pl-5 space-y-1">
                  {terms.house_rules.map((r) => <li key={r}>{r}</li>)}
                </ul>
                <p>Pets: {terms.pets}</p>
                <p>{terms.damage_deposit}</p>
              </div>
            </details>
            <div className="border-t border-white/10 pt-4">
              <ApproveOnPhone bookingId={id} token={t!} termsHash={termsHash} />
            </div>
            <p className="text-xs text-white/40">Not what you asked for? Don&apos;t approve it. Ask your agent to fix it, or contact the owners through skipurgatoryhouse.com.</p>
          </section>
        )}

        {approval === 'approved' && (
          <p className="text-sm text-green-400">✓ You approved this stay with your device unlock.</p>
        )}

        <section className="bg-charcoal-light rounded-2xl p-6 border border-white/5 space-y-3 text-sm">
          <Row k="Guest" v={b.guest_name} />
          <Row k="Check-in" v={`${longDate(b.check_in)}, after 4:00 PM`} />
          <Row k="Check-out" v={`${longDate(b.check_out)}, before 10:00 AM`} />
          <Row k="Guests" v={`${b.num_guests}${b.num_pets ? `, ${b.num_pets} pet${b.num_pets > 1 ? 's' : ''}` : ''}`} />
          <Row k="Payment method" v={methodLabel(b.payment_method)} />
          <div className="border-t border-white/10 pt-3 space-y-2">
            <Row k="Total" v={usd(total)} strong />
            {Number(b.btc_discount) > 0 && <Row k="Includes Bitcoin discount" v={`-${usd(Number(b.btc_discount))}`} />}
            <Row
              k={b.payment_status === 'deposit_paid' ? 'Deposit (paid)' : b.payment_status === 'deposit_held' ? 'Deposit (card hold, charged on approval)' : 'Deposit (50%)'}
              v={usd(Number(b.deposit_amount) || deposit)}
            />
            <Row k={balancePaid ? 'Balance (paid)' : `Balance, due by ${longDate(balanceDue)}`} v={usd(balance)} />
            {b.status === 'cancelled' && Number(b.refunded_amount) > 0 && (
              <Row k="Refunded to your card" v={usd(Number(b.refunded_amount))} />
            )}
            {damage > 0 && b.damage_status !== 'none' && (
              <div className="pt-2 border-t border-white/10 space-y-1">
                <Row k="Refundable damage deposit" v={usd(damage)} />
                <p className="text-xs text-white/40">{damageText}</p>
              </div>
            )}
          </div>
        </section>

        {showLightning && (
          <section className="bg-charcoal-light rounded-2xl p-6 border border-amber-400/20 space-y-3 text-sm">
            <h2 className="font-display text-xl text-snow">Pay the deposit with Lightning ⚡</h2>
            <p className="text-white/60">Fastest option: pay {usd(deposit)} in bitcoin from any Lightning wallet. Your booking confirms the moment it arrives.</p>
            <PayByLightning bookingId={id} token={t!} />
          </section>
        )}

        {awaitingDeposit && details.length > 0 && (
          <section className="bg-charcoal-light rounded-2xl p-6 border border-amber-400/20 space-y-4 text-sm">
            <h2 className="font-display text-xl text-snow">{showLightning ? 'Or send bitcoin on-chain' : `Pay the deposit by ${methodLabel(b.payment_method)}`}</h2>
            <p className="text-white/70">
              Send <strong className="text-snow">{usd(deposit)}</strong>
              {method === 'bitcoin' && price ? (
                <> (about <strong className="text-snow">{(deposit / price).toFixed(6)} BTC</strong> at today&apos;s rate of {usd(Math.round(price))}/BTC)</>
              ) : null}
              {method === 'stablecoin' ? ' in USDC or USDT' : ''} to:
            </p>
            <div className="space-y-2">
              {details.map((d) => (
                <div key={d.label + d.value} className="px-4 py-3 bg-white/5 rounded-lg">
                  <p className="text-xs text-white/50">{d.label}</p>
                  <code className="text-stone-light break-all">{d.value}</code>
                </div>
              ))}
            </div>
            <p className="text-white/50">
              Include <strong className="text-snow">{reference}</strong> in the note or memo if the app allows it.
              {method === 'stablecoin' && ' Double-check the network before sending; tokens sent on the wrong network can be lost.'}
              {' '}The owners confirm the booking when the payment arrives.
            </p>
          </section>
        )}

        {awaitingDeposit && cardEnabled() && (
          <section className="bg-charcoal-light rounded-2xl p-6 border border-white/5 space-y-3 text-sm">
            <h2 className="font-display text-xl text-snow">{method === 'credit_card' ? 'Pay the deposit by card' : 'Or pay by card'}</h2>
            <p className="text-white/60">Charges {usd(deposit)} now and confirms your booking right away.</p>
            <PayByCard bookingId={id} token={t!} amount={deposit} />
          </section>
        )}

        {offCardDue > 0 && offCardDetails.length > 0 && (
          <section className="bg-charcoal-light rounded-2xl p-6 border border-amber-400/20 space-y-4 text-sm">
            <h2 className="font-display text-xl text-snow">Balance due{b.damage_status === 'due' && damage ? ' + damage deposit' : ''}</h2>
            <p className="text-white/70">
              Send <strong className="text-snow">{usd(offCardDue)}</strong>
              {b.damage_status === 'due' && damage ? <> ({usd(balance)} balance + {usd(damage)} refundable damage deposit)</> : null}
              {method === 'bitcoin' && offCardPrice ? <> (about <strong className="text-snow">{(offCardDue / offCardPrice).toFixed(6)} BTC</strong> at today&apos;s rate)</> : null}
              {method === 'stablecoin' ? ' in USDC or USDT' : ''} by {methodLabel(b.payment_method)} to:
            </p>
            <div className="space-y-2">
              {offCardDetails.map((d) => (
                <div key={d.label + d.value} className="px-4 py-3 bg-white/5 rounded-lg">
                  <p className="text-xs text-white/50">{d.label}</p>
                  <code className="text-stone-light break-all">{d.value}</code>
                </div>
              ))}
            </div>
            <p className="text-white/50">Include <strong className="text-snow">{reference}</strong> in the note if the app allows it.</p>
          </section>
        )}

        {showBalanceCard && (
          <section className="bg-charcoal-light rounded-2xl p-6 border border-white/5 space-y-3 text-sm">
            <h2 className="font-display text-xl text-snow">{offCard ? 'Or pay the balance by card' : 'Pay the balance by card'}</h2>
            <p className="text-white/60">
              Charges {usd(balance)} now.
              {offCard && b.damage_status === 'due' && damage ? ` Your ${usd(damage)} damage deposit then becomes a card hold on arrival day instead.` : ''}
            </p>
            <PayByCard bookingId={id} token={t!} amount={balance} purpose="balance" />
          </section>
        )}

        {showDamageCard && (
          <section className="bg-charcoal-light rounded-2xl p-6 border border-white/5 space-y-3 text-sm">
            <h2 className="font-display text-xl text-snow">Add your refundable damage deposit</h2>
            <p className="text-white/60">
              {cardDamageMethod(b) === 'hold'
                ? `Places a ${usd(damage)} hold on your card (not a charge). It's released 3 days after checkout if there's no damage.`
                : `Charges ${usd(damage)}, refunded 3 days after checkout if there's no damage.`}
            </p>
            <PayByCard bookingId={id} token={t!} amount={damage} purpose="damage" />
          </section>
        )}

        <section className="text-xs text-white/40 space-y-2">
          <p>
            Cancellation: full refund within 24 hours of booking, or 30 or more days before check-in; 50% refund 7 to 30 days before check-in; no refund within 7 days.
          </p>
          <p>Questions? Reply to the owners&apos; email or contact us through skipurgatoryhouse.com. Booking reference: {reference}.</p>
        </section>
      </div>
    </div>
  );
}

function Row({ k, v, strong }: { k: string; v: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-4">
      <span className="text-white/50">{k}</span>
      <span className={strong ? 'text-stone font-semibold text-base' : 'text-snow text-right'}>{v}</span>
    </div>
  );
}
