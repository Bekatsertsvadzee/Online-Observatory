import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const appDirectory = path.resolve(import.meta.dirname, "../../app");
const adminDirectory = path.join(appDirectory, "admin");

/**
 * A route's source without its comments. Every check below asks what the code calls,
 * and a comment that merely names a guard must not satisfy it (security review
 * 2026-11-07, SR-15). Good enough for these files: no route holds `//` or `/*` inside
 * a string literal that a guard name could hide behind.
 */
function code(file: string): string {
  return stripComments(readFileSync(file, "utf8"));
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Whether a route exports a handler for a method that changes state, in any form. */
const MUTATING_EXPORT = /export\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH|DELETE)\b/;

function routeFilesUnder(directory: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return [];
  }

  return entries.flatMap((entry) => {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) return routeFilesUnder(full);
    return entry === "route.ts" ? [full] : [];
  });
}

/**
 * DV-051 acceptance criterion 2: every `/admin/*` route rejects a USER with 403.
 *
 * The contract declares ten admin operations; DV-063 builds them. Rather than
 * assert the criterion once against today's routes and let tomorrow's slip past,
 * this walks the route tree and fails if any admin route omits the operator
 * guard. It is a standing invariant, not a snapshot.
 *
 * Today the admin tree is empty, so this asserts nothing about behaviour -- it
 * exists so that the first admin route added cannot land unguarded.
 */
/**
 * Routes called by another server, not a browser, and authenticated by a
 * signature over the exact request body rather than by a session cookie.
 *
 * No cookie is attached, so there is no session to require and no cross-site
 * request for an Origin check to catch: the browser is not the caller. What
 * stands in for both is the signature, and the test below holds each of these
 * to verifying one. A route added here without that is a route anyone can call.
 *
 *   payments/webhook   the payment provider's callback (DV-056)
 */
const SIGNED_SERVER_TO_SERVER = new Set(["payments/webhook/route.ts"]);

/**
 * ADR-073: Bank of Georgia's callback. Called by the bank's server, with no session
 * and no signature this API checks. Its body is never believed: it only names an
 * order, and the payment is settled from the receipt this API reads back from the
 * bank over an authenticated call. The test below holds it to that.
 */
const RECEIPT_VERIFIED_SERVER_TO_SERVER = new Set(["payments/bog/callback/route.ts"]);

/**
 * ADR-073, gateway v1.3.0: where the bank sends the payer back. A GET navigation
 * from the bank's page, which may come without the session (the payer finished in
 * the bank's app). It changes nothing a caller says: it only reads the bank's own
 * receipt, and redirects to the purchase's page, which asks for sign-in itself.
 * The test below holds it to that.
 */
const BANK_RETURN = new Set(["payments/[paymentId]/return/route.ts"]);

/**
 * Routes that issue a session, so there is none yet to require (ADR-016), and the
 * reset request, made by somebody who cannot sign in (ADR-040). They are still
 * mutations a cross-site form could send, so each must refuse a foreign Origin
 * itself -- the test below holds them to `crossOriginRefusal`.
 */
const SESSION_ISSUING = new Set([
  "auth/sign-in/route.ts",
  "auth/register/route.ts",
  "auth/verify-email/route.ts",
  "auth/password-reset/route.ts",
  "auth/password-reset/confirm/route.ts",
]);

/**
 * ADR-061: the native client's sign-in. It issues a session with no Origin check,
 * which is safe only because it sets no cookie: a cross-site form cannot sign anybody
 * in through it, and the bearer token it answers is unreadable to another site's page.
 * The test below holds it to setting no cookie.
 */
const NATIVE_SESSION_ISSUING = new Set(["auth/native-sign-in/route.ts"]);

/**
 * ADR-048: the two legs of a Google sign-in. GET navigations a browser follows, so
 * they carry no Origin to check; the callback is held to the state cookie the
 * start set instead, and nothing changes until it matches. They issue a session
 * too, but through a redirect rather than a JSON answer.
 */
const GOOGLE_NAVIGATIONS = new Set([
  "auth/google/start/route.ts",
  "auth/google/callback/route.ts",
]);

