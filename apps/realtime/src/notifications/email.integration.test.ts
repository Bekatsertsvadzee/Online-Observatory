import { createHmac, randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PrismaClient } from "@darkview/db";
import { deriveVoucherCode, hashVoucherCode, voucherCodeLast4 } from "@darkview/db/vouchers";

import { createPrismaStore, type RealtimeStore } from "@/link/prisma-store";
import {
  dispatchPendingEmails,
  MAX_ATTEMPTS,
  queueSlotReminders,
  retryDelayMs,
} from "@/notifications/email";

/**
 * DV-064 against a real PostgreSQL instance.
 *
 * The claims that matter are about rows: a reminder is queued once however often
 * the sweep runs, a delivery is claimed so two passes cannot both send it, and a
 * failure is scheduled for later rather than lost or retried at once.
 */
const CONNECTION_STRING =
  process.env.DATABASE_TEST_URL ??
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@localhost:5432/darkview_test";

const NOW = new Date("2026-12-15T18:00:00.000Z");
const WEBHOOK = {
  url: "https://mail.darkview.test/hook",
  secret: "integration-test-mail-secret-0000000000",
};

let database: PrismaClient;
let store: RealtimeStore;
let observatoryId: string;
let telescopeId: string;
let targetId: string;
let userId: string;

type Sent = { headers: Record<string, string>; body: string };

function mailService(answer: () => Response = () => new Response(null, { status: 202 })) {
  const sent: Sent[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push({ headers: init.headers as Record<string, string>, body: String(init.body) });
    return answer();
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

async function booking(minutesFromNow: number, status: "CONFIRMED" | "PENDING_PAYMENT" = "CONFIRMED") {
  const row = await database.booking.create({
    data: {
      userId,
      targetId,
      observatoryId,
      telescopeId,
      slotStartAt: new Date(NOW.getTime() + minutesFromNow * 60_000),
      // Twenty minutes, and every fixture below starts at least that far from the
      // next: DV-066's exclusion constraint refuses two held bookings that overlap.
      durationMinutes: 20,
      status,
      // booking_pending_payment_has_hold_expiry: a held slot always says when it lapses.
      holdExpiresAt: status === "PENDING_PAYMENT" ? new Date(NOW.getTime() + 15 * 60_000) : null,
      priceMinor: 4500,
    },
  });
  return row.id;
}

const outbox = () => database.emailNotification.findMany({ orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  database = new PrismaClient({ adapter: new PrismaPg({ connectionString: CONNECTION_STRING }) });
  await database.$queryRaw`SELECT 1`;
  store = createPrismaStore(CONNECTION_STRING);
});

afterAll(async () => {
  await database.$disconnect();
});

beforeEach(async () => {
  await database.emailNotification.deleteMany();
  await database.networkAvailabilityWindow.deleteMany();
  await database.observatoryNetworkNode.deleteMany();
  await database.capture.deleteMany();
  await database.auditLog.deleteMany();
  await database.missionParticipant.deleteMany();
  await database.observatoryCommand.deleteMany();
  await database.missionSession.deleteMany();
  await database.missionEvent.deleteMany();
  await database.observerPack.deleteMany();
  await database.booking.deleteMany();
  await database.mission.deleteMany();
  await database.payment.deleteMany();
  await database.safetyEnvelope.deleteMany();
  await database.telescope.deleteMany();
  await database.target.deleteMany();
  await database.weatherState.deleteMany();
  await database.agentMessage.deleteMany();
  await database.observatory.deleteMany();
  await database.user.deleteMany();

  const observatory = await database.observatory.create({
    data: {
      slug: `test-${randomUUID()}`,
      nameEn: "Tbilisi Observatory",
      nameKa: "თბილისის ობსერვატორია",
      city: "Tbilisi",
      countryCode: "GE",
      latitude: 41.7151,
      longitude: 44.8271,
      timezone: "Asia/Tbilisi",
      status: "ONLINE",
    },
  });
  observatoryId = observatory.id;

  const telescope = await database.telescope.create({
    data: {
      observatoryId,
      name: "NexStar 8SE",
      manufacturer: "Celestron",
      model: "NexStar 8SE",
      apertureMm: 203,
      focalLengthMm: 2032,
    },
  });
  telescopeId = telescope.id;

  const target = await database.target.create({
    data: {
      slug: `m13-${randomUUID()}`,
      nameEn: "M13",
      nameKa: "M13 ბურთისებრი გროვა",
      type: "GLOBULAR_CLUSTER",
      positionSource: "FIXED",
      rightAscensionHours: 16.6949,
      declinationDegrees: 36.4613,
      angularSizeArcmin: 20,
      magnitude: 5.8,
      opticalConfig: "F10_NATIVE",
      imagingProfile: "GLOBULAR_CLUSTER",
      minAltitudeDegrees: 25,
      expectedMissionMinutes: 30,
    },
  });
  targetId = target.id;

  const user = await database.user.create({
    data: {
      email: `${randomUUID()}@example.test`,
      name: "Gio",
      locale: "ka",
      emailVerifiedAt: NOW,
    },
  });
  userId = user.id;
});

describe("slot reminders", () => {
  it("queues one for each confirmed booking starting within two hours", async () => {
    const soon = await booking(30);
    await booking(180);
    await booking(60, "PENDING_PAYMENT");
    await booking(-30);

    await expect(queueSlotReminders(database, NOW)).resolves.toBe(1);

    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "SLOT_REMINDER", userId, status: "PENDING" });
    expect(rows[0].payload).toEqual({ bookingId: soon });
  });

  it("queues nothing twice however often the sweep runs", async () => {
    await booking(90);

    await queueSlotReminders(database, NOW);
    await expect(queueSlotReminders(database, new Date(NOW.getTime() + 60_000))).resolves.toBe(0);

    expect(await outbox()).toHaveLength(1);
  });
});

