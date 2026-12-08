import { zPurchaseStarNameBody } from "@darkview/contracts/zod";

import { listMyStarNames, purchaseStarName } from "@/features/stars/stars";
import { requireApiMutation, requireApiSession } from "@/lib/auth/api-guard";
import { apiError } from "@/lib/http/api-error";
import { meterRequest, STAR_NAME_PURCHASE_POLICY } from "@/lib/security/rate-limit";

/**
 * GET /stars -- the star names the signed-in user bought (ADR-114).
 * POST /stars -- name one: reserve it in the shared registry and open its payment.
 *
 * The price is Stelar's, read from the star's magnitude as the registry reports it;
 * the body names only the star and what is written on it.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  const guard = await requireApiSession();
  if (!guard.ok) return guard.response;

  return Response.json(await listMyStarNames(guard.session.user.id));
}

export async function POST(request: Request) {
  const guard = await requireApiMutation();
  if (!guard.ok) return guard.response;

  const limited = await meterRequest({
    policy: STAR_NAME_PURCHASE_POLICY,
    scope: "star-name-purchase",
    identity: guard.session.user.id,
    category: "PAYMENT",
    actorUserId: guard.session.user.id,
  });
  if (limited) return limited;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return apiError(400, "BAD_REQUEST", "Body must be JSON.");
  }

  const body = zPurchaseStarNameBody.safeParse(payload);
  if (!body.success) {
    return apiError(422, "VALIDATION_FAILED", "CreateStarNameRequest is malformed.");
  }

  const result = await purchaseStarName({
    userId: guard.session.user.id,
    request: body.data,
    now: new Date(),
  });
  if (!result.ok) return apiError(result.status, result.code, result.message);

  return Response.json(result.body, { status: 201 });
}
