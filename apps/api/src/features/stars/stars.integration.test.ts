import { randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  zStarNameList,
  zStarNameWithPaymentIntent,
  zTakenStarList,
} from "@darkview/contracts/zod";
import { PrismaClient } from "@darkview/db";

vi.mock("server-only", () => ({}));

const { testDatabase, registry } = vi.hoisted(() => ({
  testDatabase: { current: null as unknown as PrismaClient },
  registry: {
    configured: true,
    pick: vi.fn(),
    release: vi.fn(),
    confirm: vi.fn(),
    star: vi.fn(),
    taken: vi.fn(),
  },
}));

vi.mock("@/lib/db/client", () => ({ getDatabase: () => testDatabase.current }));
vi.mock("@/lib/validation/env", () => ({
  getServerEnvironment: () => ({ NODE_ENV: "test", APP_URL: "https://darkview.test" }),
}));
// Only the registry, the other system, is faked: everything it leads to runs against
// the database through `settlePayment` and its row locks.
vi.mock("@/features/stars/registry", () => ({
  starRegistry: () => (registry.configured ? registry : null),
}));

const { settlePayment } = await import("@/features/payments/settle");
const { listMyStarNames, listTakenStars, purchaseStarName } =
  await import("@/features/stars/stars");

/**
 * ADR-114 against a real PostgreSQL instance, with the shared star registry faked.
 */
const CONNECTION_STRING =
  process.env.DATABASE_TEST_URL ??
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@localhost:5432/darkview_test";

const NOW = new Date("2026-12-15T12:00:00.000Z");

const BETELGEUSE = {
  code: "AST-ORI-0142",
  hip: 27989,
  ra: 88.7929,
  dec: 7.4071,
  mag: 0.45,
  con: "Ori",
  coords: "RA 5h 55m 10s · Dec +7° 24′ 25″",
  status: "reserved",
};
const FAINT = { ...BETELGEUSE, code: "AST-ORI-0900", hip: 26000, mag: 7.8 };

let database: PrismaClient;
let userId: string;

const request = {
  starCode: BETELGEUSE.code,
  starName: "  Nino  ",
  dedicatedTo: "Nino, from Gio",
  message: "Happy birthday",
  occasionDate: "2026-12-24",
  locale: "ka" as const,
};

async function buy(overrides: Partial<typeof request> = {}) {
  const ordered = await purchaseStarName({
    userId,
    request: { ...request, ...overrides },
    now: NOW,
  });
  if (!ordered.ok) throw new Error(ordered.message);
  return ordered.body;
}

function settle(paymentId: string, result: "CAPTURED" | "FAILED", amountMinor = 5900) {
  return settlePayment({
    provider: "SANDBOX",
    outcome: {
      paymentId,
      providerRef: `sbx_${paymentId.slice(0, 8)}`,
      result,
      amountMinor,
      currency: "GEL",
      failureReason: result === "FAILED" ? "DECLINED" : null,
    },
    now: NOW,
  });
}

const row = (id: string) => database.starName.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  database = new PrismaClient({
    adapter: new PrismaPg({ connectionString: CONNECTION_STRING, max: 8 }),
  });
  testDatabase.current = database;
  await database.$queryRaw`SELECT 1`;
});

afterAll(async () => {
  await database.$disconnect();
});