describe("delivering the outbox", () => {
  it("sends a signed email in the customer's locale, with what it is about", async () => {
    await booking(90);
    await queueSlotReminders(database, NOW);
    const mail = mailService();

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary).toEqual({ sent: 1, retrying: 0, failed: 0, skipped: 0 });
    const [{ headers, body }] = mail.sent;
    expect(headers["x-darkview-signature"]).toBe(
      createHmac("sha256", WEBHOOK.secret).update(body).digest("base64url"),
    );

    const [row] = await outbox();
    expect(headers["idempotency-key"]).toBe(row.id);
    expect(JSON.parse(body)).toMatchObject({
      kind: "SLOT_REMINDER",
      locale: "ka",
      recipient: { name: "Gio" },
      data: {
        durationMinutes: 20,
        target: { nameEn: "M13", nameKa: "M13 ბურთისებრი გროვა" },
        observatory: { timezone: "Asia/Tbilisi" },
      },
    });
    expect(row).toMatchObject({ status: "SENT", attempts: 1, sentAt: NOW });
  });

  it("schedules a retry after a failure instead of losing the email", async () => {
    await booking(90);
    await queueSlotReminders(database, NOW);
    const mail = mailService(() => new Response(null, { status: 503 }));

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary.retrying).toBe(1);
    const [row] = await outbox();
    expect(row.status).toBe("PENDING");
    expect(row.nextAttemptAt).toEqual(new Date(NOW.getTime() + retryDelayMs(1)));
    expect(row.lastError).toContain("503");

    // Not due yet, so a pass a moment later sends nothing.
    await dispatchPendingEmails({ database, webhook: WEBHOOK, now: new Date(NOW.getTime() + 1_000), fetchImpl: mail.fetchImpl });
    expect(mail.sent).toHaveLength(1);
  });

  it(`gives up after ${MAX_ATTEMPTS} failed deliveries`, async () => {
    await booking(90);
    await queueSlotReminders(database, NOW);
    const mail = mailService(() => new Response(null, { status: 500 }));

    let at = NOW;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await dispatchPendingEmails({ database, webhook: WEBHOOK, now: at, fetchImpl: mail.fetchImpl });
      at = new Date(at.getTime() + retryDelayMs(attempt) + 1_000);
    }

    const [row] = await outbox();
    expect(row).toMatchObject({ status: "FAILED", attempts: MAX_ATTEMPTS });
    expect(mail.sent).toHaveLength(MAX_ATTEMPTS);
  });

  it("sends each email once when two passes run at the same moment", async () => {
    await booking(30);
    await booking(90);
    await queueSlotReminders(database, NOW);
    const mail = mailService();

    await Promise.all([
      dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl }),
      dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl }),
    ]);

    expect(mail.sent).toHaveLength(2);
    expect(new Set(mail.sent.map((sent) => sent.headers["idempotency-key"])).size).toBe(2);
  });

  it("skips a reminder whose booking was cancelled after it was queued", async () => {
    const id = await booking(90);
    await queueSlotReminders(database, NOW);
    await database.booking.update({ where: { id }, data: { status: "CANCELLED" } });
    const mail = mailService();

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary.skipped).toBe(1);
    expect(mail.sent).toEqual([]);
    expect((await outbox())[0].status).toBe("SKIPPED");
  });
});

