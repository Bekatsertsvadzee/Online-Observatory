import "server-only";

import { getServerEnvironment } from "@/lib/validation/env";

/**
 * ADR-114. The star registry Stelar shares with astroman.ge.
 *
 * astroman.ge's Star Registry holds every star that can be named and says which are
 * taken, so a star sold on either site is never sold on the other. Stelar reaches it
 * through the registry's partner endpoint, keyed by REGISTRY_PARTNER_KEY: reserve one
 * exact star (two hours), release that reservation, confirm a paid name, read one
 * star. The list of registered stars is the registry's public one and needs no key.
 *
 * Nothing about the customer is sent. `owner_name` is the marker "__stelar", which is
 * how the shared table tells a Stelar sale from one made on astroman.ge.
 */

export const STELAR_OWNER_MARKER = "__stelar";

const TIMEOUT_MS = 8_000;

/** What is written on the star: the same fields for a reservation and a confirmation. */
export type StarDedication = {
  code: string;
  starName: string;
  dedicatedTo: string | null;
  message: string | null;
  /** YYYY-MM-DD. */
  occasionDate: string | null;
};

export type RegistryStar = {
  code: string;
  hip: number;
  ra: number;
  dec: number;
  mag: number;
  con: string;
  coords: string;
  status: string;
};

export type RegistryTakenStar = {
  code: string;
  name: string;
  registeredAt: string | null;
};

/**
 * taken: someone else holds or owns the star. not_found: no such code. invalid: the
 * registry refused the fields. unavailable: not reached, or answered with a fault.
 */
export type RegistryRefusal = "taken" | "not_found" | "invalid" | "unavailable";

export type RegistryAnswer =
  { ok: true; star: RegistryStar } | { ok: false; reason: RegistryRefusal };

export interface StarRegistry {
  pick(dedication: StarDedication): Promise<RegistryAnswer>;
  /** Free our reservation. The registry frees it only while the name still matches. */
  release(input: { code: string; starName: string }): Promise<RegistryAnswer>;
  /** Register a paid name. Idempotent; re-reserves a lapsed hold when the star is free. */
  confirm(dedication: StarDedication): Promise<RegistryAnswer>;
  star(code: string): Promise<RegistryAnswer>;
  /** Every registered star, or null when the list could not be read. */
  taken(): Promise<RegistryTakenStar[] | null>;
}

/** The deployment's registry, or null when REGISTRY_URL or REGISTRY_PARTNER_KEY is unset. */
export function starRegistry(): StarRegistry | null {
  const { REGISTRY_URL, REGISTRY_PARTNER_KEY } = getServerEnvironment();
  if (!REGISTRY_URL || !REGISTRY_PARTNER_KEY) return null;
  return createHttpStarRegistry({ url: REGISTRY_URL, key: REGISTRY_PARTNER_KEY });
}

export function createHttpStarRegistry(
  config: { url: string; key: string },
  fetcher: typeof fetch = fetch,
): StarRegistry {
  const endpoint = (query: Record<string, string>) => {
    const url = new URL(config.url);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url.toString();
  };

  async function partner(
    action: "pick" | "release" | "confirm" | "star",
    fields: Record<string, string>,
  ): Promise<RegistryAnswer> {
    let response: Response;
    try {
      response =
        action === "star"
          ? await fetcher(
              endpoint({ action: "starmap_registry_partner", do: action, ...fields }),
              {
                headers: { "X-Registry-Key": config.key },
                signal: AbortSignal.timeout(TIMEOUT_MS),
              },
            )
          : await fetcher(endpoint({ action: "starmap_registry_partner", do: action }), {
              method: "POST",
              headers: {
                "X-Registry-Key": config.key,
                "Content-Type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams(fields).toString(),
              signal: AbortSignal.timeout(TIMEOUT_MS),
            });
    } catch (error) {
      console.error("[registry] not reached", { action, error: String(error) });
      return { ok: false, reason: "unavailable" };
    }

    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (response.status === 409) return { ok: false, reason: "taken" };
    if (response.status === 404) return { ok: false, reason: "not_found" };
    if (response.status === 400) return { ok: false, reason: "invalid" };
    const star = response.ok && body?.ok === true ? toStar(body.star) : null;
    if (!star) {
      console.error("[registry] unusable answer", { action, status: response.status });
      return { ok: false, reason: "unavailable" };
    }
    return { ok: true, star };
  }

  const written = (dedication: StarDedication) => ({
    code: dedication.code,
    star_name: dedication.starName,
    dedicated_to: dedication.dedicatedTo ?? "",
    message: dedication.message ?? "",
    owner_name: STELAR_OWNER_MARKER,
    occasion_date: dedication.occasionDate ?? "",
  });

  return {
    pick: (dedication) => partner("pick", written(dedication)),
    release: ({ code, starName }) => partner("release", { code, star_name: starName }),
    confirm: (dedication) => partner("confirm", written(dedication)),
    star: (code) => partner("star", { code }),
    async taken() {
      try {
        const response = await fetcher(
          endpoint({ action: "starmap_registry", do: "taken" }),
          {
            signal: AbortSignal.timeout(TIMEOUT_MS),
          },
        );
        const body = (await response.json()) as {
          ok?: unknown;
          data?: { stars?: unknown };
        };
        if (!response.ok || body.ok !== true || !Array.isArray(body.data?.stars)) {
          console.error("[registry] taken list unusable", { status: response.status });
          return null;
        }
        // A star with no name is still taken: only a missing code drops an entry.
        return body.data.stars.flatMap((entry: Record<string, unknown>) =>
          typeof entry?.code === "string"
            ? [
                {
                  code: entry.code,
                  name: typeof entry.name === "string" ? entry.name : "",
                  registeredAt:
                    typeof entry.registered_at === "string" ? entry.registered_at : null,
                },
              ]
            : [],
        );
      } catch (error) {
        console.error("[registry] taken list not read", { error: String(error) });
        return null;
      }
    },
  };
}

/** The registry's star, or null when it is missing a field a sale needs. */
function toStar(value: unknown): RegistryStar | null {
  if (!value || typeof value !== "object") return null;
  const star = value as Record<string, unknown>;
  const hip = Number(star.hip);
  const ra = Number(star.ra);
  const dec = Number(star.dec);
  const mag = Number(star.mag);
  if (typeof star.code !== "string" || typeof star.con !== "string") return null;
  if (![hip, ra, dec, mag].every(Number.isFinite) || !Number.isInteger(hip)) return null;
  return {
    code: star.code,
    hip,
    ra,
    dec,
    mag,
    con: star.con,
    coords: typeof star.coords === "string" ? star.coords : "",
    status: typeof star.status === "string" ? star.status : "",
  };
}
