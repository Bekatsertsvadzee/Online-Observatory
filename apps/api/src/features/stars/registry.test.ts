import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { createHttpStarRegistry, STELAR_OWNER_MARKER } = await import("./registry");

const URL_BASE = "https://astroman.test/wp-admin/admin-ajax.php";
const KEY = "partner-key";

const STAR = {
  code: "AST-ORI-0142",
  hip: "27989",
  ra: "88.7929",
  dec: 7.4071,
  mag: "0.45",
  con: "Ori",
  name: "Nino",
  dedicated_to: "",
  message: "",
  occasion_date: null,
  registered_at: null,
  status: "reserved",
  coords: "RA 5h 55m 10s · Dec +7° 24′ 25″",
  reserved_until: "2026-12-15 14:00:00",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function registryAnswering(...answers: Array<Response | Error>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = answers.shift();
    if (!next) throw new Error("unexpected call");
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    registry: createHttpStarRegistry(
      { url: URL_BASE, key: KEY },
      fetcher as unknown as typeof fetch,
    ),
    calls,
  };
}

const dedication = {
  code: "AST-ORI-0142",
  starName: "Nino",
  dedicatedTo: "Nino, from Gio",
  message: null,
  occasionDate: "2026-12-24",
};

describe("the shared star registry over HTTP (ADR-114)", () => {
  it("reserves a star with the partner key, sending the marker and never the customer", async () => {
    const { registry, calls } = registryAnswering(json(200, { ok: true, star: STAR }));

    expect(await registry.pick(dedication)).toEqual({
      ok: true,
      star: {
        code: "AST-ORI-0142",
        hip: 27989,
        ra: 88.7929,
        dec: 7.4071,
        mag: 0.45,
        con: "Ori",
        coords: STAR.coords,
        status: "reserved",
      },
    });
    const [{ url, init }] = calls;
    expect(url).toBe(`${URL_BASE}?action=starmap_registry_partner&do=pick`);
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "X-Registry-Key": KEY,
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      code: "AST-ORI-0142",
      star_name: "Nino",
      dedicated_to: "Nino, from Gio",
      message: "",
      owner_name: STELAR_OWNER_MARKER,
      occasion_date: "2026-12-24",
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    [409, { ok: false, code: "taken" }, "taken"],
    [404, { ok: false, code: "unknown" }, "not_found"],
    [400, { ok: false, code: "invalid" }, "invalid"],
    [500, { ok: false }, "unavailable"],
    [403, { ok: false }, "unavailable"],
    [200, { ok: true, star: { code: "AST-ORI-0142" } }, "unavailable"],
  ])("answers HTTP %i as %s", async (status, body, reason) => {
    const { registry } = registryAnswering(json(status, body));
    expect(await registry.confirm(dedication)).toEqual({ ok: false, reason });
  });

  it("is unavailable when it cannot be reached", async () => {
    const { registry } = registryAnswering(new Error("timeout"));
    expect(await registry.pick(dedication)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("releases with the code and the name, and reads one star by GET", async () => {
    const { registry, calls } = registryAnswering(
      json(200, { ok: true, star: { ...STAR, status: "available" } }),
      json(200, { ok: true, star: STAR }),
    );
    await registry.release({ code: "AST-ORI-0142", starName: "Nino" });
    await registry.star("AST-ORI-0142");

    expect(calls[0].url).toBe(`${URL_BASE}?action=starmap_registry_partner&do=release`);
    expect(Object.fromEntries(new URLSearchParams(String(calls[0].init.body)))).toEqual({
      code: "AST-ORI-0142",
      star_name: "Nino",
    });
    expect(calls[1].url).toBe(
      `${URL_BASE}?action=starmap_registry_partner&do=star&code=AST-ORI-0142`,
    );
    expect(calls[1].init.method).toBeUndefined();
    expect(calls[1].init.headers).toMatchObject({ "X-Registry-Key": KEY });
  });

  it("reads the public list of registered stars without the key", async () => {
    const { registry, calls } = registryAnswering(
      json(200, {
        ok: true,
        data: {
          stars: [
            { ...STAR, status: undefined, registered_at: "2026-12-04 10:00:00" },
            { code: "AST-UMA-0007", name: null },
            { name: "no code" },
          ],
        },
      }),
    );

    expect(await registry.taken()).toEqual([
      { code: "AST-ORI-0142", name: "Nino", registeredAt: "2026-12-04 10:00:00" },
      { code: "AST-UMA-0007", name: "", registeredAt: null },
    ]);
    expect(calls[0].url).toBe(`${URL_BASE}?action=starmap_registry&do=taken`);
    expect(calls[0].init.headers).toBeUndefined();
  });

  it("has no list when the registry answers with a fault", async () => {
    const { registry } = registryAnswering(json(502, { ok: false }));
    expect(await registry.taken()).toBeNull();
  });
});