describe("minutes returned by a refund (#123)", () => {
  async function refundedMinutesBooking(status: "REFUNDED" | "CONFIRMED" = "REFUNDED") {
    const id = await booking(90);
    await database.booking.update({
      where: { id },
      data: { status, priceMinor: 0, subscriptionMinutesSpent: 20 },
    });
    await database.emailNotification.create({
      data: {
        userId,
        kind: "SUBSCRIPTION_MINUTES_RETURNED",
        dedupeKey: `minutes-returned:${id}`,
        payload: { bookingId: id, paidBookingId: id },
      },
    });
    return id;
  }

  it("says how many minutes came back and names the slot in both languages, never a price", async () => {
    const id = await refundedMinutesBooking();
    const mail = mailService();

    await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    const body = JSON.parse(mail.sent[0].body);
    expect(body).toMatchObject({
      kind: "SUBSCRIPTION_MINUTES_RETURNED",
      locale: "ka",
      data: {
        bookingId: id,
        minutesReturned: 20,
        target: { nameEn: "M13", nameKa: "M13 ბურთისებრი გროვა" },
        observatory: { nameEn: "Tbilisi Observatory", nameKa: "თბილისის ობსერვატორია" },
      },
    });
    expect(body.data).not.toHaveProperty("refund");
  });

  it("is not sent for a booking that is not refunded", async () => {
    await refundedMinutesBooking("CONFIRMED");
    const mail = mailService();

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary.skipped).toBe(1);
    expect(mail.sent).toEqual([]);
  });
});

describe("an observer seat refunded by a close (ADR-036)", () => {
  async function refundedPack(refundedMinor: number | null, refundOwedMinor: number | null = null) {
    const owner = await database.user.create({
      data: { email: `${randomUUID()}@example.test`, name: "Giorgi", emailVerifiedAt: NOW },
    });
    const mission = await database.mission.create({
      data: { userId: owner.id, targetId, observatoryId, telescopeId, state: "OBSERVING" },
    });
    const payment = await database.payment.create({
      data: {
        userId,
        purpose: "OBSERVER_PACK",
        provider: refundOwedMinor === null ? "SANDBOX" : "BOG_IPAY",
        status: "CAPTURED",
        amountMinor: 1500,
        capturedAt: NOW,
      },
    });
    const pack = await database.observerPack.create({
      data: {
        missionId: mission.id,
        userId,
        paymentId: payment.id,
        status: "PAID",
        priceMinor: 1500,
        paidAt: NOW,
        refundedMinor,
        refundedAt: refundedMinor === null ? null : NOW,
        refundOwedMinor,
      },
    });
    await database.emailNotification.create({
      data: {
        userId,
        kind: "OBSERVER_PACK_REFUNDED",
        dedupeKey: `observer-pack-refunded:${pack.id}`,
        payload: { observerPackId: pack.id },
      },
    });
    return pack.id;
  }

  it("says what came back of what was paid, and names the session in both languages", async () => {
    const id = await refundedPack(1000);
    const mail = mailService();

    await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    const body = JSON.parse(mail.sent[0].body);
    expect(body).toMatchObject({
      kind: "OBSERVER_PACK_REFUNDED",
      locale: "ka",
      data: {
        observerPackId: id,
        refund: { refundedMinor: 1000, priceMinor: 1500, currency: "GEL" },
        target: { nameEn: "M13", nameKa: "M13 ბურთისებრი გროვა" },
        observatory: { nameEn: "Tbilisi Observatory", nameKa: "თბილისის ობსერვატორია" },
      },
    });
  });

  it("is not sent for a refund that is owed and not issued", async () => {
    await refundedPack(null, 1000);
    const mail = mailService();

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary.skipped).toBe(1);
    expect(mail.sent).toEqual([]);
  });
});

