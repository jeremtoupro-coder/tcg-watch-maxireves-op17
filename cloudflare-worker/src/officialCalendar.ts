import deploymentCalendar from "../config/deployment-calendar.json";
import { stripHtml } from "./matching";
import {
  mergeOfficialCalendarProduct,
  parseOfficialCatalogWithMonthFallback,
  type OfficialCalendarProduct
} from "./officialMonthFallback";
import { computeOfficialWatchWindow, type OfficialWatchWindow } from "./officialWatchPolicy";
import type { StateStore } from "./state";

const CACHE_KEY = "official-calendar:fr:v1";
const CACHE_MAX_AGE_MS = 15 * 60 * 1000;
const MAX_PAGES = 20;
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_FETCH_ATTEMPTS = 2;
const TRANSIENT_RETRY_DELAY_MS = 750;

export interface OfficialCalendarSnapshot {
  source: string;
  fetchedAt: string;
  sourcePages: number;
  catalogProducts: OfficialCalendarProduct[];
  activeProducts: Array<OfficialCalendarProduct & {
    watchWindow: OfficialWatchWindow;
  }>;
  cache: "hit" | "miss" | "stale";
  cacheAgeMs: number;
  /** Erreur du dernier rafraîchissement lorsque le dernier catalogue vérifié sert de filet. */
  warning?: string;
}

interface CalendarOptions {
  sourceUrl: string;
  now?: Date;
  /** Compatibilité de configuration V1 : la borne de début n'est plus utilisée. */
  daysBefore: number;
  /** Compatibilité de configuration V1 : la fin réelle est désormais +1 mois calendaire. */
  daysAfter: number;
  stateStore?: StateStore;
  fetcher?: typeof fetch;
  usePublishedCalendar?: boolean;
}

interface CachedCalendar {
  source: string;
  fetchedAt: string;
  sourcePages: number;
  catalogProducts: OfficialCalendarProduct[];
  checkedAt?: number;
  retryAfter?: number;
  refreshWarning?: string;
}

function challengeReason(html: string): string | undefined {
  const title = stripHtml(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const prefix = stripHtml(html.slice(0, 50_000)).slice(0, 2_000);
  if (/just a moment|performing security verification/i.test(`${title} ${prefix}`)) {
    return "challenge Cloudflare";
  }
  if (/robot check|verify (?:you are|that you are) human|captcha/i.test(`${title} ${prefix}`)) {
    return "challenge humain/CAPTCHA";
  }
  return undefined;
}

export function parseOfficialCatalogPageCount(html: string): number {
  const text = stripHtml(html);
  const match = text.match(/\b\d+\s*\/\s*(\d{1,2})\b/);
  if (!match) return 1;
  const pages = Number(match[1]);
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_PAGES) {
    throw new Error(`Pagination officielle invalide: ${match[1]}`);
  }
  return pages;
}

export function validateOfficialCatalogPage(html: string): void {
  const challenge = challengeReason(html);
  if (challenge) throw new Error(`Source calendrier invalide: ${challenge}`);

  const text = stripHtml(html);
  if (!/ONE PIECE CARD GAME/i.test(text) || !/\bPRODUITS?\b|\bPRODUCTS?\b/i.test(text)) {
    throw new Error("Source calendrier invalide: marqueurs officiels absents");
  }

  // Les familles déjà connues restent acceptées dans leurs écritures usuelles.
  // Une famille future n'est reconnue ici que si Bandai l'affiche sous la forme
  // bracketée [ABC-01], ce qui garde la validation du catalogue fail-closed.
  const hasKnownProductCode = /\b(OP|EB|PRB|ST|DP|TS)[-\s]?\d{1,2}\b/i.test(text);
  const hasConstrainedFutureCode = /\[[A-Z]{2,4}-\d{1,2}\]/i.test(text);
  if (!hasKnownProductCode && !hasConstrainedFutureCode) {
    throw new Error("Source calendrier invalide: aucune référence produit reconnue");
  }
}

