# ADR-114 — Name a Star in the Registry Shared with astroman.ge

- **Date:** 2026-12-08
- **Status:** PROPOSED (awaiting the maintainer's review)
- **Decided by:** project maintainer
- **Relates to:** DV-112 (gift vouchers, whose purchase this copies), ADR-073 (Bank of
  Georgia), ADR-044 (deleting an account), ADR-062 (the outbox through Resend)
- **Numbering:** the next number after the clients' ADR-113, so the shared sequence does
  not collide when the two repositories merge.

## Context

astroman.ge sells "name a star" through its Star Registry: about 36,000 Hipparcos stars,
each with a code `AST-<CON>-<NNNN>`, each `available`, `reserved` or `registered`. Stelar
is to sell the same product. Two registries would sell one star twice, so Stelar sells on
astroman.ge's registry, through a key-gated partner endpoint astroman.ge added for it.

## Decision

1. **The registry is the authority.** It decides which star is whose. Stelar never keeps a
   catalogue of its own: a star is reserved there before Stelar writes anything, and
   registered there once it is paid for. The partner endpoint (`REGISTRY_URL`,
   `X-Registry-Key: REGISTRY_PARTNER_KEY`) offers `pick` (reserve one exact star for two
   hours), `release`, `confirm` (idempotent; re-reserves a lapsed hold while the star is
   still free) and `star`. The list of registered stars is the registry's public one,
   served as `GET /stars/taken` and kept in the API process for 60 seconds. Every call has
   an 8-second timeout. Unset, both routes answer 503 `STAR_REGISTRY_UNAVAILABLE`.
2. **Nothing about the customer goes to the registry.** It receives the star's code and
   what is written on it (name, dedication, message, occasion date) — the certificate,
   which the registry publishes. `owner_name` is the marker `__stelar`, which tells a
   Stelar sale from an astroman.ge one in the shared table.
3. **Price, server-authoritative.** 49.00 GEL for a name and its certificate (no print);
   10.00 GEL more for a star brighter than magnitude 6.5 (`mag < 6.5`), so 59.00 GEL. The
   magnitude is the registry's, read when the star is reserved.
4. **The purchase copies the gift voucher's.** `POST /stars`: the same session, Origin and
   rate-limit guards (ten an hour per account); reserve the exact star; one transaction
   writes the `STAR_NAME` payment, the `StarName` row (`PENDING_PAYMENT`, the star's
   catalogue values copied from the registry so the certificate never needs it) and a
   `STAR_NAME_ORDERED` audit row. If that transaction fails the reservation is released.
   The bank's page stays open for an hour, as for a gift; the payer returns to
   `/{locale}/stars/{id}`, with `?payment=pending|declined|expired&code=` as on the gift's
   page. 409 `STAR_TAKEN`, 404 `STAR_NOT_FOUND` and 503 `STAR_REGISTRY_UNAVAILABLE` are the
   registry's answers.
5. **Statuses.** `PENDING_PAYMENT` while the star is reserved and the payment open, and
   until the registry has confirmed a paid name. `REGISTERED` when it has: `registeredAt`
   is set and the buyer is emailed (`STAR_REGISTERED`). `CANCELLED` when the payment fails;
   the reservation is released, best effort, after the commit (an unreleased one lapses in
   two hours). `NEEDS_ATTENTION` when the payment was captured and the registry did not
   register the name — the star went to someone else after the hold lapsed, or the registry
   could not be reached. The row carries a `failureNote`, a `STAR_NAME_NEEDS_ATTENTION`
   audit row is written and the customer is not emailed. An operator settles it: confirms
   the same star again once the registry is back, or agrees another star with the
   customer, or refunds in manager.bog.ge (ADR-073 §4) and marks it `CANCELLED`. There is
   no admin route for this yet.
6. **The registry is called outside every transaction.** Settlement captures the payment
   inside `settlePayment`'s transaction, as a gift's does (and earns loyalty points), and
   tells the registry only after it has committed. A repeated settlement — the bank's
   callback and the payer's return both arrive — finds the payment already captured and,
   if the name is still `PENDING_PAYMENT` (the first run stopped before the registry
   answered), confirms it again. Each write after the registry's answer is conditional on
   the status it expects and the email has a dedupe key, so two runs at once register once
   and email once.
7. **Deleting an account** (ADR-044) is refused while a star name is `PENDING_PAYMENT` or
   `NEEDS_ATTENTION` (blocker `STAR_NAME`), as for an unsettled gift. Otherwise the rows
   stay for accounting with `dedicatedTo` and `message` cleared; the registry keeps the
   name as it was sold, which is the product and was public from the day it was bought.

## Consequences

- A star sold on either site cannot be sold on the other while both use the registry.
- A Stelar sale depends on astroman.ge being up at purchase time; a payment captured while
  it is down becomes `NEEDS_ATTENTION` rather than lost.
- The contract gains `GET /stars` (`listMyStarNames`), `POST /stars` (`purchaseStarName`),
  `GET /stars/taken` (`listTakenStars`), the schemas `StarNameStatus`, `StarName`,
  `StarNameList`, `StarNameWithPaymentIntent`, `CreateStarNameRequest`, `TakenStar`,
  `TakenStarList`, the error codes `STAR_TAKEN`, `STAR_NOT_FOUND`,
  `STAR_REGISTRY_UNAVAILABLE` and the deletion blocker `STAR_NAME`.