describe("a capture reaching the Collection", () => {
  it("queues a capture-ready email for the mission's owner, once", async () => {
    const mission = await database.mission.create({
      data: { userId, targetId, observatoryId, telescopeId, state: "CAPTURING" },
    });
    const session = await database.missionSession.create({
      data: {
        missionId: mission.id,
        userId,
        issuedAt: NOW,
        expiresAt: new Date(NOW.getTime() + 30 * 60_000),
      },
    });
    const command = await database.observatoryCommand.create({
      data: {
        id: randomUUID(),
        missionId: mission.id,
        sessionId: session.id,
        userId,
        observatoryId,
        type: "CAPTURE",
        issuedAt: NOW,
        expiresAt: new Date(NOW.getTime() + 30_000),
        payload: { kind: "CAPTURE" },
      },
    });
    const record = () =>
      store.recordCapture({
        observatoryId,
        missionId: mission.id,
        commandId: command.id,
        capturedAt: NOW,
        imagingProfile: "GLOBULAR_CLUSTER",
        opticalConfig: "F10_NATIVE",
        exposureMilliseconds: 2000,
        gain: 200,
        framesStacked: 10,
        integrationSeconds: 20,
        widthPx: null,
        heightPx: null,
        solvedFocalLengthMm: null,
        targetId: null,
        assets: [{ kind: "IMAGE", storageKey: "captures/image.jpg" }],
      });

    const outcome = await record();
    await record();
    if (outcome.outcome !== "RECORDED") throw new Error("expected a capture");

    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "CAPTURE_READY", userId });
    expect(rows[0].payload).toEqual({ captureId: outcome.capture.id });
  });
});