beforeEach(async () => {
  await database.emailNotification.deleteMany();
  await database.auditLog.deleteMany();
  await database.loyaltyLedgerEntry.deleteMany();
  await database.loyaltyAccount.deleteMany();
  await database.networkAvailabilityWindow.deleteMany();
  await database.observatoryNetworkNode.deleteMany();
  await database.capture.deleteMany();
  await database.observatoryCommand.deleteMany();
  await database.missionSession.deleteMany();
  await database.missionEvent.deleteMany();
  await database.observerPack.deleteMany();
  await database.booking.deleteMany();
  await database.mission.deleteMany();
  await database.giftVoucher.deleteMany();
  await database.payment.deleteMany();
  await database.user.deleteMany();

  const user = await database.user.create({
    data: { email: `${randomUUID()}@example.test`, name: "Gio", emailVerifiedAt: NOW },
  });
  userId = user.id;

  registry.configured = true;
  for (const call of [
    registry.pick,
    registry.release,
    registry.confirm,
    registry.star,
    registry.taken,
  ]) {
    call.mockReset();
  }
  registry.pick.mockResolvedValue({ ok: true, star: BETELGEUSE });
  registry.release.mockResolvedValue({
    ok: true,
    star: { ...BETELGEUSE, status: "available" },
  });
  registry.confirm.mockResolvedValue({
    ok: true,
    star: { ...BETELGEUSE, status: "registered" },
  });
});

describe("buying a star name", () => {
  it("reserves exactly that star, prices it by its brightness and opens its payment", async () => {
    const body = await buy();

    expect(zStarNameWithPaymentIntent.parse(body)).toEqual(body);
    expect(registry.pick).toHaveBeenCalledWith({
      code: "AST-ORI-0142",
      starName: "Nino",
      dedicatedTo: "Nino, from Gio",
      message: "Happy birthday",
      occasionDate: "2026-12-24",
    });
    expect(body.starName).toMatchObject({
      status: "PENDING_PAYMENT",
      starCode: "AST-ORI-0142",
      hip: 27989,
      constellation: "Ori",
      mag: 0.45,
      coords: BETELGEUSE.coords,
      starName: "Nino",
      occasionDate: "2026-12-24",
      priceMinor: 5900,
      currency: "GEL",
      registeredAt: null,
    });
    expect(body.paymentIntent).toMatchObject({
      provider: "SANDBOX",
      status: "PENDING",
      redirectUrl: `https://darkview.test/api/payments/${body.paymentIntent.paymentId}/sandbox-checkout`,
    });
    const payment = await database.payment.findUniqueOrThrow({
      where: { id: body.paymentIntent.paymentId },
    });
    expect(payment).toMatchObject({ purpose: "STAR_NAME", amountMinor: 5900, userId });
    expect(
      await database.auditLog.count({ where: { action: "STAR_NAME_ORDERED" } }),
    ).toBe(1);
  });

  it("charges 49.00 GEL for a star fainter than magnitude 6.5", async () => {
    registry.pick.mockResolvedValueOnce({ ok: true, star: FAINT });
    const body = await buy({
      starCode: FAINT.code,
      dedicatedTo: undefined,
      message: "   ",
    });
    expect(body.starName).toMatchObject({
      priceMinor: 4900,
      dedicatedTo: null,
      message: null,
    });
  });

  it.each([
    ["taken", 409, "STAR_TAKEN"],
    ["not_found", 404, "STAR_NOT_FOUND"],
    ["unavailable", 503, "STAR_REGISTRY_UNAVAILABLE"],
    ["invalid", 422, "VALIDATION_FAILED"],
  ] as const)(
    "answers the registry's %s with %i %s, and sells nothing",
    async (reason, status, code) => {
      registry.pick.mockResolvedValueOnce({ ok: false, reason });
      expect(await purchaseStarName({ userId, request, now: NOW })).toMatchObject({
        ok: false,
        status,
        code,
      });
      expect(await database.payment.count()).toBe(0);
      expect(await database.starName.count()).toBe(0);
    },
  );

  it("is unavailable when no registry is configured", async () => {
    registry.configured = false;
    expect(await purchaseStarName({ userId, request, now: NOW })).toMatchObject({
      ok: false,
      status: 503,
      code: "STAR_REGISTRY_UNAVAILABLE",
    });
    expect(registry.pick).not.toHaveBeenCalled();
  });

  it("gives the star back to the registry when the sale cannot be written", async () => {
    await expect(
      purchaseStarName({ userId: randomUUID(), request, now: NOW }),
    ).rejects.toThrow();
    expect(registry.release).toHaveBeenCalledWith({
      code: "AST-ORI-0142",
      starName: "Nino",
    });
    expect(await database.payment.count()).toBe(0);
  });

  it("lists the buyer's star names, newest first, and nobody else's", async () => {
    const first = await buy();
    registry.pick.mockResolvedValueOnce({ ok: true, star: FAINT });
    const second = await buy({ starCode: FAINT.code });
    const stranger = await database.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        name: "Other",
        emailVerifiedAt: NOW,
      },
    });

    const mine = await listMyStarNames(userId);
    expect(zStarNameList.parse(mine)).toEqual(mine);
    expect(mine.items.map((item) => item.id)).toEqual([
      second.starName.id,
      first.starName.id,
    ]);
    expect((await listMyStarNames(stranger.id)).items).toEqual([]);
  });
});

