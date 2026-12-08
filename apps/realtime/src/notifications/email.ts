import { createHmac } from "node:crypto";

import type { PrismaClient } from "@darkview/db";
import { queueEmail } from "@darkview/db/notifications";
import { deriveVoucherCode, voucherCodeLast4 } from "@darkview/db/vouchers";

import { renderEmail } from "@/notifications/templates";

/**
 * DV-064: delivering the email outbox, and queueing slot reminders.
 *
 * Here because this is the only long-lived process. Both jobs run on timers and
 * both are safe to run twice: a reminder is deduplicated by its key, and a
 * delivery is claimed with a conditional update before it is attempted.
 *
 * The outbox row carries ids, never message text. What is sent is read from the
 * database at the moment of sending, so a customer who changed their address or
 * locale gets the email at the new one, and a booking cancelled after its
 * reminder was queued is not reminded about.
 */

/** Maintainer decision, 2026-09-15: one reminder, two hours before the slot. */
export const REMINDER_LEAD_MINUTES = 120;

/** After this many failed deliveries an email is given up on, never retried forever. */
export const MAX_ATTEMPTS = 8;

/** How long a claimed delivery is held before another pass may try it again. */
const CLAIM_LEASE_MS = 5 * 60_000;
const DELIVERY_TIMEOUT_MS = 5_000;
const BATCH_SIZE = 25;

export type EmailWebhook = { url: string; secret: string };

/**
 * ADR-062. Sending straight to Resend, with the wording in `templates.ts`. `appUrl` is
 * the website every link in an email points to.
 */
export type ResendSender = { apiKey: string; from: string; appUrl: string };

export const RESEND_ENDPOINT = "https://api.resend.com/emails";

export type DispatchSummary = { sent: number; retrying: number; failed: number; skipped: number };

/** Minutes before the nth retry: 1, 2, 4, ... capped at an hour. */
export function retryDelayMs(attempt: number): number {
  return Math.min(2 ** Math.max(attempt - 1, 0), 60) * 60_000;
}

export async function queueSlotReminders(database: PrismaClient, now: Date): Promise<number> {
  const bookings = await database.booking.findMany({
    where: {
      status: "CONFIRMED",
      slotStartAt: { gt: now, lte: new Date(now.getTime() + REMINDER_LEAD_MINUTES * 60_000) },
    },
    select: { id: true, userId: true },
  });

  let queued = 0;
  for (const booking of bookings) {
    const created = await queueEmail(database, {
      userId: booking.userId,
      kind: "SLOT_REMINDER",
      dedupeKey: `slot-reminder:${booking.id}`,
      payload: { bookingId: booking.id },
    });
    if (created) queued += 1;
  }
  return queued;
}

/**
 * What the email says, read now. Null when it no longer applies.
 *
 * Both names are sent and the template picks by locale, so the template -- not
 * this code -- owns the wording in Georgian and English: `templates.ts` when
 * sending through Resend (ADR-062), the mail service's own behind the webhook.
 */
type Recipient = { email: string; name: string | null };

/** Thrown when an email cannot be written yet; the delivery is retried, never skipped. */
class NotWritableYet extends Error {}

/**
 * What the email says and, when it is not the account holder, who it goes to.
 * Null when it no longer applies.
 */
async function describe(
  database: PrismaClient,
  kind: string,
  payload: Record<string, unknown>,
  voucherCodeSecret: string | undefined,
  now: Date,
): Promise<{ data: Record<string, unknown>; recipient: Recipient | null } | null> {
  if (kind === "GIFT_VOUCHER_ISSUED" || kind === "GIFT_VOUCHER_RESTORED") {
    return describeGiftVoucher(database, kind, String(payload.voucherId), voucherCodeSecret);
  }
  if (kind === "WAITLIST_OFFER") {
    const data = await describeWaitlistOffer(database, String(payload.waitlistEntryId), now);
    return data ? { data, recipient: null } : null;
  }
  if (kind === "CARD_PRIZE_WON") {
    const data = await describeCardPrize(database, String(payload.cardPrizeId), now);
    return data ? { data, recipient: null } : null;
  }
  if (kind === "STAR_REGISTERED") {
    const data = await describeStarName(database, String(payload.starNameId));
    return data ? { data, recipient: null } : null;
  }
  const data = await describeData(database, kind, payload);
  return data ? { data, recipient: null } : null;
}

/**
 * Clients ADR-068. Only an offer still open is worth an email: one already claimed,
 * lapsed or ended is not sent.
 */