describe("gift voucher emails (DV-112)", () => {
  const VOUCHER_SECRET = "voucher-code-secret-for-integration-000000";

  async function voucher(options: { recipientEmail?: string; status?: "ACTIVE" | "REDEEMED" } = {}) {
    const payment = await database.payment.create({
      data: {
        userId,
        purpose: "GIFT_VOUCHER",
        provider: "SANDBOX",
        status: "CAPTURED",
        amountMinor: 4500,
        capturedAt: NOW,
      },
    });
    const id = randomUUID();
    const code = deriveVoucherCode(VOUCHER_SECRET, id);
    await database.giftVoucher.create({
      data: {
        id,
        buyerUserId: userId,
        paymentId: payment.id,
        codeHash: hashVoucherCode(code),
        codeLast4: voucherCodeLast4(code),
        durationMinutes: 30,
        priceMinor: 4500,
        status: options.status ?? "ACTIVE",
        expiresAt: new Date("2027-12-15T18:00:00.000Z"),
        recipientEmail: options.recipientEmail ?? null,
        recipientName: options.recipientEmail ? "Friend" : null,
        message: "Clear skies",
      },
    });
    await database.emailNotification.create({
      data: {
        userId,
        kind: "GIFT_VOUCHER_ISSUED",
        dedupeKey: `gift-voucher-issued:${id}`,
        payload: { voucherId: id },
      },
    });
    return { id, code };
  }

  it("sends the code to the named recipient, and stores it nowhere", async () => {
    const { code } = await voucher({ recipientEmail: "friend@example.test" });
    const mail = mailService();

    const summary = await dispatchPendingEmails({
      database,
      webhook: WEBHOOK,
      now: NOW,
      fetchImpl: mail.fetchImpl,
      voucherCodeSecret: VOUCHER_SECRET,
    });

    expect(summary.sent).toBe(1);
    const body = JSON.parse(mail.sent[0].body);
    expect(body.recipient).toEqual({ email: "friend@example.test", name: "Friend" });
    expect(body.data).toMatchObject({
      code,
      durationMinutes: 30,
      message: "Clear skies",
      buyerName: "Gio",
      expiresAt: "2027-12-15T18:00:00.000Z",
    });
    expect(JSON.stringify(await outbox())).not.toContain(code);
  });

  it("sends the code to the buyer when no recipient was named", async () => {
    await voucher();
    const mail = mailService();

    await dispatchPendingEmails({
      database,
      webhook: WEBHOOK,
      now: NOW,
      fetchImpl: mail.fetchImpl,
      voucherCodeSecret: VOUCHER_SECRET,
    });

    const buyer = await database.user.findUniqueOrThrow({ where: { id: userId } });
    expect(JSON.parse(mail.sent[0].body).recipient).toEqual({ email: buyer.email, name: "Gio" });
  });

  it("retries rather than skips when the secret is missing or is not the one the code was ordered under", async () => {
    await voucher();
    const mail = mailService();

    const missing = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });
    const wrong = await dispatchPendingEmails({
      database,
      webhook: WEBHOOK,
      now: new Date(NOW.getTime() + 60 * 60_000),
      fetchImpl: mail.fetchImpl,
      voucherCodeSecret: "a-different-secret-that-derives-other-codes",
    });

    expect(missing.retrying).toBe(1);
    expect(wrong.retrying).toBe(1);
    expect(mail.sent).toHaveLength(0);
    expect((await outbox())[0]).toMatchObject({ status: "PENDING", attempts: 2 });
  });

  it("does not send a code for a voucher already spent", async () => {
    await voucher({ status: "REDEEMED" });
    const mail = mailService();

    const summary = await dispatchPendingEmails({
      database,
      webhook: WEBHOOK,
      now: NOW,
      fetchImpl: mail.fetchImpl,
      voucherCodeSecret: VOUCHER_SECRET,
    });

    expect(summary.skipped).toBe(1);
    expect(mail.sent).toHaveLength(0);
  });
});

describe("a star name registered (ADR-114)", () => {
  async function starName(status: "REGISTERED" | "NEEDS_ATTENTION") {
    const payment = await database.payment.create({
      data: { userId, purpose: "STAR_NAME", provider: "SANDBOX", status: "CAPTURED", amountMinor: 5900 },
    });
    const row = await database.starName.create({
      data: {
        buyerUserId: userId,
        paymentId: payment.id,
        locale: "ka",
        starCode: "AST-ORI-0142",
        hip: 27989,
        constellation: "Ori",
        ra: 88.79,
        dec: 7.41,
        mag: 0.45,
        coords: "RA 5h 55m 10s · Dec +7° 24′ 25″",
        starName: "Nino",
        dedicatedTo: "Nino, from Gio",
        priceMinor: 5900,
        status,
        registeredAt: status === "REGISTERED" ? NOW : null,
      },
    });
    await database.emailNotification.create({
      data: {
        userId,
        kind: "STAR_REGISTERED",
        dedupeKey: `star-registered:${row.id}`,
        payload: { starNameId: row.id },
      },
    });
    return row.id;
  }

  it("tells the buyer which star carries the name, and where it is", async () => {
    const id = await starName("REGISTERED");
    const mail = mailService();

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary.sent).toBe(1);
    const body = JSON.parse(mail.sent[0].body);
    expect(body.recipient).toMatchObject({ name: "Gio" });
    expect(body.data).toEqual({
      starNameId: id,
      starCode: "AST-ORI-0142",
      starName: "Nino",
      constellation: "Ori",
      coords: "RA 5h 55m 10s · Dec +7° 24′ 25″",
      dedicatedTo: "Nino, from Gio",
    });
  });

  it("is not sent for a name the registry has not registered", async () => {
    await starName("NEEDS_ATTENTION");
    const mail = mailService();

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary.skipped).toBe(1);
    expect(mail.sent).toHaveLength(0);
  });
});

