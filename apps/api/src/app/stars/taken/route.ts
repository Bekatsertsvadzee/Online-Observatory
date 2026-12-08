import { listTakenStars } from "@/features/stars/stars";
import { apiError } from "@/lib/http/api-error";

/**
 * GET /stars/taken -- every star the shared registry has registered (ADR-114).
 * Public: it is the registry's own public list, kept for a minute.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  const result = await listTakenStars(new Date());
  if (!result.ok) return apiError(result.status, result.code, result.message);
  return Response.json(result.body, {
    headers: { "cache-control": "public, max-age=60" },
  });
}
