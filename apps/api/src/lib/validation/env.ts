import "server-only";

import { z } from "zod";

const serverEnvironmentSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /**
   * ADR-035. `demo` is a hosted build that takes no real money and commands no
   * hardware: the sandbox payment provider is allowed although NODE_ENV is
   * production, and no observatory may be in REAL mode. Every other production
   * check holds. Turned off for the real launch.
   */
  DARKVIEW_DEPLOYMENT: z.enum(["production", "demo"]).default("production"),
  /**
   * ADR-074. The one observatory a demo deployment may switch to REAL: an attended
   * hardware test of the real telescope beside the demo. No customer can book it.
   * Unset, a demo commands no hardware at all.
   */
  DARKVIEW_HARDWARE_TEST_OBSERVATORY_ID: z.uuid().optional(),
  // Both schemes are libpq's; Prisma Postgres hands out postgres://.
  DATABASE_URL: z.url().regex(/^postgres(ql)?:\/\//),
  APP_URL: z.url(),
  AUTH_SECRET: z.string().min(32),
  EMAIL_VERIFICATION_WEBHOOK_URL: z.url().optional(),
  EMAIL_VERIFICATION_WEBHOOK_SECRET: z.string().min(32).optional(),
  /**
   * ADR-035. When both are set the verification email is sent through Resend's
   * HTTP API instead of the webhook above. Both or neither. `EMAIL_FROM` is the
   * sender, `address@domain` or `Name <address@domain>`, on a domain Resend has
   * verified.
   */
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().includes("@").optional(),
  /**
   * ADR-048. The OAuth client that lets a customer sign in with Google. Both or
   * neither; unset, `GET /auth/google/start` sends the visitor back to the sign-in
   * page with `error=google` and nothing else is affected. The redirect URI
   * registered with Google is `APP_URL/api/auth/google/callback`.
   */
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * How many proxies sit in front of this app. Decides how far from the right of
   * `X-Forwarded-For` the real client address is. Zero means the header is not
   * trusted at all, which is the only safe default: the left of that header is
   * written by the caller.
   */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(8).default(0),
  /**
   * Signs the sandbox payment provider's callbacks (DV-056). Optional because a
   * deployment with no sandbox has no use for it; the webhook route refuses a
   * SANDBOX callback outright when it is unset rather than accepting one
   * unsigned. Never read in production, where SANDBOX is refused before this.
   */
  PAYMENT_SANDBOX_WEBHOOK_SECRET: z.string().min(32).optional(),
  /**
   * ADR-073. Which provider a new payment is opened with. Unset, SANDBOX wherever
   * the sandbox is allowed and BOG_IPAY everywhere else, so a production
   * deployment never opens a payment it cannot take. BOG_CLIENT_ID and
   * BOG_SECRET_KEY are the merchant's keys from manager.bog.ge; unset, a BOG
   * checkout answers 503 and no order is opened.
   */
  PAYMENT_PROVIDER: z.enum(["SANDBOX", "BOG_IPAY"]).optional(),
  BOG_CLIENT_ID: z.string().min(1).optional(),
  BOG_SECRET_KEY: z.string().min(1).optional(),
  /**
   * Where the API reads live operator telemetry from the realtime service, and the
   * secret it presents there (ADR-017). An origin, not a path. Optional: unset,
   * `GET /admin/observatories/{observatoryId}/state` answers 503 and nothing else is affected.
   */
  REALTIME_INTERNAL_URL: z.url().optional(),
  REALTIME_INTERNAL_SECRET: z.string().min(32).optional(),
  /**
   * Derives gift voucher codes from voucher ids (DV-112). The same value on the
   * realtime service, which writes the code into the email. Optional here: unset,
   * `POST /vouchers` answers 503 and redemption of existing codes is unaffected.
   */
  VOUCHER_CODE_SECRET: z.string().min(32).optional(),
  /**
   * ADR-114. The star registry shared with astroman.ge: its admin-ajax URL and the
   * partner key sent as `X-Registry-Key`. Unset, `POST /stars` and `GET /stars/taken`
   * answer 503 STAR_REGISTRY_UNAVAILABLE and nothing else is affected.
   */
  REGISTRY_URL: z.url().optional(),
  REGISTRY_PARTNER_KEY: z.string().min(1).optional(),
  /**
   * How old a stored forecast hour may be before it is reported UNKNOWN (DV-110).
   * The realtime service refreshes hourly, so the default tolerates two missed
   * fetches. Unknown is never reported as clear, so a smaller value only shows
   * unknown sooner.
   */
  VIEWING_CONDITIONS_MAX_AGE_MINUTES: z.coerce.number().int().min(60).max(1440).default(180),
})
  .refine(
    (environment) => Boolean(environment.RESEND_API_KEY) === Boolean(environment.EMAIL_FROM),
    { message: "RESEND_API_KEY and EMAIL_FROM are set together.", path: ["RESEND_API_KEY"] },
  )
  .refine(
    (environment) =>
      Boolean(environment.GOOGLE_CLIENT_ID) === Boolean(environment.GOOGLE_CLIENT_SECRET),
    {
      message: "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set together.",
      path: ["GOOGLE_CLIENT_ID"],
    },
  );

export type ServerEnvironment = z.infer<typeof serverEnvironmentSchema>;

export function getServerEnvironment(): ServerEnvironment {
  const result = serverEnvironmentSchema.safeParse(process.env);

  if (!result.success) {
    throw new Error(`Invalid server environment: ${z.prettifyError(result.error)}`);
  }

  return result.data;
}