describe("sending straight to Resend (ADR-062)", () => {
  const RESEND = { apiKey: "re_integration_test", from: "Stelar <no-reply@stellar.test>", appUrl: "https://stellar.test" };

  it("sends the template's words to the customer, once per outbox row", async () => {
    const bookingId = await booking(90);
    await queueSlotReminders(database, NOW);
    const mail = mailService(() => new Response(JSON.stringify({ id: "email-1" }), { status: 200 }));

    const summary = await dispatchPendingEmails({ database, resend: RESEND, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary).toEqual({ sent: 1, retrying: 0, failed: 0, skipped: 0 });
    const [{ headers, body }] = mail.sent;
    const [row] = await outbox();
    expect(headers.authorization).toBe(`Bearer ${RESEND.apiKey}`);
    expect(headers["idempotency-key"]).toBe(row.id);
    const sent = JSON.parse(body);
    const user = await database.user.findUniqueOrThrow({ where: { id: userId } });
    expect(sent).toMatchObject({ from: RESEND.from, to: [user.email] });
    // The customer's locale is Georgian.
    expect(sent.subject).toContain("მალე იწყება");
    expect(sent.text).toContain(`https://stellar.test/ka/app/bookings/${bookingId}`);
    expect(row).toMatchObject({ status: "SENT", sentAt: NOW });
  });

  it("retries when Resend refuses", async () => {
    await booking(90);
    await queueSlotReminders(database, NOW);
    const mail = mailService(() => new Response(null, { status: 429 }));

    const summary = await dispatchPendingEmails({ database, resend: RESEND, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary.retrying).toBe(1);
    const [row] = await outbox();
    expect(row).toMatchObject({ status: "PENDING" });
    expect(row.lastError).toContain("429");
  });
});

describe("a weekly card's prize (ADR-062)", () => {
  let weeks = 0;

  async function prize(options: { status?: "ACTIVE" | "REDEEMED"; expiresAt?: Date } = {}) {
    // One deal per account per week: each prize here is another week's.
    const week = new Date(Date.UTC(2026, 11, 14 - 7 * weeks++));
    const draw = await database.cardDraw.create({
      data: {
        userId,
        observatoryId,
        week,
        closesAt: new Date(week.getTime() + 7 * 86_400_000),
        pickedPosition: 0,
        pickedAt: NOW,
      },
    });
    const id = randomUUID();
    await database.cardPrize.create({
      data: {
        id,
        drawId: draw.id,
        userId,
        observatoryId,
        kind: "OBSERVER_SEAT",
        codeHash: `hash-${id}`,
        codeLast4: "ABCD",
        status: options.status ?? "ACTIVE",
        expiresAt: options.expiresAt ?? new Date(NOW.getTime() + 30 * 86_400_000),
      },
    });
    await database.emailNotification.create({
      data: {
        userId,
        kind: "CARD_PRIZE_WON",
        dedupeKey: `card-prize-won:${id}`,
        payload: { cardPrizeId: id },
      },
    });
    return id;
  }

  it("names the prize and when it lapses, and carries no code", async () => {
    const id = await prize();
    const mail = mailService();

    await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    const sent = JSON.parse(mail.sent[0].body);
    expect(sent).toMatchObject({
      kind: "CARD_PRIZE_WON",
      data: {
        cardPrizeId: id,
        kind: "OBSERVER_SEAT",
        expiresAt: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
        observatory: { nameEn: "Tbilisi Observatory", timezone: "Asia/Tbilisi" },
      },
    });
    expect(sent.data).not.toHaveProperty("code");
  });

  it("is not sent for a prize already spent, or expired", async () => {
    await prize({ status: "REDEEMED" });
    await prize({ expiresAt: new Date(NOW.getTime() - 1_000) });
    const mail = mailService();

    const summary = await dispatchPendingEmails({ database, webhook: WEBHOOK, now: NOW, fetchImpl: mail.fetchImpl });

    expect(summary).toEqual({ sent: 0, retrying: 0, failed: 0, skipped: 2 });
    expect(mail.sent).toHaveLength(0);
  });
});