async function describeWaitlistOffer(
  database: PrismaClient,
  entryId: string,
  now: Date,
): Promise<Record<string, unknown> | null> {
  const entry = await database.waitlistEntry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      slotStartAt: true,
      durationMinutes: true,
      offerExpiresAt: true,
      observatory: { select: { nameEn: true, nameKa: true, timezone: true } },
    },
  });
  if (!entry || entry.status !== "OFFERED" || !entry.offerExpiresAt) return null;
  if (entry.offerExpiresAt <= now) return null;
  return {
    waitlistEntryId: entry.id,
    slotStartAt: entry.slotStartAt.toISOString(),
    durationMinutes: entry.durationMinutes,
    offerExpiresAt: entry.offerExpiresAt.toISOString(),
    observatory: entry.observatory,
  };
}

/**
 * DV-112. The issued email is the only place a code is ever written: it is derived
 * here, at delivery, and never stored. It goes to the named recipient when the buyer
 * gave one. Neither email is sent for a voucher that is no longer usable.
 */
async function describeGiftVoucher(
  database: PrismaClient,
  kind: "GIFT_VOUCHER_ISSUED" | "GIFT_VOUCHER_RESTORED",
  voucherId: string,
  voucherCodeSecret: string | undefined,
): Promise<{ data: Record<string, unknown>; recipient: Recipient | null } | null> {
  const voucher = await database.giftVoucher.findUnique({
    where: { id: voucherId },
    select: {
      id: true,
      status: true,
      durationMinutes: true,
      expiresAt: true,
      recipientEmail: true,
      recipientName: true,
      message: true,
      codeLast4: true,
      buyer: { select: { name: true } },
    },
  });
  if (!voucher || voucher.status !== "ACTIVE") return null;

  const common = {
    voucherId: voucher.id,
    durationMinutes: voucher.durationMinutes,
    expiresAt: voucher.expiresAt?.toISOString() ?? null,
  };
  if (kind === "GIFT_VOUCHER_RESTORED") {
    return { data: { ...common, codeLast4: voucher.codeLast4 }, recipient: null };
  }

  if (!voucherCodeSecret) throw new NotWritableYet("VOUCHER_CODE_SECRET is not set");
  const code = deriveVoucherCode(voucherCodeSecret, voucher.id);
  // The secret this process holds must be the one the code was ordered under, or
  // the email would carry a code that redeems nothing.
  if (voucherCodeLast4(code) !== voucher.codeLast4) {
    throw new NotWritableYet("VOUCHER_CODE_SECRET does not match the one the voucher was ordered under");
  }

  return {
    data: {
      ...common,
      code,
      message: voucher.message,
      recipientName: voucher.recipientName,
      buyerName: voucher.buyer.name,
    },
    recipient: voucher.recipientEmail
      ? { email: voucher.recipientEmail, name: voucher.recipientName }
      : null,
  };
}

/**
 * ADR-114. A star name the shared registry has registered. To its buyer, who reads
 * and prints the certificate on the star's page. Not sent for one that is not
 * REGISTERED.
 */
async function describeStarName(
  database: PrismaClient,
  starNameId: string,
): Promise<Record<string, unknown> | null> {
  const star = await database.starName.findUnique({
    where: { id: starNameId },
    select: {
      id: true,
      status: true,
      starCode: true,
      starName: true,
      constellation: true,
      coords: true,
      dedicatedTo: true,
    },
  });
  if (!star || star.status !== "REGISTERED") return null;
  return {
    starNameId: star.id,
    starCode: star.starCode,
    starName: star.starName,
    constellation: star.constellation,
    coords: star.coords,
    dedicatedTo: star.dedicatedTo,
  };
}

/**
 * ADR-062. The prize a weekly card held. Its code is not written here: the winner reads
 * it on the cards page, signed in. Not sent for a prize already spent or expired.
 */
async function describeCardPrize(
  database: PrismaClient,
  cardPrizeId: string,
  now: Date,
): Promise<Record<string, unknown> | null> {
  const prize = await database.cardPrize.findUnique({
    where: { id: cardPrizeId },
    select: {
      id: true,
      kind: true,
      status: true,
      durationMinutes: true,
      percentOff: true,
      expiresAt: true,
      observatory: { select: { nameEn: true, nameKa: true, timezone: true } },
    },
  });
  if (!prize || prize.status !== "ACTIVE" || prize.expiresAt <= now) return null;
  return {
    cardPrizeId: prize.id,
    kind: prize.kind,
    durationMinutes: prize.durationMinutes,
    percentOff: prize.percentOff,
    expiresAt: prize.expiresAt.toISOString(),
    observatory: prize.observatory,
  };
}

