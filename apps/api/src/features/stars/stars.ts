import "server-only";

import { randomUUID } from "node:crypto";

import type {
  CreateStarNameRequest,
  ErrorCode,
  StarName,
  StarNameList,
  StarNameWithPaymentIntent,
  TakenStarList,
} from "@darkview/contracts";
import type { Prisma } from "@darkview/db";
import { recordAuditEvent } from "@darkview/db/audit";
import { earnOnSettledPayment } from "@darkview/db/loyalty";
import { queueEmail } from "@darkview/db/notifications";

import { paymentCheckout, paymentProvider } from "@/features/payments/bog-checkout";
import type { PaymentOutcome } from "@/features/payments/provider";
import {
  starRegistry,
  type RegistryRefusal,
  type StarDedication,
} from "@/features/stars/registry";
import { getDatabase } from "@/lib/db/client";

/**
 * ADR-114. A name given to a star in the registry Stelar shares with astroman.ge.
 *
 * The star is reserved in the registry before anything is written here, and
 * registered there only after the payment has been captured and committed: the
 * registry is another system, so it is called outside every transaction.
 */

/** 49.00 GEL for a name and its certificate; a star brighter than 6.5 costs 10.00 more. */
export const STAR_NAME_PRICE_MINOR = 4900;
export const BRIGHT_STAR_PRICE_MINOR = 5900;
export const BRIGHT_STAR_MAGNITUDE = 6.5;

export function starNamePriceMinor(mag: number): number {
  return mag < BRIGHT_STAR_MAGNITUDE ? BRIGHT_STAR_PRICE_MINOR : STAR_NAME_PRICE_MINOR;
}

/** How long the registry's public list is kept before it is read again. */
const TAKEN_CACHE_MS = 60_000;

const STAR_CODE = /^AST-[A-Z]{3}-[0-9]{4}$/;

type Refusal = {
  ok: false;
  status: 404 | 409 | 422 | 500 | 503;
  code: ErrorCode;
  message: string;
};

const unavailable: Refusal = {
  ok: false,
  status: 503,
  code: "STAR_REGISTRY_UNAVAILABLE",
  message: "The star registry cannot be reached. Try again in a moment.",
};

function refusalFor(reason: RegistryRefusal): Refusal {
  if (reason === "taken") {
    return {
      ok: false,
      status: 409,
      code: "STAR_TAKEN",
      message: "That star already has a name.",
    };
  }
  if (reason === "not_found") {
    return {
      ok: false,
      status: 404,
      code: "STAR_NOT_FOUND",
      message: "The registry has no such star.",
    };
  }
  if (reason === "invalid") {
    return {
      ok: false,
      status: 422,
      code: "VALIDATION_FAILED",
      message: "The registry refused the name or its dedication.",
    };
  }
  return unavailable;
}

type StarNameRow = {
  id: string;
  status: string;
  starCode: string;
  hip: number;
  constellation: string;
  ra: number;
  dec: number;
  mag: number;
  coords: string;
  starName: string;
  dedicatedTo: string | null;
  message: string | null;
  occasionDate: Date | null;
  priceMinor: number;
  currency: string;
  registeredAt: Date | null;
  createdAt: Date;
};

