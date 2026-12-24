import { getServiceClient } from "@/lib/supabase";
import { NextRequest } from "next/server";
import { randomUUID } from "crypto";
import { checkStay } from "@/lib/agent/availability";
import { sendTelegramText, TELEGRAM_TIMEOUT_MS } from "@/lib/notify";
import { captureHold, squareClient } from "@/lib/payments/square";
import { approvalLabel, approvalState, depositBlocked, vouchForTraveler } from "@/lib/approval";
import { holdEndText, holdExpired, newHoldEnd, requireApproval } from "@/lib/holds";
import { bookingStatusUrl } from "@/lib/payments/link";
import { methodLabel } from "@/lib/payments/methods";
import { markBalanceReceived, markDamageReturned, returnedKeyboard, saveCardFromPayment, settleDamage } from "@/lib/payments/stay";
import { decision, payment as paymentEvent, recordEvents } from "@/lib/booking-receipt";

// Damage-deposit buttons: how much to keep.
const DAMAGE_ACTIONS: Record<string, number | "all"> = { dmgrel: 0, dmg100: 100, dmg250: 250, dmgall: "all" };

/**
 * Telegram Bot Webhook — handles inline button callbacks for booking approvals.
 *
 * Setup: Set the webhook URL in Telegram:
 *   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://yourdomain.com/api/telegram/webhook&secret_token=<TELEGRAM_WEBHOOK_SECRET>
 *
 * The bot sends booking notifications with "Approve" / "Deny" inline buttons.
 * When tapped, Telegram POSTs a callback_query here.
 */

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;


// Calls to Telegram never throw. By the time we update a message, the booking
// or payment has already changed, and a Telegram outage must not undo that.
async function callTelegram(method: string, body: Record<string, unknown>) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!res.ok) console.error(`Telegram ${method} error:`, res.status, await res.text());
  } catch (err) {
    console.error(`Telegram ${method} failed:`, err);
  }
}

// Plain text (guest names can contain characters Markdown would mangle).
async function editTelegramMessage(
  chatId: number | string,
  messageId: number,
  text: string,
  replyMarkup?: unknown
) {
  await callTelegram("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

function paidKeyboard(bookingId: string) {
  return { inline_keyboard: [[{ text: "💰 Deposit received", callback_data: `paid:${bookingId}` }]] };
}

/** Approved by the owner, but the traveler still has to approve before any deposit. */
function waitingKeyboard(bookingId: string) {
  return { inline_keyboard: [[{ text: "🤝 I spoke with the guest myself", callback_data: `vouch:${bookingId}` }]] };
}

async function answerCallback(callbackQueryId: string, text: string) {
  await callTelegram("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handlePostDecision(callback: any, action: "post" | "skip", postId: string) {
  const supabase = getServiceClient();
  const { data: post } = await supabase
    .from("social_posts")
    .select("id, status, content, hashtags")
    .eq("id", postId)
    .single();

  if (!post) {
    await answerCallback(callback.id, "Post not found");
    return Response.json({ ok: true });
  }
  if (post.status !== "draft") {
    await answerCallback(callback.id, `Already ${post.status}, no change made`);
    return Response.json({ ok: true });
  }

  const status = action === "post" ? "approved" : "rejected";
  await supabase.from("social_posts").update({ status }).eq("id", postId);

  const who = callback.from?.first_name ? ` by ${callback.from.first_name}` : "";
  const header =
    action === "post"
      ? `✅ APPROVED${who}: goes out at the next publishing time (10am or 4pm MT).`
      : `⏭ SKIPPED${who}: this one won't be posted.`;
  // Plain text (no parse_mode) so captions with * or _ can't break the edit.
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: callback.message.chat.id,
      message_id: callback.message.message_id,
      text: `${header}\n\n${post.content}\n\n${post.hashtags ?? ""}`.slice(0, 4000),
    }),
  });
  await answerCallback(callback.id, action === "post" ? "Approved" : "Skipped");
  return Response.json({ ok: true });
}