describe("every admin route is behind the operator guard", () => {
  const adminRoutes = routeFilesUnder(adminDirectory);

  it.runIf(adminRoutes.length > 0).each(adminRoutes)(
    "%s calls requireOperator",
    (routeFile) => {
      expect(code(routeFile)).toContain("requireOperator");
    },
  );

  it("finds no unguarded admin route", () => {
    const unguarded = adminRoutes.filter(
      (routeFile) => !code(routeFile).includes("requireOperator"),
    );
    expect(unguarded).toEqual([]);
  });

  it("guards every route outside the public allow-list", () => {
    // Routes that are deliberately reachable without a session. Anything added to
    // the app tree that is not here and not under /admin must call a guard of its
    // own -- this list is the record of that decision, and the assertion below is
    // what makes it a decision rather than an oversight.
    //
    //   health   liveness only; reports nothing about the observatory
    //   targets  public by contract (security: []) -- choosing what to look at
    //            does not require an account, and the catalogue is not secret
    //   slots    public by contract (security: []) -- someone deciding whether
    //            to book should not have to sign up to see what is available.
    //            Reserving one is POST /bookings, which is not public.
    //   observatories
    //            public by contract (security: []) -- choosing a telescope is the
    //            step before choosing a slot (ADR-015), and GET /slots cannot be
    //            called without an id from here. It carries no coordinates, no
    //            owner and no device identity; a test holds it to that. Its
    //            `{observatoryId}/state` is the status chip (ADR-019): mode, link,
    //            weather and whether a mission is running; no device, no address
    //            and no telemetry. Its `{observatoryId}/horizon` (Phase 6.2) gives the
    //            site only to a tenth of a degree, about ten kilometres, for drawing
    //            the sky -- the same coarseness forecasts leave with (coarseSite).
    //   gallery  public by contract (security: []) -- a capture its owner shared
    //            (clients ADR-065): REAL and GALLERY only, never the owner, the
    //            mission or the price; everything else is one 404.
    //   tonight  public by contract (security: []) -- the session its owner opened to
    //            anyone (clients ADR-066): target, state and end, never a person.
    const publicRoutes = new Set([
      "health",
      "targets",
      "slots",
      "observatories",
      "gallery",
      "tonight",
    ]);
    // One file, not a segment: GET /loyalty beside it needs a session.
    //   loyalty/scheme  public by contract (security: []) -- the club's published
    //            rates and tiers, the same terms a public page prints (DV-090).
    // Two price lists. Both are read before somebody has an account, and the
    // contract marks each `security: []`.
    //   card-draws/odds  public by contract (security: []) -- the card draw's odds
    //            and rules, which the Terms publish (ADR-060). The deal and the pick
    //            beside it need a session.
    //   stars/taken  public by contract (security: []) -- the shared star registry's
    //            own public list of registered stars: code, name, date (ADR-114).
    //            Buying a name beside it needs a session.
    const publicFiles = new Set([
      "card-draws/odds/route.ts",
      "loyalty/scheme/route.ts",
      "stars/taken/route.ts",
      "subscription/plans/route.ts",
    ]);

    const unguarded = routeFilesUnder(appDirectory)
      .filter((file) => {
        const relative = path.relative(appDirectory, file);
        const segment = relative.split(path.sep)[0];
        return (
          segment !== "admin" &&
          !publicRoutes.has(segment) &&
          !publicFiles.has(relative) &&
          !SIGNED_SERVER_TO_SERVER.has(relative) &&
          !RECEIPT_VERIFIED_SERVER_TO_SERVER.has(relative) &&
          !BANK_RETURN.has(relative) &&
          !SESSION_ISSUING.has(relative) &&
          !NATIVE_SESSION_ISSUING.has(relative) &&
          !GOOGLE_NAVIGATIONS.has(relative)
        );
      })
      .filter((file) => {
        const source = code(file);
        return (
          !source.includes("requireApiSession") &&
          !source.includes("requireApiMutation") &&
          !source.includes("requireOperator")
        );
      })
      .map((file) => path.relative(appDirectory, file));

    expect(unguarded).toEqual([]);
  });

  it("verifies a signature on every route that a provider calls", () => {
    // The exemption above is only as safe as this: a route with no session must
    // authenticate its caller some other way, and for a server-to-server callback
    // that way is a signature over the exact body.
    for (const relative of SIGNED_SERVER_TO_SERVER) {
      const source = readFileSync(path.join(appDirectory, relative), "utf8");
      expect(source, relative).toMatch(/verifySignature\(rawBody, signature\)/);
      expect(source, relative).toMatch(/await request\.text\(\)/);
    }
  });

  it("settles a bank callback only from the receipt the bank is asked for", () => {
    for (const relative of RECEIPT_VERIFIED_SERVER_TO_SERVER) {
      const source = readFileSync(path.join(appDirectory, relative), "utf8");
      expect(source, relative).toContain("receiveBogCallback(await request.text()");
    }
    const handler = readFileSync(
      path.resolve(import.meta.dirname, "../../features/payments/bog-checkout.ts"),
      "utf8",
    );
    const callback = handler.slice(handler.indexOf("export async function receiveBogCallback"));
    const read = callback.indexOf("fetchBogReceipt(");
    const settle = callback.indexOf("settlePayment(");
    expect(read).toBeGreaterThan(0);
    expect(settle).toBeGreaterThan(read);
    expect(callback.slice(settle)).toMatch(/^settlePayment\(\{ provider: "BOG_IPAY", outcome, now \}\)/);
    expect(callback).toContain("outcomeFromBogReceipt(payment.id, orderId, receipt)");
  });

  it("settles a bank return only from the receipt the bank is asked for", () => {
    for (const relative of BANK_RETURN) {
      const source = readFileSync(path.join(appDirectory, relative), "utf8");
      expect(source, relative).not.toMatch(/export async function (POST|PUT|PATCH|DELETE)/);
      expect(source, relative).toContain("returnFromBog(path.data.paymentId, new Date())");
    }
    const handler = readFileSync(
      path.resolve(import.meta.dirname, "../../features/payments/bog-checkout.ts"),
      "utf8",
    );
    const start = handler.indexOf("export async function returnFromBog");
    const back = handler.slice(start, handler.indexOf("export type BogCallbackResult"));
    const read = back.indexOf("fetchBogReceipt(");
    const settle = back.indexOf("settlePayment(");
    expect(read).toBeGreaterThan(0);
    expect(settle).toBeGreaterThan(read);
    expect(back).toContain("outcomeFromBogReceipt(paymentId, row.providerRef, receipt)");
  });

  it("puts every mutating route behind the same-origin guard", () => {
    // A session cookie is attached by the browser to a cross-site POST as readily
    // as to a first-party one. requireApiSession alone therefore proves who the
    // caller is but not that they meant to call: a mutating route needs
    // requireApiMutation, which checks Origin first.
    const mutating = routeFilesUnder(appDirectory).filter((file) =>
      MUTATING_EXPORT.test(code(file)),
    );

    // requireOperatorMutation is requireApiMutation plus a role check -- asserted
    // below, so accepting it here does not widen what this test permits.
    const withoutOriginCheck = mutating
      .filter((file) => {
        const source = code(file);
        return (
          !source.includes("requireApiMutation") &&
          !source.includes("requireOperatorMutation")
        );
      })
      .map((file) => path.relative(appDirectory, file))
      .filter(
        (relative) =>
          !SIGNED_SERVER_TO_SERVER.has(relative) &&
          !RECEIPT_VERIFIED_SERVER_TO_SERVER.has(relative) &&
          !BANK_RETURN.has(relative) &&
          !SESSION_ISSUING.has(relative) &&
          !NATIVE_SESSION_ISSUING.has(relative),
      );

    expect(withoutOriginCheck).toEqual([]);
  });

  it("refuses a foreign Origin first on every route that issues a session", () => {
    for (const relative of SESSION_ISSUING) {
      const source = readFileSync(path.join(appDirectory, relative), "utf8");
      const handler = source.slice(source.indexOf("export async function POST"));
      expect(handler, relative).toMatch(
        /^export async function POST\(request: Request\) \{\n\s+const refusal = await crossOriginRefusal\(\);\n\s+if \(refusal\) return refusal;/,
      );
    }
  });

  it("lets the native sign-in skip the Origin check only by setting no cookie", () => {
    for (const relative of NATIVE_SESSION_ISSUING) {
      const source = readFileSync(path.join(appDirectory, relative), "utf8");
      expect(source, relative).toContain("signInNative(");
      expect(source, relative).not.toMatch(/createSession\(|cookies\(|set-cookie/i);
    }
  });

  it("puts every mutating admin route behind the operator mutation guard", () => {
    // requireOperator plus requireApiMutation would pass the two checks above one
    // half each; an admin state change needs both in one guard.
    const missing = routeFilesUnder(adminDirectory)
      .filter((file) => MUTATING_EXPORT.test(code(file)))
      .filter((file) => !code(file).includes("requireOperatorMutation("))
      .map((file) => path.relative(appDirectory, file));
    expect(missing).toEqual([]);
  });

  it("reads guards from code, not from comments", () => {
    expect(stripComments("// requireOperator()\n/* requireApiMutation */\nconst x = 1;").trim()).toBe(
      "const x = 1;",
    );
    expect(stripComments('const url = "https://example";')).toContain("https://example");
  });

  it("builds the operator mutation guard on the same-origin guard", () => {
    const guardSource = readFileSync(
      path.resolve(import.meta.dirname, "api-guard.ts"),
      "utf8",
    );
    const body = guardSource.slice(
      guardSource.indexOf("export async function requireOperatorMutation"),
    );

    // Whatever else it does, the first thing it does is the origin check.
    expect(body).toContain("const guard = await requireApiMutation();");
  });
});