async function describeData(
  database: PrismaClient,
  kind: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  if (kind === "CAPTURE_READY") {
    const capture = await database.capture.findUnique({
      where: { id: String(payload.captureId) },
      select: {
        id: true,
        capturedAt: true,
        mode: true,
        target: { select: { nameEn: true, nameKa: true } },
      },
    });
    if (!capture) return null;
    return {
      captureId: capture.id,
      capturedAt: capture.capturedAt.toISOString(),
      // A simulator capture says so in the email as well as in the Collection.
      simulated: capture.mode === "SIMULATED",
      target: capture.target,
    };
  }

  if (kind === "SESSION_SUMMARY") {
    // ADR-079 §6. Read now, so the email lists every capture the session kept --
    // including one recorded after the summary was queued. Links, not images: a
    // signed thumbnail URL would have expired by the time the email is opened.
    const mission = await database.mission.findUnique({
      where: { id: String(payload.missionId) },
      select: {
        id: true,
        mode: true,
        observatory: { select: { nameEn: true, nameKa: true, timezone: true } },
        captures: {
          orderBy: { capturedAt: "asc" },
          select: {
            id: true,
            capturedAt: true,
            target: { select: { nameEn: true, nameKa: true } },
          },
        },
      },
    });
    if (!mission) return null;
    return {
      missionId: mission.id,
      simulated: mission.mode === "SIMULATED",
      observatory: mission.observatory,
      captures: mission.captures.map((capture) => ({
        captureId: capture.id,
        capturedAt: capture.capturedAt.toISOString(),
        target: capture.target,
      })),
    };
  }

  if (kind === "OBSERVER_PACK_REFUNDED") {
    // ADR-036. Only a refund that was issued: refundedMinor is null for one that is
    // merely owed, and an owed refund is never told to anyone as paid.
    const pack = await database.observerPack.findUnique({
      where: { id: String(payload.observerPackId) },
      select: {
        id: true,
        missionId: true,
        priceMinor: true,
        currency: true,
        refundedMinor: true,
        mission: {
          select: {
            target: { select: { nameEn: true, nameKa: true } },
            observatory: { select: { nameEn: true, nameKa: true, timezone: true } },
          },
        },
      },
    });
    if (!pack || pack.refundedMinor === null) return null;
    return {
      observerPackId: pack.id,
      missionId: pack.missionId,
      target: pack.mission.target,
      observatory: pack.mission.observatory,
      refund: {
        refundedMinor: pack.refundedMinor,
        priceMinor: pack.priceMinor,
        currency: pack.currency,
      },
    };
  }

  const booking = await database.booking.findUnique({
    where: { id: String(payload.bookingId) },
    select: {
      id: true,
      status: true,
      slotStartAt: true,
      durationMinutes: true,
      priceMinor: true,
      currency: true,
      target: { select: { nameEn: true, nameKa: true } },
      observatory: { select: { nameEn: true, nameKa: true, timezone: true } },
      entitlement: {
        select: { outcome: true, cause: true, minutesLost: true, expiresAt: true },
      },
    },
  });
  if (!booking) return null;

  // What the booking has to be for this email still to be true. A refund email for
  // a booking that is somehow not refunded, or an offer that was already taken,
  // is not sent.
  const stillTrue =
    kind === "BOOKING_REFUNDED" || kind === "SUBSCRIPTION_MINUTES_RETURNED"
      ? booking.status === "REFUNDED"
      : kind === "ENTITLEMENT_AVAILABLE"
        ? booking.entitlement?.outcome === "OPEN"
        : booking.status === "CONFIRMED";
  if (!stillTrue) return null;

  // #123. Read from the booking that spent them, which for a refunded reschedule
  // is the one it was made from. Minutes only: no money moved.
  let minutesReturned: number | null = null;
  if (kind === "SUBSCRIPTION_MINUTES_RETURNED") {
    const paid = await database.booking.findUnique({
      where: { id: String(payload.paidBookingId) },
      select: { subscriptionMinutesSpent: true },
    });
    if (!paid || paid.subscriptionMinutesSpent <= 0) return null;
    minutesReturned = paid.subscriptionMinutesSpent;
  }

  return {
    bookingId: booking.id,
    slotStartAt: booking.slotStartAt.toISOString(),
    durationMinutes: booking.durationMinutes,
    target: booking.target,
    observatory: booking.observatory,
    ...(kind === "ENTITLEMENT_AVAILABLE" && booking.entitlement
      ? {
          entitlement: {
            cause: booking.entitlement.cause,
            minutesLost: booking.entitlement.minutesLost,
            expiresAt: booking.entitlement.expiresAt?.toISOString() ?? null,
          },
        }
      : {}),
    ...(kind === "BOOKING_REFUNDED"
      ? { refund: { priceMinor: booking.priceMinor, currency: booking.currency } }
      : {}),
    ...(minutesReturned !== null ? { minutesReturned } : {}),
  };
}