describe("paying for a star name", () => {
  it("registers the name after the capture and emails the buyer, once however often it settles", async () => {
    const { starName, paymentIntent } = await buy();

    expect(await settle(paymentIntent.paymentId, "CAPTURED")).toEqual({
      ok: true,
      applied: true,
      missionId: null,
    });
    expect(registry.confirm).toHaveBeenCalledWith({
      code: "AST-ORI-0142",
      starName: "Nino",
      dedicatedTo: "Nino, from Gio",
      message: "Happy birthday",
      occasionDate: "2026-12-24",
    });
    expect(await row(starName.id)).toMatchObject({
      status: "REGISTERED",
      registeredAt: NOW,
      failureNote: null,
    });
    expect(
      await database.payment.findUniqueOrThrow({
        where: { id: paymentIntent.paymentId },
      }),
    ).toMatchObject({ status: "CAPTURED", capturedAt: NOW });

    // The bank's callback and the payer's return both settle it.
    expect(await settle(paymentIntent.paymentId, "CAPTURED")).toMatchObject({
      ok: true,
      applied: false,
    });
    expect(registry.confirm).toHaveBeenCalledTimes(1);

    const emails = await database.emailNotification.findMany();
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({
      userId,
      kind: "STAR_REGISTERED",
      dedupeKey: `star-registered:${starName.id}`,
      payload: { starNameId: starName.id },
    });
    expect(
      await database.auditLog.count({ where: { action: "STAR_NAME_REGISTERED" } }),
    ).toBe(1);
    expect((await listMyStarNames(userId)).items[0]).toMatchObject({
      status: "REGISTERED",
      registeredAt: NOW.toISOString(),
    });
  });

  it("registers it on the next settlement when the run that captured it never told the registry", async () => {
    const { starName, paymentIntent } = await buy();
    registry.configured = false;
    await settle(paymentIntent.paymentId, "CAPTURED");
    expect(await row(starName.id)).toMatchObject({ status: "NEEDS_ATTENTION" });

    // A NEEDS_ATTENTION name is an operator's; a repeated callback leaves it alone.
    registry.configured = true;
    await settle(paymentIntent.paymentId, "CAPTURED");
    expect(registry.confirm).not.toHaveBeenCalled();

    // Stopped between the commit and the registry: still PENDING_PAYMENT, paid.
    const second = await buy();
    await database.payment.update({
      where: { id: second.paymentIntent.paymentId },
      data: {
        status: "CAPTURED",
        providerRef: `sbx_${second.paymentIntent.paymentId.slice(0, 8)}`,
      },
    });
    expect(await settle(second.paymentIntent.paymentId, "CAPTURED")).toMatchObject({
      applied: false,
    });
    expect(await row(second.starName.id)).toMatchObject({ status: "REGISTERED" });
  });

  it("marks a paid name NEEDS_ATTENTION when the registry gave the star to someone else, and emails nobody", async () => {
    const { starName, paymentIntent } = await buy();
    registry.confirm.mockResolvedValueOnce({ ok: false, reason: "taken" });

    expect(await settle(paymentIntent.paymentId, "CAPTURED")).toMatchObject({
      ok: true,
      applied: true,
    });

    const stuck = await row(starName.id);
    expect(stuck).toMatchObject({ status: "NEEDS_ATTENTION", registeredAt: null });
    expect(stuck.failureNote).toContain("taken");
    expect(
      await database.payment.findUniqueOrThrow({
        where: { id: paymentIntent.paymentId },
      }),
    ).toMatchObject({ status: "CAPTURED" });
    expect(await database.emailNotification.count()).toBe(0);
    expect(
      await database.auditLog.findFirstOrThrow({
        where: { action: "STAR_NAME_NEEDS_ATTENTION" },
      }),
    ).toMatchObject({ entityId: starName.id, metadata: { registryAnswer: "taken" } });
  });

  it("marks it NEEDS_ATTENTION when the registry cannot be reached", async () => {
    const { starName, paymentIntent } = await buy();
    registry.confirm.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    await settle(paymentIntent.paymentId, "CAPTURED");
    expect(await row(starName.id)).toMatchObject({ status: "NEEDS_ATTENTION" });
  });

  it("cancels the name and frees the star when the payment fails", async () => {
    const { starName, paymentIntent } = await buy();

    expect(await settle(paymentIntent.paymentId, "FAILED")).toMatchObject({
      ok: true,
      applied: true,
    });

    expect(await row(starName.id)).toMatchObject({ status: "CANCELLED" });
    expect(
      await database.payment.findUniqueOrThrow({
        where: { id: paymentIntent.paymentId },
      }),
    ).toMatchObject({ status: "FAILED", failureReason: "DECLINED" });
    expect(registry.release).toHaveBeenCalledWith({
      code: "AST-ORI-0142",
      starName: "Nino",
    });
    expect(registry.confirm).not.toHaveBeenCalled();
    expect(await database.emailNotification.count()).toBe(0);
  });

  it("refuses an amount that is not the price", async () => {
    const { starName, paymentIntent } = await buy();
    expect(await settle(paymentIntent.paymentId, "CAPTURED", 4900)).toMatchObject({
      ok: false,
    });
    expect(await row(starName.id)).toMatchObject({ status: "PENDING_PAYMENT" });
    expect(registry.confirm).not.toHaveBeenCalled();
  });
});