function buildSnapshot(
  cached: CachedCalendar,
  now: Date,
  cache: "hit" | "miss" | "stale",
  warning?: string
): OfficialCalendarSnapshot {
  const activeProducts = cached.catalogProducts.flatMap((product) => {
    const watchWindow = computeOfficialWatchWindow(product.releaseDate, now);
    return watchWindow.active ? [{ ...product, watchWindow }] : [];
  });
  return {
    source: cached.source,
    fetchedAt: cached.fetchedAt,
    sourcePages: cached.sourcePages,
    catalogProducts: cached.catalogProducts,
    activeProducts,
    cache,
    cacheAgeMs: Math.max(0, now.getTime() - Date.parse(cached.fetchedAt)),
    ...(warning ? { warning } : {})
  };
}

function calendarWarning(error: unknown): string {
  const detail = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 900);
  return `Rafraîchissement Bandai en échec ; dernier catalogue vérifié conservé${detail ? ` : ${detail}` : "."}`;
}

function parseCachedCalendar(raw?: string): CachedCalendar | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedCalendar>;
    if (
      typeof parsed.source !== "string" ||
      typeof parsed.fetchedAt !== "string" ||
      !Number.isFinite(Date.parse(parsed.fetchedAt)) ||
      !Number.isInteger(parsed.sourcePages) ||
      !Array.isArray(parsed.catalogProducts) ||
      parsed.catalogProducts.length === 0
    ) {
      return undefined;
    }
    return parsed as CachedCalendar;
  } catch {
    return undefined;
  }
}

function isTransientCalendarError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError" || error.name === "TypeError") return true;
  return /Calendrier officiel HTTP (?:408|425|429|5\d\d)\b/.test(error.message) ||
    /operation was aborted|network|fetch failed|connection reset|timed out/i.test(error.message);
}