export function toContractStarName(row: StarNameRow): StarName {
  return {
    id: row.id,
    status: row.status as StarName["status"],
    starCode: row.starCode,
    hip: row.hip,
    constellation: row.constellation,
    ra: row.ra,
    dec: row.dec,
    mag: row.mag,
    coords: row.coords,
    starName: row.starName,
    dedicatedTo: row.dedicatedTo,
    message: row.message,
    occasionDate: row.occasionDate?.toISOString().slice(0, 10) ?? null,
    priceMinor: row.priceMinor,
    currency: row.currency as StarName["currency"],
    registeredAt: row.registeredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function dedicationOf(row: {
  starCode: string;
  starName: string;
  dedicatedTo: string | null;
  message: string | null;
  occasionDate: Date | null;
}): StarDedication {
  return {
    code: row.starCode,
    starName: row.starName,
    dedicatedTo: row.dedicatedTo,
    message: row.message,
    occasionDate: row.occasionDate?.toISOString().slice(0, 10) ?? null,
  };
}

/** Trimmed, and null when nothing is left. */
function text(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

export async function purchaseStarName(input: {
  userId: string;
  request: CreateStarNameRequest;
  now: Date;
}): Promise<{ ok: true; body: StarNameWithPaymentIntent } | Refusal> {
  const { userId, request } = input;

  if (!paymentProvider()) {
    return {
      ok: false,
      status: 500,
      code: "INTERNAL",
      message: "Star names are unavailable: no payment provider is configured.",
    };
  }
  const registry = starRegistry();
  if (!registry) return unavailable;

  const starName = request.starName.trim();
  const dedication: StarDedication = {
    code: request.starCode,
    starName,
    dedicatedTo: text(request.dedicatedTo),
    message: text(request.message),
    occasionDate: request.occasionDate ?? null,
  };

  const picked = await registry.pick(dedication);
  if (!picked.ok) return refusalFor(picked.reason);
  const { star } = picked;
  const priceMinor = starNamePriceMinor(star.mag);

  const paymentId = randomUUID();
  let created: {
    row: StarNameRow;
    payment: { id: string; provider: string; status: string; redirectUrl: string | null };
  };
  try {
    created = await getDatabase().$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          id: paymentId,
          userId,
          purpose: "STAR_NAME",
          ...paymentCheckout(paymentId),
          status: "PENDING",
          amountMinor: priceMinor,
        },
      });
      const row = await tx.starName.create({
        data: {
          buyerUserId: userId,
          paymentId: payment.id,
          locale: request.locale,
          starCode: request.starCode,
          hip: star.hip,
          constellation: star.con,
          ra: star.ra,
          dec: star.dec,
          mag: star.mag,
          coords: star.coords,
          starName,
          dedicatedTo: dedication.dedicatedTo,
          message: dedication.message,
          occasionDate: dedication.occasionDate
            ? new Date(`${dedication.occasionDate}T00:00:00Z`)
            : null,
          priceMinor,
        },
      });
      await recordAuditEvent(
        {
          category: "PAYMENT",
          action: "STAR_NAME_ORDERED",
          actorUserId: userId,
          entityType: "StarName",
          entityId: row.id,
          detail: {
            paymentId: payment.id,
            starCode: row.starCode,
            priceMinor,
            currency: row.currency,
          },
        },
        tx,
      );
      return { row, payment };
    });
  } catch (error) {
    // Nothing was sold, so the star goes back on sale at once rather than in two hours.
    await registry.release({ code: dedication.code, starName });
    throw error;
  }

  const { row, payment } = created;
  return {
    ok: true,
    body: {
      starName: toContractStarName(row),
      paymentIntent: {
        paymentId: payment.id,
        provider:
          payment.provider as StarNameWithPaymentIntent["paymentIntent"]["provider"],
        status: payment.status as StarNameWithPaymentIntent["paymentIntent"]["status"],
        redirectUrl: payment.redirectUrl,
        expiresAt: null,
      },
    },
  };
}

export async function listMyStarNames(userId: string): Promise<StarNameList> {
  const rows = await getDatabase().starName.findMany({
    where: { buyerUserId: userId },
    orderBy: { createdAt: "desc" },
  });
  return { items: rows.map(toContractStarName) };
}

let takenCache: { readAt: number; list: TakenStarList } | null = null;

/** The registry's public list of registered stars, read at most once a minute. */
export async function listTakenStars(
  now: Date,
): Promise<{ ok: true; body: TakenStarList } | Refusal> {
  if (takenCache && now.getTime() - takenCache.readAt < TAKEN_CACHE_MS) {
    return { ok: true, body: takenCache.list };
  }
  const registry = starRegistry();
  if (!registry) return unavailable;
  const stars = await registry.taken();
  if (!stars) return unavailable;

  const list: TakenStarList = {
    items: stars
      .filter((star) => STAR_CODE.test(star.code))
      .map((star) => ({
        starCode: star.code,
        starName: star.name,
        registeredAt: star.registeredAt,
      })),
  };
  takenCache = { readAt: now.getTime(), list };
  return { ok: true, body: list };
}

/**
 * Apply a verified outcome to the star name a payment bought, inside `settlePayment`'s
 * transaction and under its payment lock. The registry is not called here: what it
 * must be told is returned as `afterCommit`, which `settlePayment` runs once this
 * transaction has committed.
 */
