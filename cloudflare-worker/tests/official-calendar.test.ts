import { describe, expect, it, vi } from "vitest";
import {
  loadOfficialCalendar,
  parseOfficialCatalogPageCount,
  validateOfficialCatalogPage
} from "../src/officialCalendar";
import { parseOfficialCatalog } from "../src/opwatchV1";
import { MemoryStateStore } from "../src/state";

const PAGE_1 = `
  <html><head><title>PRODUITS | ONE PIECE CARD GAME</title></head><body>
    <h1>PRODUITS ONE PIECE CARD GAME</h1>
    <article>BOOSTER -LES GUERRIERS LES PLUS PUISSANTS- [OP-17]
      Date de sortie 28 août 2026</article>
    <article>EXTRA BOOSTER [EB-05] Date de sortie Octobre 2026</article>
    <nav>1 / 2</nav>
  </body></html>
`;

const PAGE_2 = `
  <html><head><title>PRODUITS | ONE PIECE CARD GAME</title></head><body>
    <h1>PRODUITS ONE PIECE CARD GAME</h1>
    <article>DECK POUR DÉBUTANT [ST-31] Date de sortie 31 juillet 2026</article>
    <nav>2 / 2</nav>
  </body></html>
`;

describe("calendrier officiel français", () => {
  it("garde le parseur strict sur les dates exactes", () => {
    expect(parseOfficialCatalog(PAGE_1).map((product) => [product.id, product.label, product.releaseDate]))
      .toEqual([[
        "OP-17",
        "BOOSTER -LES GUERRIERS LES PLUS PUISSANTS- [OP-17]",
        "2026-08-28"
      ]]);
  });

  it("n'attribue pas à une référence mensuelle la date exacte d'un accessoire voisin", () => {
    const html = `
      <article>EXTRA BOOSTER [EB-05] Date de sortie Octobre 2026</article>
      <article>OFFICIAL CARD SLEEVES 16 Date de sortie 28 août 2026</article>
    `;
    expect(parseOfficialCatalog(html)).toEqual([]);
  });

  it("attribue la date Bandai à chaque code d'une référence composite", async () => {
    const composite = `
      <html><head><title>PRODUITS | ONE PIECE CARD GAME</title></head><body>
        <h1>PRODUITS ONE PIECE CARD GAME</h1>
        <article>BOOSTER -AVENTURE SUR L'ÎLE DE DIEU- [OP15-EB04]
          Date de sortie 3 avril 2026</article>
        <nav>1 / 1</nav>
      </body></html>
    `;
    const calendar = await loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      now: new Date("2026-03-01T12:00:00.000Z"),
      daysBefore: 120,
      daysAfter: 30,
      fetcher: vi.fn(async () => new Response(composite, { status: 200 })) as typeof fetch
    });

    expect(calendar.catalogProducts
      .map((product) => `${product.id}:${product.releaseDate}`)
      .sort()).toEqual(["EB-04:2026-04-03", "OP-15:2026-04-03"]);
    expect(calendar.activeProducts.map((product) => product.id).sort()).toEqual(["EB-04", "OP-15"]);
  });

  it("refuse deux dates exactes contradictoires pour une même référence", () => {
    expect(() => parseOfficialCatalog(`
      <article>BOOSTER -TEST- [OP-17] Date de sortie 28 août 2026</article>
      <article>BOOSTER -TEST- [OP-17] Date de sortie 29 août 2026</article>
    `)).toThrow(/dates officielles contradictoires.*OP-17/i);
  });

  it("détermine le nombre de pages sans dépasser la limite de sûreté", () => {
    expect(parseOfficialCatalogPageCount(PAGE_1)).toBe(2);
    expect(() => parseOfficialCatalogPageCount(PAGE_1.replace("1 / 2", "1 / 99")))
      .toThrow(/pagination officielle invalide/i);
  });

  it("charge toutes les pages et active un mois seul au premier du mois", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      return new Response(url.searchParams.get("page") === "2" ? PAGE_2 : PAGE_1, { status: 200 });
    }) as typeof fetch;

    const calendar = await loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      now: new Date("2026-08-09T12:00:00.000Z"),
      daysBefore: 120,
      daysAfter: 30,
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(calendar.sourcePages).toBe(2);
    expect(calendar.catalogProducts.map((product) => product.id)).toEqual(["ST-31", "OP-17", "EB-05"]);
    expect(calendar.catalogProducts.map((product) => product.label)).toEqual([
      "DECK POUR DÉBUTANT [ST-31]",
      "BOOSTER -LES GUERRIERS LES PLUS PUISSANTS- [OP-17]",
      "EB-05"
    ]);
    expect(calendar.catalogProducts.find((product) => product.id === "EB-05")).toMatchObject({
      releaseDate: "2026-10-01",
      releaseDatePrecision: "month_assumed_first"
    });
    expect(calendar.activeProducts.map((product) => product.id)).toEqual(["ST-31", "OP-17", "EB-05"]);
    expect(calendar.activeProducts.every((product) => product.watchWindow.active)).toBe(true);
  });

  it("réessaie une seule fois une panne HTTP transitoire de la source officielle", async () => {
    const validSinglePage = PAGE_1.replace("1 / 2", "1 / 1");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response("service unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(validSinglePage, { status: 200 })) as typeof fetch;

    const calendar = await loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      now: new Date("2026-08-09T12:00:00.000Z"),
      daysBefore: 120,
      daysAfter: 30,
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(calendar.catalogProducts.map((product) => product.id)).toEqual(["OP-17", "EB-05"]);
  });

  it("ne réessaie pas une page de challenge : aucune tentative de contournement", async () => {
    const challenge = `
      <html><head><title>Just a moment...</title></head><body>
        ONE PIECE CARD GAME PRODUITS OP-17
      </body></html>
    `;
    const fetcher = vi.fn(async () => new Response(challenge, { status: 200 })) as typeof fetch;

    await expect(loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      daysBefore: 120,
      daysAfter: 30,
      fetcher
    })).rejects.toThrow(/challenge/i);

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("réutilise le cache 15 minutes sans requête ni nouvelle écriture", async () => {
    const store = new MemoryStateStore({ writable: true });
    const fetcher = vi.fn(async () => new Response(PAGE_1.replace("1 / 2", "1 / 1"), { status: 200 })) as typeof fetch;
    const first = await loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      now: new Date("2026-08-09T12:00:00.000Z"),
      daysBefore: 120,
      daysAfter: 30,
      stateStore: store,
      fetcher
    });
    const second = await loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      now: new Date("2026-08-09T12:05:00.000Z"),
      daysBefore: 120,
      daysAfter: 30,
      stateStore: store,
      fetcher
    });

    expect(first.cache).toBe("miss");
    expect(second.cache).toBe("hit");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("continue les veilles avec le dernier catalogue vérifié si Bandai tombe", async () => {
    const store = new MemoryStateStore({ writable: true });
    const valid = PAGE_1.replace("1 / 2", "1 / 1");
    const firstFetcher = vi.fn(async () => new Response(valid, { status: 200 })) as typeof fetch;
    const first = await loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      now: new Date("2026-08-09T12:00:00.000Z"),
      daysBefore: 120,
      daysAfter: 30,
      stateStore: store,
      fetcher: firstFetcher
    });
    const failingFetcher = vi.fn(async () => new Response("service unavailable", { status: 503 })) as typeof fetch;
    const stale = await loadOfficialCalendar({
      sourceUrl: "https://fr.onepiece-cardgame.com/products/",
      now: new Date("2026-08-09T12:16:00.000Z"),
      daysBefore: 120,
      daysAfter: 30,
      stateStore: store,
      fetcher: failingFetcher
    });

    expect(first.cache).toBe("miss");
    expect(stale.cache).toBe("stale");
    expect(stale.cacheAgeMs).toBe(16 * 60_000);
    expect(stale.fetchedAt).toBe(first.fetchedAt);
    expect(stale.activeProducts.map((product) => product.id)).toEqual(first.activeProducts.map((product) => product.id));
    expect(stale.warning).toMatch(/Bandai.*HTTP 503/i);
    expect(failingFetcher).toHaveBeenCalledTimes(2);
  });

  it("rejette une page de challenge HTTP 200", () => {
    expect(() => validateOfficialCatalogPage(`
      <html><head><title>Just a moment...</title></head><body>
        ONE PIECE CARD GAME PRODUITS OP-17
      </body></html>
    `)).toThrow(/challenge/i);
  });

  it("refuse toute source non officielle", async () => {
    await expect(loadOfficialCalendar({
      sourceUrl: "https://example.test/products/",
      daysBefore: 120,
      daysAfter: 30
    })).rejects.toThrow(/site officiel français/i);
  });
});

it("utilise la copie officielle récente sans appeler Bandai à chaque tick", async () => {
  const now = new Date();
  const published = {
    source: "https://fr.onepiece-cardgame.com/products/",
    fetchedAt: new Date(now.getTime() - 20 * 60_000).toISOString(),
    sourcePages: 1,
    catalogProducts: [{ id: "OP-25", family: "OP", label: "OP-25", releaseDate: "2028-01-01", aliases: ["OP-25"] }]
  };
  const fetcher = vi.fn(async () => Response.json(published));
  const options = { sourceUrl: published.source, now, daysBefore: 120, daysAfter: 30,
    stateStore: new MemoryStateStore(), usePublishedCalendar: true, fetcher };
  const first = await loadOfficialCalendar(options);
  expect(first.activeProducts.map(p => p.id)).toEqual(["OP-25"]);
  expect(first.fetchedAt).toBe(published.fetchedAt);
  await loadOfficialCalendar({ ...options, now: new Date(now.getTime() + 60_000) });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