async function fetchPageOnce(fetcher: typeof fetch, url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "OPWatch/1.0 (+read-only official French release calendar)",
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
        "Accept-Language": "fr-FR,fr;q=0.9"
      }
    });
    if (!response.ok) throw new Error(`Calendrier officiel HTTP ${response.status}`);
    const finalUrl = new URL(response.url || url);
    if (finalUrl.hostname !== "fr.onepiece-cardgame.com") {
      throw new Error(`Redirection calendrier inattendue vers ${finalUrl.hostname}`);
    }
    const html = await response.text();
    validateOfficialCatalogPage(html);
    return html;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchPage(fetcher: typeof fetch, url: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt += 1) {
    try {
      return await fetchPageOnce(fetcher, url);
    } catch (error) {
      lastError = error;
      if (!isTransientCalendarError(error) || attempt === MAX_FETCH_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function loadOfficialCalendar(options: CalendarOptions): Promise<OfficialCalendarSnapshot> {
  const now = options.now ?? new Date();
  const source = new URL(options.sourceUrl);
  if (source.protocol !== "https:" || source.hostname !== "fr.onepiece-cardgame.com") {
    throw new Error("La source calendrier doit être le site officiel français en HTTPS.");
  }

  const cached = parseCachedCalendar(await options.stateStore?.getMetadata(CACHE_KEY));
  if (cached) {
    if (cached.retryAfter && now.getTime() < cached.retryAfter) {
      return buildSnapshot(cached, now, "stale", cached.refreshWarning);
    }
    const cachedAt = Date.parse(cached.fetchedAt);
    if (Number.isFinite(cachedAt) && now.getTime() - (cached.checkedAt ?? cachedAt) < CACHE_MAX_AGE_MS) {
      return buildSnapshot(cached, now, "hit");
    }
  }

  // The publisher validates all official pages with this same parser before
  // replacing the snapshot. Its timestamp always belongs to the source fetch.
  if (options.usePublishedCalendar) {
    const bundled = parseCachedCalendar(JSON.stringify(deploymentCalendar));
    const bundledAge = Date.now() - Date.parse(bundled?.fetchedAt ?? "");
    if (bundled?.source === source.href && bundledAge >= 0 && bundledAge < CACHE_MAX_AGE_MS &&
        (!cached || Date.parse(bundled.fetchedAt) >= Date.parse(cached.fetchedAt))) {
      if (options.stateStore?.writable && bundled.fetchedAt !== cached?.fetchedAt) {
        await options.stateStore.putMetadata(CACHE_KEY, JSON.stringify(bundled));
      }
      return buildSnapshot(bundled, now, "hit");
    }
    try {
      const response = await (options.fetcher ?? fetch)(
        "https://raw.githubusercontent.com/jeremtoupro-coder/tcg-watch-maxireves-op17/op-watch-calendar-data/official-calendar.json",
        { signal: AbortSignal.timeout(4000), redirect: "error" }
      );
      if (response.ok) {
        const published = parseCachedCalendar(await response.text());
        const age = Date.now() - Date.parse(published?.fetchedAt ?? "");
        if (published?.source === source.href && age >= 0 && age < 2 * 60 * 60_000 &&
            (!cached || Date.parse(published.fetchedAt) >= Date.parse(cached.fetchedAt))) {
          const snapshot = buildSnapshot(published, now, "hit");
          if (options.stateStore?.writable) {
            await options.stateStore.putMetadata(CACHE_KEY, JSON.stringify({
              ...published, checkedAt: now.getTime()
            }));
          }
          return snapshot;
        }
      }
    } catch {
      // The direct official source remains available if publication is delayed.
    }
  }

  try {
    const fetcher = options.fetcher ?? fetch;
    const firstHtml = await fetchPage(fetcher, source.toString());
    const sourcePages = parseOfficialCatalogPageCount(firstHtml);
    const htmlPages = [firstHtml];

    for (let page = 2; page <= sourcePages; page += 3) {
      const batch: Promise<string>[] = [];
      for (let offset = 0; offset < 3 && page + offset <= sourcePages; offset += 1) {
        const pageUrl = new URL(source);
        pageUrl.searchParams.set("page", String(page + offset));
        batch.push(fetchPage(fetcher, pageUrl.toString()));
      }
      htmlPages.push(...await Promise.all(batch));
    }

    const productsById = new Map<string, OfficialCalendarProduct>();
    for (const html of htmlPages) {
      for (const product of parseOfficialCatalogWithMonthFallback(html)) {
        productsById.set(
          product.id,
          mergeOfficialCalendarProduct(productsById.get(product.id), product)
        );
      }
    }
    const catalogProducts = [...productsById.values()]
      .sort((left, right) => left.releaseDate.localeCompare(right.releaseDate));
    if (catalogProducts.length === 0) {
      throw new Error("Le catalogue officiel est valide mais aucun produit daté n'a été reconnu.");
    }

    const fresh: CachedCalendar = {
      source: source.toString(),
      fetchedAt: now.toISOString(),
      sourcePages,
      catalogProducts
    };
    if (options.stateStore?.writable) {
      await options.stateStore.putMetadata(CACHE_KEY, JSON.stringify(fresh));
    }
    return buildSnapshot(fresh, now, "miss");
  } catch (error) {
    // Une panne Bandai ne doit jamais arrêter les 24 veilles. Le cache a déjà
    // été validé et garde les références connues ; le warning reste visible
    // dans le cockpit jusqu'au prochain rafraîchissement réussi.
    if (cached) {
      const warning = calendarWarning(error);
      if (options.stateStore?.writable) {
        await options.stateStore.putMetadata(CACHE_KEY, JSON.stringify({
          ...cached,
          retryAfter: now.getTime() + CACHE_MAX_AGE_MS,
          refreshWarning: warning
        }));
      }
      return buildSnapshot(cached, now, "stale", warning);
    }
    throw error;
  }
}
