import type { CurrencyCode } from "./types";
import { sanitizeDomain } from "./utils/func";
import { rateLimitedFetch } from "./utils/rate-limit";

const DEFAULT_META_TIMEOUT_MS = 5_000;
const ISO2_RE = /^[A-Z]{2}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

/**
 * Normalized storefront metadata from Shopify's public `GET /meta.json` endpoint.
 */
export interface ShopifyMeta {
  id: number | null;
  name: string | null;
  city: string | null;
  province: string | null;
  country: string | null;
  currency: CurrencyCode | null;
  domain: string | null;
  myshopifyDomain: string | null;
  description: string | null;
  moneyFormat: string | null;
  /** Sorted, deduplicated ISO 3166-1 alpha-2 country codes (excluding `*`). */
  shipsToCountries: string[];
  /** True when Shopify's `ships_to_countries` includes `*` (Rest of World zone). */
  shipsWorldwide: boolean;
  publishedProductsCount: number | null;
  publishedCollectionsCount: number | null;
}

export interface FetchShopifyMetaOptions {
  timeoutMs?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cleanNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.trunc(value);
}

/**
 * Defensively parse a raw Shopify `/meta.json` response body.
 * Returns `null` when the payload has no recognizable Shopify meta fields.
 */
export function parseShopifyMeta(raw: unknown): ShopifyMeta | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const o = raw as Record<string, unknown>;

  const id = cleanNonNegativeInt(o.id);
  const name = cleanString(o.name);
  const city = cleanString(o.city);
  const province = cleanString(o.province);
  const rawCountry = cleanString(o.country)?.toUpperCase() ?? null;
  const country = rawCountry && ISO2_RE.test(rawCountry) ? rawCountry : null;

  const rawCurrency = cleanString(o.currency)?.toUpperCase() ?? null;
  const currency =
    rawCurrency && ISO_CURRENCY_RE.test(rawCurrency)
      ? (rawCurrency as CurrencyCode)
      : null;

  const domain = cleanString(o.domain);
  const myshopifyDomain = cleanString(o.myshopify_domain);
  const description = cleanString(o.description);
  const moneyFormat = cleanString(o.money_format);

  const rawShips = Array.isArray(o.ships_to_countries)
    ? o.ships_to_countries
    : [];
  let shipsWorldwide = false;
  const countrySet = new Set<string>();
  for (const entry of rawShips) {
    if (typeof entry !== "string") continue;
    const code = entry.trim().toUpperCase();
    if (code === "*") {
      shipsWorldwide = true;
      continue;
    }
    if (ISO2_RE.test(code)) {
      countrySet.add(code);
    }
  }
  const shipsToCountries = [...countrySet].sort();

  const publishedProductsCount = cleanNonNegativeInt(
    o.published_products_count
  );
  const publishedCollectionsCount = cleanNonNegativeInt(
    o.published_collections_count
  );

  const hasAnySignal =
    id !== null ||
    name !== null ||
    currency !== null ||
    shipsWorldwide ||
    shipsToCountries.length > 0 ||
    publishedProductsCount !== null ||
    publishedCollectionsCount !== null;

  if (!hasAnySignal) return null;

  return {
    id,
    name,
    city,
    province,
    country,
    currency,
    domain,
    myshopifyDomain,
    description,
    moneyFormat,
    shipsToCountries,
    shipsWorldwide,
    publishedProductsCount,
    publishedCollectionsCount,
  };
}

/**
 * Best-effort fetch of `https://{domain}/meta.json`.
 * Degrades cleanly to `null` on non-2xx responses, non-JSON bodies, or timeouts.
 */
export async function fetchShopifyMeta(
  domainOrUrl: string,
  options?: FetchShopifyMetaOptions
): Promise<ShopifyMeta | null> {
  let host: string;
  try {
    host = sanitizeDomain(domainOrUrl, { stripWWW: false });
  } catch {
    return null;
  }
  if (!host) return null;

  const url = `https://${host}/meta.json`;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_META_TIMEOUT_MS;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options?.userAgent) {
    headers["User-Agent"] = options.userAgent;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = options?.fetchImpl
      ? await options.fetchImpl(url, {
          method: "GET",
          redirect: "follow",
          headers,
          signal: controller.signal,
        })
      : await rateLimitedFetch(url, {
          method: "GET",
          redirect: "follow",
          headers,
          signal: controller.signal,
        });

    if (!res.ok) return null;
    const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (
      contentType &&
      !contentType.includes("json") &&
      !contentType.includes("text/plain")
    ) {
      return null;
    }
    const body: unknown = await res.json();
    return parseShopifyMeta(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