describe("the registered stars", () => {
  const T0 = new Date("2026-12-20T00:00:00.000Z");

  it("are the registry's public list, read at most once a minute", async () => {
    registry.taken.mockResolvedValue([
      { code: "AST-ORI-0142", name: "Nino", registeredAt: "2026-12-04 10:00:00" },
      { code: "AST-UMA-0007", name: "Gio", registeredAt: null },
      { code: "not-a-code", name: "Broken", registeredAt: null },
    ]);

    const first = await listTakenStars(T0);
    expect(first).toEqual({
      ok: true,
      body: {
        items: [
          {
            starCode: "AST-ORI-0142",
            starName: "Nino",
            registeredAt: "2026-12-04 10:00:00",
          },
          { starCode: "AST-UMA-0007", starName: "Gio", registeredAt: null },
        ],
      },
    });
    if (first.ok) expect(zTakenStarList.parse(first.body)).toEqual(first.body);

    await listTakenStars(new Date(T0.getTime() + 59_000));
    expect(registry.taken).toHaveBeenCalledTimes(1);
    await listTakenStars(new Date(T0.getTime() + 61_000));
    expect(registry.taken).toHaveBeenCalledTimes(2);
  });

  it("are unavailable when the registry cannot be read", async () => {
    registry.taken.mockResolvedValue(null);
    expect(await listTakenStars(new Date(T0.getTime() + 10 * 60_000))).toMatchObject({
      ok: false,
      status: 503,
      code: "STAR_REGISTRY_UNAVAILABLE",
    });
  });
});