export async function dispatchPendingEmails(input: {
  database: PrismaClient;
  /** Where the email goes: Resend when it is configured, else the mail service's webhook. */
  webhook?: EmailWebhook;
  resend?: ResendSender;
  now: Date;
  fetchImpl?: typeof fetch;
  /** DV-112. Required to write a gift voucher email; without it one is retried. */
  voucherCodeSecret?: string;
}): Promise<DispatchSummary> {
  const { database, webhook, resend, now } = input;
  if (!webhook && !resend) throw new Error("dispatchPendingEmails needs a webhook or Resend");
  const fetchImpl = input.fetchImpl ?? fetch;
  const summary: DispatchSummary = { sent: 0, retrying: 0, failed: 0, skipped: 0 };

  const due = await database.emailNotification.findMany({
    where: { status: "PENDING", nextAttemptAt: { lte: now } },
    orderBy: { createdAt: "asc" },
    take: BATCH_SIZE,
    select: {
      id: true,
      kind: true,
      payload: true,
      attempts: true,
      user: { select: { email: true, name: true, locale: true, emailVerifiedAt: true } },
    },
  });

  for (const row of due) {
    // Claimed before it is attempted. A second pass running at the same moment
    // finds the row already moved on and leaves it, so nobody gets two emails.
    const { count } = await database.emailNotification.updateMany({
      where: { id: row.id, status: "PENDING", attempts: row.attempts },
      data: {
        attempts: { increment: 1 },
        nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS),
      },
    });
    if (count === 0) continue;
    const attempt = row.attempts + 1;

    let described: Awaited<ReturnType<typeof describe>>;
    try {
      described = row.user.emailVerifiedAt
        ? await describe(
            database,
            row.kind,
            row.payload as Record<string, unknown>,
            input.voucherCodeSecret,
            now,
          )
        : null;
    } catch (error) {
      if (!(error instanceof NotWritableYet)) throw error;
      const exhausted = attempt >= MAX_ATTEMPTS;
      await database.emailNotification.update({
        where: { id: row.id },
        data: exhausted
          ? { status: "FAILED", lastError: error.message }
          : { nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempt)), lastError: error.message },
      });
      if (exhausted) summary.failed += 1;
      else summary.retrying += 1;
      continue;
    }
    if (!described) {
      await database.emailNotification.update({
        where: { id: row.id },
        data: { status: "SKIPPED" },
      });
      summary.skipped += 1;
      continue;
    }

    const recipient = described.recipient ?? { email: row.user.email, name: row.user.name };

    try {
      const [url, init] = resend
        ? toResend(
            resend,
            row.id,
            recipient,
            renderEmail({
              kind: row.kind,
              locale: row.user.locale,
              data: described.data,
              appUrl: resend.appUrl,
            }),
          )
        : toWebhook(
            webhook!,
            row.id,
            JSON.stringify({
              notificationId: row.id,
              kind: row.kind,
              locale: row.user.locale,
              recipient,
              data: described.data,
            }),
          );
      const response = await fetchImpl(url, init);
      if (!response.ok) throw new Error(`mail service answered ${response.status}`);

      await database.emailNotification.update({
        where: { id: row.id },
        data: { status: "SENT", sentAt: now, lastError: null },
      });
      summary.sent += 1;
    } catch (error) {
      const lastError = error instanceof Error ? error.message : String(error);
      const exhausted = attempt >= MAX_ATTEMPTS;
      await database.emailNotification.update({
        where: { id: row.id },
        data: exhausted
          ? { status: "FAILED", lastError }
          : { nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempt)), lastError },
      });
      if (exhausted) summary.failed += 1;
      else summary.retrying += 1;
    }
  }

  return summary;
}

type Delivery = [url: string, init: RequestInit];

function toWebhook(webhook: EmailWebhook, notificationId: string, body: string): Delivery {
  return [
    webhook.url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-darkview-signature": createHmac("sha256", webhook.secret).update(body).digest("base64url"),
        // The mail service deduplicates on this. A delivery that succeeded but whose
        // response was lost is retried with the same key.
        "idempotency-key": notificationId,
      },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    },
  ];
}

function toResend(
  resend: ResendSender,
  notificationId: string,
  recipient: Recipient,
  content: { subject: string; text: string; html: string },
): Delivery {
  return [
    RESEND_ENDPOINT,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${resend.apiKey}`,
        "content-type": "application/json",
        // Resend sends one email per key, so a retry after a lost answer is not a second.
        "idempotency-key": notificationId,
      },
      body: JSON.stringify({
        from: resend.from,
        to: [recipient.email],
        subject: content.subject,
        text: content.text,
        html: content.html,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    },
  ];
}