export async function POST(request: NextRequest) {
  // Verify the webhook secret if configured
  if (WEBHOOK_SECRET) {
    const headerSecret = request.headers.get("x-telegram-bot-api-secret-token");
    if (headerSecret !== WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }
  }

  try {
    const body = await request.json();

    // "/chatid" command: replies with this chat's ID so it can be set as
    // TELEGRAM_CHAT_ID (e.g. after creating a group for both owners).
    const msg = body.message;
    const text: string = msg?.text ?? "";
    if (msg && /^\/chatid(@\w+)?\b/.test(text)) {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: msg.chat.id,
          text: `This chat's ID is ${msg.chat.id}. Set TELEGRAM_CHAT_ID to this value to send booking and post alerts here.`,
        }),
      });
      return Response.json({ ok: true });
    }

    // Otherwise we only handle callback_query (inline button presses)
    const callback = body.callback_query;
    if (!callback) {
      return Response.json({ ok: true });
    }

    // Only accept button taps from the configured owners' chat.
    const allowedChat = process.env.TELEGRAM_CHAT_ID;
    if (allowedChat && String(callback.message?.chat?.id) !== allowedChat) {
      await answerCallback(callback.id, "This chat isn't authorized to manage bookings.");
      return Response.json({ ok: true });
    }

    const data = callback.data as string; // e.g. "approve:<id>", "deny:<id>", "paid:<id>"
    const [action, bookingId] = data.split(":");

    // Instagram drafts: "post:<id>" approves, "skip:<id>" rejects.
    if (action === "post" || action === "skip") {
      return handlePostDecision(callback, action, bookingId);
    }

    if (!bookingId || !["approve", "deny", "paid", "vouch", "vouchyes", "vouchno", "balpaid", "dmgret", ...Object.keys(DAMAGE_ACTIONS)].includes(action)) {
      await answerCallback(callback.id, "Unknown action");
      return Response.json({ ok: true });
    }

    const supabase = getServiceClient();
    const { data: booking, error: fetchErr } = await supabase.from("bookings").select("*").eq("id", bookingId).single();
    if (fetchErr || !booking) {
      await answerCallback(callback.id, "Booking not found");
      return Response.json({ ok: true });
    }

    const chatId = callback.message.chat.id;
    const messageId = callback.message.message_id;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const summarize = (b: any) => {
      const nights = Math.round((Date.parse(b.check_out) - Date.parse(b.check_in)) / 86_400_000);
      return `👤 ${b.guest_name} (${b.guest_email})
📅 ${b.check_in} → ${b.check_out} (${nights} nights)
👥 ${b.num_guests} guests${b.num_pets ? `, ${b.num_pets} pets` : ""}
💵 Total $${b.final_total}
💳 ${methodLabel(b.payment_method)}${approvalLabel(b) && `\n${approvalLabel(b)}`}`;
    };
    const summary = summarize(booking);

    // An agent's request whose 24-hour hold ran out can be brought back, if the dates are still open.
    const lapsed = booking.status === "expired" || holdExpired(booking);

    // ── Balance (and off-card damage deposit) received ──
    if (action === "balpaid") {
      if (booking.balance_status === "paid" || booking.balance_status === "charged") {
        await answerCallback(callback.id, "Balance already recorded as paid");
        return Response.json({ ok: true });
      }
      const note = await markBalanceReceived(booking);
      await editTelegramMessage(chatId, messageId, `✅ PAID IN FULL\n\n${summary}\n${note}`);
      await answerCallback(callback.id, "Recorded. Paid in full.");
      return Response.json({ ok: true });
    }

    // ── Damage deposit: release or keep some ──
    if (action in DAMAGE_ACTIONS) {
      const choice = DAMAGE_ACTIONS[action];
      const claim = choice === "all" ? Number(booking.damage_deposit) : choice;
      try {
        const note = await settleDamage(booking, claim, claim > 0 ? "Damage at the property" : "No damage reported");
        const owed = booking.damage_status === "collected" && claim < Number(booking.damage_deposit);
        await editTelegramMessage(
          chatId,
          messageId,
          `🛡️ DAMAGE DEPOSIT SETTLED${callback.from?.first_name ? ` by ${callback.from.first_name}` : ""}\n\n${summary}\n${note}`,
          owed ? returnedKeyboard(bookingId) : undefined
        );
        await answerCallback(callback.id, claim > 0 ? `Keeping $${claim}` : "Released");
      } catch (err) {
        console.error("Damage settle failed:", err);
        await answerCallback(callback.id, "Couldn't update the card. Check Square.");
        await sendTelegramText(`⚠️ Couldn't settle the damage deposit for ${booking.guest_name}: ${err instanceof Error ? err.message : err}. Check the Square dashboard.`);
      }
      return Response.json({ ok: true });
    }

    if (action === "dmgret") {
      const note = await markDamageReturned(booking);
      await editTelegramMessage(chatId, messageId, `↩️ DEPOSIT RETURNED\n\n${summary}\n${note}`);
      await answerCallback(callback.id, "Marked as returned");
      return Response.json({ ok: true });
    }

    const deposit = Math.round(Number(booking.final_total) * 50) / 100;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const waitingText = (b: any) =>
      `✅ YOU APPROVED, now waiting for the traveler\n\n${summarize(b)}\n\nEmail the guest this link. They approve the stay there with their device unlock, then pay the deposit of $${deposit}:\n${bookingStatusUrl(bookingId)}\n\n` +
      (b.hold_expires_at ? `If they haven't approved by ${holdEndText(b.hold_expires_at)}, the dates open up again.` : "");
    const howToPay =
      `Email the guest this link. It shows how to pay by ${methodLabel(booking.payment_method)}${booking.payment_method === "credit_card" ? "" : " (or by card)"}:\n${bookingStatusUrl(bookingId)}\n\n` +
      `Card payments confirm automatically. For anything else, tap "Deposit received" once it arrives.`;

    // ── The owner confirmed an agent's booking with the guest directly ──
    // This skips the traveler's own approval, so one stray tap must not be enough.
    if (action === "vouch" || action === "vouchno") {
      if (booking.status !== "requested" || lapsed || !depositBlocked(booking)) {
        await answerCallback(callback.id, lapsed ? "The hold ended. Bring the request back first." : "Already handled, no change made");
        return Response.json({ ok: true });
      }
      if (action === "vouchno") {
        await editTelegramMessage(chatId, messageId, waitingText(booking), waitingKeyboard(bookingId));
        await answerCallback(callback.id, "No change made");
        return Response.json({ ok: true });
      }
      await editTelegramMessage(
        chatId,
        messageId,
        `❓ ARE YOU SURE?\n\n${summary}\n\nOnly say yes if you talked with this guest yourself and they want this stay. They can then pay without approving it on their own device, and the receipt will say it was your word.`,
        { inline_keyboard: [[{ text: "Yes, I spoke with them", callback_data: `vouchyes:${bookingId}` }], [{ text: "← Go back", callback_data: `vouchno:${bookingId}` }]] }
      );
      await answerCallback(callback.id, "Please confirm");
      return Response.json({ ok: true });
    }
    if (action === "vouchyes") {
      const vouched = booking.status === "requested" ? await vouchForTraveler(booking, { via: "telegram", from: callback.from }) : null;
      if (!vouched) {
        await answerCallback(callback.id, lapsed ? "The hold ended. Bring the request back first." : "Already handled, no change made");
        return Response.json({ ok: true });
      }
      await editTelegramMessage(chatId, messageId, `✅ APPROVED, awaiting deposit of $${deposit}\n\n${summarize(vouched)}\n\n${howToPay}`, paidKeyboard(bookingId));
      await answerCallback(callback.id, "Noted on the receipt. They can pay now.");
      return Response.json({ ok: true });
    }

    // ── Mark a non-card deposit as received ──
    if (action === "paid") {
      if (booking.status !== "requested" || booking.payment_status !== "pending") {
        await answerCallback(callback.id, `Already ${booking.status} / ${booking.payment_status}`);
        return Response.json({ ok: true });
      }
      if (depositBlocked(booking)) {
        await answerCallback(callback.id, "The traveler hasn't approved yet");
        await editTelegramMessage(
          chatId,
          messageId,
          lapsed
            ? `⌛ NOT CONFIRMED: the traveler didn't approve in time, and the hold on the dates has ended.\n\n${summary}\n\nIf you know this guest, bring the request back first, as long as the dates are still open.`
            : `⚠️ NOT CONFIRMED: the traveler hasn't approved this stay yet.\n\n${summary}\n\nIf you've spoken with the guest yourself, tap the button below. Then you can mark the deposit as received.`,
          lapsed ? { inline_keyboard: [[{ text: "↩️ Bring it back", callback_data: `approve:${bookingId}` }]] } : waitingKeyboard(bookingId)
        );
        return Response.json({ ok: true });
      }
      await supabase.from("bookings").update({ status: "confirmed", payment_status: "deposit_paid", deposit_amount: deposit }).eq("id", bookingId);
      await recordEvents(bookingId, [paymentEvent("deposit_paid", { amount: deposit, method: booking.payment_method, ownerSaysSo: true })]);
      await editTelegramMessage(chatId, messageId, `✅ CONFIRMED (deposit received)\n\n${summary}\n💰 Deposit $${deposit} received. Balance $${(Number(booking.final_total) - deposit).toFixed(2)} due 30 days before check-in.`);
      await answerCallback(callback.id, "Marked as paid. Booking confirmed.");
      return Response.json({ ok: true });
    }

    if (lapsed && action === "deny") {
      await answerCallback(callback.id, "This request already expired. The dates are free.");
      return Response.json({ ok: true });
    }
    if (booking.status !== "pending_approval" && !lapsed) {
      await answerCallback(callback.id, `Already ${booking.status}, no change made`);
      return Response.json({ ok: true });
    }

    if (action === "approve") {
      // Last line of defense against double booking: re-check Airbnb (read
      // fresh) and every other booking right before confirming.
      const check = await checkStay(booking.check_in, booking.check_out, { excludeBookingId: bookingId, reviving: lapsed });
      if (check.conflicts.length || !check.airbnbChecked) {
        const why = check.conflicts.length
          ? `Conflicts with: ${check.conflicts.join("; ")}`
          : "The Airbnb calendar could not be read just now, so the dates could not be verified.";
        await answerCallback(callback.id, check.conflicts.length ? "Not approved: dates conflict" : "Not approved: try again in a minute");
        await sendTelegramText(
          `⛔ NOT APPROVED: ${booking.guest_name}, ${booking.check_in} → ${booking.check_out}\n${why}\n` +
            (check.conflicts.length && lapsed
              ? "The 24-hour hold had ended, so these dates were open to others. Nothing more to do."
              : check.conflicts.length
              ? "Tap Deny on the request to release the dates (and any card hold)."
              : "Tap Approve again in a minute.")
        );
        return Response.json({ ok: true });
      }

      const statusUrl = bookingStatusUrl(bookingId);

      // Card on hold: charge it now.
      if (booking.payment_status === "deposit_held" && booking.square_payment_id) {
        const result = await captureHold(booking.square_payment_id);

        // Square gave no clear answer, or the hold is still waiting. Change
        // nothing, and never ask the guest to pay: they may already have.
        if (result === "unknown" || result === "still_held") {
          await answerCallback(callback.id, "Not finished: tap Approve again in a minute");
          await sendTelegramText(
            `⏳ NOT FINISHED: ${booking.guest_name}, ${booking.check_in} → ${booking.check_out}\n` +
              (result === "unknown"
                ? "Square didn't say whether the deposit was charged. "
                : "Square didn't charge the deposit yet. The card is still on hold. ") +
              "Tap Approve again in a minute. It won't charge the guest twice. Don't ask them to pay again."
          );
          return Response.json({ ok: true });
        }

        const charged = result === "charged";
        const { data: saved, error: saveErr } = await supabase
          .from("bookings")
          .update(charged ? { status: "confirmed", payment_status: "deposit_paid" } : { status: "requested", payment_status: "pending", deposit_amount: 0 })
          .eq("id", bookingId)
          .eq("status", "pending_approval") // a second tap changes nothing
          .select("id");
        if (saveErr) {
          console.error("Could not save the approval:", saveErr);
          await sendTelegramText(
            `⚠️ ${charged ? "The deposit WAS charged" : "The card couldn't be charged"} for ${booking.guest_name}, ${booking.check_in} → ${booking.check_out}, but the booking couldn't be updated.\n` +
              `Tap Approve again in a minute to finish. It won't charge the guest twice.`
          );
          return Response.json({ ok: true });
        }
        if (!saved?.length) {
          await answerCallback(callback.id, "Already handled, no change made");
          return Response.json({ ok: true });
        }

        await recordEvents(bookingId, [
          decision("approved", { via: "telegram", from: callback.from }),
          charged
            ? paymentEvent("deposit_paid", { amount: Number(booking.deposit_amount), method: "credit_card", reference: booking.square_payment_id })
            : paymentEvent("deposit_charge_failed", { amount: Number(booking.deposit_amount), method: "credit_card" }),
        ]);

        if (charged) {
          await saveCardFromPayment(booking, booking.square_payment_id);
          await editTelegramMessage(chatId, messageId, `✅ APPROVED & CONFIRMED\n\n${summary}\n💳 Deposit $${booking.deposit_amount} charged. Balance due 30 days before check-in.\n\nGuest's booking page: ${statusUrl}`);
          await answerCallback(callback.id, "Approved. Deposit charged.");
        } else {
          await editTelegramMessage(
            chatId,
            messageId,
            `✅ APPROVED, but the card hold couldn't be charged (it may have expired after 7 days).\n\n${summary}\n\nThe dates are held. Send the guest their booking page so they can pay the deposit:\n${statusUrl}`,
            paidKeyboard(bookingId)
          );
          await answerCallback(callback.id, "Approved, but the card couldn't be charged");
        }
        return Response.json({ ok: true });
      }

      // Older requests where the deposit was already charged.
      if (booking.payment_status === "deposit_paid") {
        await supabase.from("bookings").update({ status: "confirmed" }).eq("id", bookingId);
        await recordEvents(bookingId, [decision("approved", { via: "telegram", from: callback.from })]);
        await editTelegramMessage(chatId, messageId, `✅ APPROVED & CONFIRMED\n\n${summary}\n💳 Deposit $${booking.deposit_amount} already paid.\n\nGuest's booking page: ${statusUrl}`);
        await answerCallback(callback.id, "Approved");
        return Response.json({ ok: true });
      }

      // Nothing collected yet (Venmo, Zelle, crypto, or an agent request).
      // If the traveler of an agent's request hasn't approved yet, they get 24 hours from now.
      const { data: approved, error: approveErr } = await supabase
        .from("bookings")
        .update({
          status: "requested",
          payment_status: "pending",
          ...(requireApproval() && approvalState(booking) === "waiting" ? { hold_expires_at: newHoldEnd() } : {}),
        })
        .eq("id", bookingId)
        .eq("status", booking.status) // a second tap changes nothing
        .select("*");
      if (approveErr) {
        console.error("Could not save the approval:", approveErr);
        await answerCallback(callback.id, "Couldn't save that. Tap Approve again in a minute.");
        return Response.json({ ok: true });
      }
      if (!approved?.length) {
        await answerCallback(callback.id, "Already handled, no change made");
        return Response.json({ ok: true });
      }
      await recordEvents(bookingId, [decision("approved", { via: "telegram", from: callback.from })]);
      if (depositBlocked(approved[0])) {
        await editTelegramMessage(
          chatId,
          messageId,
          waitingText(approved[0]),
          waitingKeyboard(bookingId)
        );
        await answerCallback(callback.id, "Approved. Waiting for the traveler.");
        return Response.json({ ok: true });
      }
      await editTelegramMessage(
        chatId,
        messageId,
        `✅ APPROVED, awaiting deposit of $${deposit}\n\n${summarize(approved[0])}\n\n${howToPay}`,
        paidKeyboard(bookingId)
      );
      await answerCallback(callback.id, "Approved. Send the guest their link.");
      return Response.json({ ok: true });
    }

    // ── Deny: release a card hold, or refund an older charged deposit ──
    let paymentNote = "";
    let alreadyCharged = false;
    const refundEvents: ReturnType<typeof paymentEvent>[] = [];
    if (booking.square_payment_id && booking.payment_status === "deposit_held") {
      try {
        await squareClient.payments.cancel({ paymentId: booking.square_payment_id });
        paymentNote = `\n💳 Card hold of $${booking.deposit_amount} released. The guest was never charged.`;
        refundEvents.push(paymentEvent("deposit_hold_released", { amount: Number(booking.deposit_amount), method: "credit_card", reference: booking.square_payment_id }));
      } catch (err) {
        console.error("Square cancel failed:", err);
        // A hold that was already charged can't be released, and won't lapse.
        alreadyCharged = await squareClient.payments
          .get({ paymentId: booking.square_payment_id })
          .then(({ payment }) => payment?.status === "COMPLETED", () => false);
        paymentNote = alreadyCharged
          ? `\n⚠️ The $${booking.deposit_amount} deposit WAS charged. Refund it to the guest in the Square dashboard.`
          : "\n⚠️ Couldn't release the card hold automatically. Check it in the Square dashboard and cancel it there. If it was charged, refund it. An unused hold lapses on its own after 7 days.";
        if (alreadyCharged) refundEvents.push(paymentEvent("refund_failed", { amount: Number(booking.deposit_amount), method: "credit_card", reference: booking.square_payment_id }));
      }
    } else if (booking.square_payment_id && booking.deposit_amount > 0) {
      try {
        const { refund } = await squareClient.refunds.refundPayment({
          idempotencyKey: randomUUID(),
          paymentId: booking.square_payment_id,
          amountMoney: { amount: BigInt(Math.round(booking.deposit_amount * 100)), currency: "USD" },
          reason: "Booking denied by host",
        });
        const refundOk = Boolean(refund && ["COMPLETED", "PENDING", "APPROVED"].includes(refund.status ?? ""));
        refundEvents.push(paymentEvent(refundOk ? "refund_sent" : "refund_failed", { amount: Number(booking.deposit_amount), method: "credit_card", reference: booking.square_payment_id }));
        paymentNote = refund && refundOk
          ? `\n💸 Deposit of $${booking.deposit_amount} refunded (${refund.status})`
          : `\n⚠️ Refund status: ${refund?.status || "unknown"}. Check the Square dashboard.`;
      } catch (refundErr) {
        console.error("Square refund failed:", refundErr);
        paymentNote = "\n⚠️ Auto-refund failed. Refund manually in the Square dashboard.";
        refundEvents.push(paymentEvent("refund_failed", { amount: Number(booking.deposit_amount), method: "credit_card", reference: booking.square_payment_id }));
      }
    }

    await supabase
      .from("bookings")
      .update({ status: "denied", payment_status: alreadyCharged ? "deposit_paid" : booking.payment_status === "deposit_held" ? "released" : booking.payment_status })
      .eq("id", bookingId);
    await recordEvents(bookingId, [decision("denied", { via: "telegram", from: callback.from }), ...refundEvents]);
    await editTelegramMessage(chatId, messageId, `❌ DENIED\n\n${summary}${paymentNote}`);
    await answerCallback(callback.id, "Booking denied");
    return Response.json({ ok: true });
  } catch (err) {
    console.error("Telegram webhook error:", err);
    return Response.json({ ok: true }); // Always return 200 to Telegram
  }
}