export async function settleStarNamePayment(
  tx: Prisma.TransactionClient,
  payment: {
    id: string;
    userId: string;
    isDemo: boolean;
    provider: string;
    amountMinor: number;
  },
  outcome: PaymentOutcome,
  now: Date,
): Promise<{ afterCommit: () => Promise<void> }> {
  const row = await tx.starName.findUniqueOrThrow({
    where: { paymentId: payment.id },
    select: { id: true, starCode: true, starName: true },
  });

  if (outcome.result === "FAILED") {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: "FAILED",
        providerRef: outcome.providerRef,
        failureReason: outcome.failureReason,
      },
    });
    await tx.starName.updateMany({
      where: { id: row.id, status: "PENDING_PAYMENT" },
      data: { status: "CANCELLED" },
    });
    await recordAuditEvent(
      {
        category: "PAYMENT",
        action: "STAR_NAME_PAYMENT_FAILED",
        actorUserId: payment.userId,
        entityType: "StarName",
        entityId: row.id,
        detail: {
          provider: payment.provider,
          providerRef: outcome.providerRef,
          paymentId: payment.id,
          failureReason: outcome.failureReason,
        },
        isDemo: payment.isDemo,
      },
      tx,
    );
    return {
      // Best effort: a reservation not released lapses in the registry on its own.
      afterCommit: async () => {
        await starRegistry()?.release({ code: row.starCode, starName: row.starName });
      },
    };
  }

  await tx.payment.update({
    where: { id: payment.id },
    data: { status: "CAPTURED", providerRef: outcome.providerRef, capturedAt: now },
  });
  await recordAuditEvent(
    {
      category: "PAYMENT",
      action: "STAR_NAME_PAID",
      actorUserId: payment.userId,
      entityType: "StarName",
      entityId: row.id,
      detail: {
        provider: payment.provider,
        providerRef: outcome.providerRef,
        paymentId: payment.id,
        amountMinor: outcome.amountMinor,
        currency: outcome.currency,
      },
      isDemo: payment.isDemo,
    },
    tx,
  );
  await earnOnSettledPayment(tx, payment, null);

  return { afterCommit: () => registerPaidStarName(payment.id, now) };
}

/**
 * Tell the registry a paid name is sold, and record what it answered.
 *
 * Run after the capture has committed, and again by any later settlement of the same
 * payment while the name is still unregistered, so a process that stopped between the
 * two is finished by the bank's next callback. Two runs at once are harmless: the
 * registry's confirm is idempotent, each write below is conditional on the status it
 * expects, and the email is deduplicated by its key.
 */
export async function registerPaidStarName(paymentId: string, now: Date): Promise<void> {
  const database = getDatabase();
  const row = await database.starName.findUnique({ where: { paymentId } });
  if (!row || row.status !== "PENDING_PAYMENT") return;

  const registry = starRegistry();
  const answer = registry
    ? await registry.confirm(dedicationOf(row))
    : ({ ok: false, reason: "unavailable" } as const);

  if (answer.ok) {
    await database.$transaction(async (tx) => {
      const { count } = await tx.starName.updateMany({
        where: { id: row.id, status: { in: ["PENDING_PAYMENT", "NEEDS_ATTENTION"] } },
        data: { status: "REGISTERED", registeredAt: now, failureNote: null },
      });
      if (count === 0) return;
      await recordAuditEvent(
        {
          category: "PAYMENT",
          action: "STAR_NAME_REGISTERED",
          actorUserId: row.buyerUserId,
          entityType: "StarName",
          entityId: row.id,
          detail: { starCode: row.starCode, paymentId },
          isDemo: row.isDemo,
        },
        tx,
      );
      await queueEmail(tx, {
        userId: row.buyerUserId,
        kind: "STAR_REGISTERED",
        dedupeKey: `star-registered:${row.id}`,
        payload: { starNameId: row.id },
      });
    });
    return;
  }

  const failureNote = registry
    ? `The registry answered "${answer.reason}" when the paid name was confirmed.`
    : "The registry is not configured on this deployment.";
  await database.$transaction(async (tx) => {
    const { count } = await tx.starName.updateMany({
      where: { id: row.id, status: "PENDING_PAYMENT" },
      data: { status: "NEEDS_ATTENTION", failureNote },
    });
    if (count === 0) return;
    await recordAuditEvent(
      {
        category: "PAYMENT",
        action: "STAR_NAME_NEEDS_ATTENTION",
        actorUserId: row.buyerUserId,
        entityType: "StarName",
        entityId: row.id,
        detail: { starCode: row.starCode, paymentId, registryAnswer: answer.reason },
        isDemo: row.isDemo,
      },
      tx,
    );
  });
}
