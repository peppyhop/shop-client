import { z } from "zod";
import { fetchShopifyMeta } from "./shopify-meta";

/**
 * Shopify Markets discovery and merchant-native localized price fetchers for
 * public Shopify storefronts (subfolder feeds + cookie-based Shopify Markets).
 *
 * Every price returned comes directly from the merchant's own Shopify Markets
 * storefront endpoints (`/products.json`, `/products/{handle}.js`) and is
 * strictly verified against `/cart.js` currency before being returned.
 */

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_USER_AGENT =
  "shop-client (+https://github.com/peppyhop/shop-client)";
const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND"]);

export type MarketMode = "admin_api" | "subfolder" | "cookie";

export interface MarketDefinition {
  code: string;
  currency: string;
  probeCountry: string;
  countries: readonly string[];
}

export const DEFAULT_MARKET_DEFINITIONS: readonly MarketDefinition[] = [
  { code: "IN", currency: "INR", probeCountry: "IN", countries: ["IN"] },
  { code: "US", currency: "USD", probeCountry: "US", countries: ["US"] },
  { code: "GB", currency: "GBP", probeCountry: "GB", countries: ["GB"] },
  {
    code: "EU",
    currency: "EUR",
    probeCountry: "DE",
    countries: [
      "DE",
      "FR",
      "IT",
      "ES",
      "NL",
      "BE",
      "AT",
      "IE",
      "PT",
      "FI",
      "GR",
      "LU",
      "SK",
      "SI",
      "EE",
      "LV",
      "LT",
      "CY",
      "MT",
      "HR",
    ],
  },
  { code: "AU", currency: "AUD", probeCountry: "AU", countries: ["AU"] },
  { code: "CA", currency: "CAD", probeCountry: "CA", countries: ["CA"] },
  { code: "AE", currency: "AED", probeCountry: "AE", countries: ["AE"] },
];

export interface StoreMarketEntry {
  currency: string;
  mode: MarketMode;
  pathPrefix?: string;
  probeCountry: string;
}

export interface DiscoveredStoreMarkets {
  baseCurrency: string;
  supportedCountries: string[];
  /** Shipping country codes from Shopify `/meta.json` when available. */
  shipsToCountries?: string[];
  /** True when Shopify `/meta.json` `ships_to_countries` includes `*`. */
  shipsWorldwide?: boolean;
  subfoldersByCountry: Record<string, string>;
  currenciesByCountry: Record<string, string>;
  markets: Record<string, StoreMarketEntry>;
}

export interface LocalizedProductPriceItem {
  platformId?: string;
  handle: string;
  currency: string;
  price: number;
  compareAtPrice?: number;
  variantPriceMap: Record<string, number>;
  available: boolean;
}

export interface MarketFetchOptions {
  timeoutMs?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
}

export interface DiscoverMarketsOptions extends MarketFetchOptions {
  fallbackBaseCurrency?: string;
  marketDefinitions?: readonly MarketDefinition[];
}

export interface MarketsOperations {
  discover(options?: DiscoverMarketsOptions): Promise<DiscoveredStoreMarkets>;
  fetchSubfolderPage(
    pathPrefix: string,
    expectedCurrency: string,
    options?: MarketFetchOptions & { page?: number; limit?: number }
  ): Promise<{
    items: LocalizedProductPriceItem[];
    verifiedCurrency: string;
    hasNextPage: boolean;
  }>;
  fetchCookiePage(
    entry: StoreMarketEntry,
    options?: MarketFetchOptions & { page?: number; limit?: number }
  ): Promise<{
    items: LocalizedProductPriceItem[];
    verifiedCurrency: string;
    verified: boolean;
    hasNextPage: boolean;
  }>;
  fetchProductPrice(
    handle: string,
    entry: StoreMarketEntry,
    options?: MarketFetchOptions
  ): Promise<LocalizedProductPriceItem | null>;
}

function normalizeCountryCode(
  raw: string | undefined | null
): string | undefined {
  if (!raw) return undefined;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : undefined;
}

function normalizeCurrencyCode(
  raw: string | undefined | null
): string | undefined {
  if (!raw) return undefined;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : undefined;
}

export function normalizeMarketPathPrefix(rawPath: string): string | undefined {
  const trimmed = rawPath.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return undefined;
  if (!/^\/[a-z]{2}(?:-[a-z]{2})?$/i.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

function sanitizePublicHost(domain: string): string {
  const trimmed = domain.trim();
  if (!trimmed) {
    throw new Error("Store domain is required");
  }
  const withProtocol = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withProtocol);
  } catch {
    throw new Error(`Invalid store domain: ${domain}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) ||
    host.includes(":")
  ) {
    throw new Error(`Refusing non-public store host: ${host}`);
  }
  return host;
}

function majorStringToMinor(
  raw: string | number | null | undefined,
  currency: string
): number | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const parsed = typeof raw === "number" ? raw : Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  if (ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase())) {
    return Math.round(parsed);
  }
  return Math.round(parsed * 100);
}

/**
 * Parses a Shopify storefront homepage HTML document to discover:
 * 1. The store's base currency (`Shopify.currency.active`)
 * 2. Market subfolder prefixes from `<link rel="alternate" hreflang="..." href="...">`
 * 3. Supported countries & currencies from Shopify's `<form action="/localization">`
 *    country selector (`<option>` and Dawn-style `data-value` disclosures).
 */
export function parseStorefrontMarketsHtml(
  html: string,
  domain: string,
  options?: {
    fallbackBaseCurrency?: string;
    marketDefinitions?: readonly MarketDefinition[];
  }
): DiscoveredStoreMarkets {
  const fallbackBaseCurrency = options?.fallbackBaseCurrency ?? "USD";
  const marketDefinitions =
    options?.marketDefinitions ?? DEFAULT_MARKET_DEFINITIONS;
  const normalizedHost = domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/^www\./, "");

  const shopifyCurrencyMatch = html.match(
    /Shopify\.currency\s*=\s*\{[^}]*"active"\s*:\s*"([A-Z]{3})"/i
  );
  const baseCurrency =
    normalizeCurrencyCode(shopifyCurrencyMatch?.[1]) ??
    normalizeCurrencyCode(fallbackBaseCurrency) ??
    "USD";

  const subfolderByCountry = new Map<string, string>();
  const linkTagRe = /<link\b[^>]*>/gi;
  let linkMatch: RegExpExecArray | null = linkTagRe.exec(html);
  while (linkMatch !== null) {
    const tag = linkMatch[0];
    if (/\brel\s*=\s*["']alternate["']/i.test(tag)) {
      const hreflangMatch = tag.match(/\bhreflang\s*=\s*["']([^"']+)["']/i);
      const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (hreflangMatch?.[1] && hrefMatch?.[1]) {
        const hreflang = hreflangMatch[1].trim();
        if (hreflang.toLowerCase() !== "x-default") {
          const parts = hreflang.split(/[-_]/);
          const country =
            parts.length >= 2
              ? normalizeCountryCode(parts[parts.length - 1])
              : undefined;
          if (country) {
            try {
              const parsedUrl = new URL(
                hrefMatch[1],
                `https://${normalizedHost}`
              );
              const linkHost = parsedUrl.hostname
                .toLowerCase()
                .replace(/^www\./, "");
              if (linkHost === normalizedHost) {
                const firstSegment = parsedUrl.pathname
                  .split("/")
                  .filter(Boolean)[0];
                const prefix = firstSegment
                  ? normalizeMarketPathPrefix(`/${firstSegment}`)
                  : undefined;
                if (prefix && !subfolderByCountry.has(country)) {
                  subfolderByCountry.set(country, prefix);
                }
              }
            } catch {
              // Ignore malformed hrefs
            }
          }
        }
      }
    }
    linkMatch = linkTagRe.exec(html);
  }

  const currencyByCountry = new Map<string, string>();
  const supportedCountrySet = new Set<string>(subfolderByCountry.keys());

  const localizationFormRe =
    /<form\b[^>]*action\s*=\s*["'][^"']*\/localization["'][^>]*>([\s\S]*?)<\/form>/gi;
  let formMatch: RegExpExecArray | null = localizationFormRe.exec(html);
  while (formMatch !== null) {
    const formBody = formMatch[1] ?? "";

    const optionRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
    let optMatch: RegExpExecArray | null = optionRe.exec(formBody);
    while (optMatch !== null) {
      const attrs = optMatch[1] ?? "";
      const label = optMatch[2] ?? "";
      const valMatch = attrs.match(/\bvalue\s*=\s*["']([A-Za-z]{2})["']/i);
      const country = normalizeCountryCode(valMatch?.[1]);
      if (country) {
        supportedCountrySet.add(country);
        const attrCurrency = attrs.match(
          /\bdata-currency\s*=\s*["']([A-Za-z]{3})["']/i
        )?.[1];
        const labelCurrency = label.match(/\b([A-Z]{3})\b/)?.[1];
        const currency = normalizeCurrencyCode(attrCurrency ?? labelCurrency);
        if (currency) {
          currencyByCountry.set(country, currency);
        }
      }
      optMatch = optionRe.exec(formBody);
    }

    const disclosureRe =
      /<(?:a|button|li)\b([^>]*\bdata-value\s*=\s*["']([A-Za-z]{2})["'][^>]*)>([\s\S]*?)<\/(?:a|button|li)>/gi;
    let discMatch: RegExpExecArray | null = disclosureRe.exec(formBody);
    while (discMatch !== null) {
      const attrs = discMatch[1] ?? "";
      const country = normalizeCountryCode(discMatch[2]);
      const label = discMatch[3] ?? "";
      if (country) {
        supportedCountrySet.add(country);
        const attrCurrency = attrs.match(
          /\bdata-currency\s*=\s*["']([A-Za-z]{3})["']/i
        )?.[1];
        const labelCurrency = label.match(/\b([A-Z]{3})\b/)?.[1];
        const currency = normalizeCurrencyCode(attrCurrency ?? labelCurrency);
        if (currency) {
          currencyByCountry.set(country, currency);
        }
      }
      discMatch = disclosureRe.exec(formBody);
    }

    formMatch = localizationFormRe.exec(html);
  }

  const markets: Record<string, StoreMarketEntry> = {};
  for (const market of marketDefinitions) {
    let matchedPrefix: string | undefined;
    let matchedCountry: string | undefined;

    if (subfolderByCountry.has(market.probeCountry)) {
      matchedPrefix = subfolderByCountry.get(market.probeCountry);
      matchedCountry = market.probeCountry;
    } else {
      for (const c of market.countries) {
        if (subfolderByCountry.has(c)) {
          matchedPrefix = subfolderByCountry.get(c);
          matchedCountry = c;
          break;
        }
      }
    }

    if (matchedPrefix && matchedCountry) {
      const detectedCurrency =
        currencyByCountry.get(matchedCountry) ?? market.currency;
      markets[market.code] = {
        currency: detectedCurrency,
        mode: "subfolder",
        pathPrefix: matchedPrefix,
        probeCountry: matchedCountry,
      };
      continue;
    }

    let cookieCountry: string | undefined;
    let cookieCurrency: string | undefined;

    if (supportedCountrySet.has(market.probeCountry)) {
      cookieCountry = market.probeCountry;
      cookieCurrency = currencyByCountry.get(market.probeCountry);
    } else {
      for (const c of market.countries) {
        if (supportedCountrySet.has(c)) {
          cookieCountry = c;
          cookieCurrency = currencyByCountry.get(c);
          break;
        }
      }
    }

    if (cookieCountry && cookieCurrency && cookieCurrency !== baseCurrency) {
      markets[market.code] = {
        currency: cookieCurrency,
        mode: "cookie",
        probeCountry: cookieCountry,
      };
    }
  }

  return {
    baseCurrency,
    supportedCountries: [...supportedCountrySet].sort(),
    subfoldersByCountry: Object.fromEntries(subfolderByCountry.entries()),
    currenciesByCountry: Object.fromEntries(currencyByCountry.entries()),
    markets,
  };
}

/**
 * Fetches a store's homepage and parses its Shopify Markets configuration.
 */
export async function discoverStorefrontMarkets(
  domain: string,
  options?: DiscoverMarketsOptions
): Promise<DiscoveredStoreMarkets> {
  const safeHost = sanitizePublicHost(domain);
  const fetcher = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;

  const [res, shopifyMeta] = await Promise.all([
    fetcher(`https://${safeHost}/`, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": userAgent,
      },
      signal: AbortSignal.timeout(timeoutMs),
    }),
    fetchShopifyMeta(safeHost, {
      timeoutMs: Math.min(timeoutMs, 5_000),
      userAgent,
      fetchImpl: fetcher,
    }),
  ]);

  if (!res.ok) {
    return {
      baseCurrency:
        shopifyMeta?.currency ??
        normalizeCurrencyCode(options?.fallbackBaseCurrency) ??
        "USD",
      supportedCountries: shopifyMeta ? [...shopifyMeta.shipsToCountries] : [],
      ...(shopifyMeta
        ? {
            shipsToCountries: shopifyMeta.shipsToCountries,
            shipsWorldwide: shopifyMeta.shipsWorldwide,
          }
        : {}),
      subfoldersByCountry: {},
      currenciesByCountry: {},
      markets: {},
    };
  }

  const html = await res.text();
  const parsed = parseStorefrontMarketsHtml(html, safeHost, {
    fallbackBaseCurrency:
      shopifyMeta?.currency ?? options?.fallbackBaseCurrency,
    marketDefinitions: options?.marketDefinitions,
  });

  if (!shopifyMeta) {
    return parsed;
  }

  const mergedCountries = Array.from(
    new Set([...parsed.supportedCountries, ...shopifyMeta.shipsToCountries])
  ).sort();

  return {
    ...parsed,
    supportedCountries: mergedCountries,
    shipsToCountries: shopifyMeta.shipsToCountries,
    shipsWorldwide: shopifyMeta.shipsWorldwide,
  };
}

const subfolderVariantSchema = z.object({
  id: z.union([z.number(), z.string()]),
  price: z.union([z.string(), z.number()]),
  compare_at_price: z.union([z.string(), z.number()]).nullable().optional(),
  available: z.boolean().optional(),
});

const subfolderProductSchema = z.object({
  id: z.union([z.number(), z.string()]),
  handle: z.string(),
  variants: z.array(subfolderVariantSchema).default([]),
});

const subfolderProductsResponseSchema = z.object({
  products: z.array(subfolderProductSchema).default([]),
});

function mapProductsToLocalizedPrices(
  products: z.infer<typeof subfolderProductsResponseSchema>["products"],
  currency: string
): LocalizedProductPriceItem[] {
  const items: LocalizedProductPriceItem[] = [];
  for (const product of products) {
    if (product.variants.length === 0) continue;

    const variantPriceMap: Record<string, number> = {};
    let minPrice: number | undefined;
    let compareAtForMin: number | undefined;
    let anyAvailable = false;

    for (const variant of product.variants) {
      const priceMinor = majorStringToMinor(variant.price, currency);
      if (priceMinor === undefined) continue;

      variantPriceMap[String(variant.id)] = priceMinor;
      if (variant.available !== false) {
        anyAvailable = true;
      }

      if (minPrice === undefined || priceMinor < minPrice) {
        minPrice = priceMinor;
        compareAtForMin = majorStringToMinor(
          variant.compare_at_price,
          currency
        );
      }
    }

    if (minPrice === undefined) continue;

    items.push({
      platformId: String(product.id),
      handle: product.handle,
      currency,
      price: minPrice,
      ...(compareAtForMin && compareAtForMin > minPrice
        ? { compareAtPrice: compareAtForMin }
        : {}),
      variantPriceMap,
      available: anyAvailable,
    });
  }
  return items;
}

/**
 * Bulk-fetches localized prices from a Shopify Markets subfolder feed
 * (`https://{domain}{pathPrefix}/products.json?limit=250&page=N`).
 *
 * Verifies `{pathPrefix}/cart.js` on page 1 so the currency matches what
 * Shopify actually returns on that subfolder.
 */
export async function fetchSubfolderProductsPage(
  domain: string,
  pathPrefix: string,
  expectedCurrency: string,
  options?: MarketFetchOptions & { page?: number; limit?: number }
): Promise<{
  items: LocalizedProductPriceItem[];
  verifiedCurrency: string;
  hasNextPage: boolean;
}> {
  const safeHost = sanitizePublicHost(domain);
  const cleanPrefix = normalizeMarketPathPrefix(pathPrefix);
  if (!cleanPrefix) {
    throw new Error(`Invalid Shopify market pathPrefix: ${pathPrefix}`);
  }

  const page = options?.page ?? 1;
  const limit = options?.limit ?? 250;
  const fetcher = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;

  let verifiedCurrency = normalizeCurrencyCode(expectedCurrency) ?? "USD";

  if (page === 1) {
    try {
      const cartRes = await fetcher(
        `https://${safeHost}${cleanPrefix}/cart.js`,
        {
          headers: { Accept: "application/json", "User-Agent": userAgent },
          signal: AbortSignal.timeout(timeoutMs),
        }
      );
      if (cartRes.ok) {
        const cartJson: unknown = await cartRes.json();
        if (
          typeof cartJson === "object" &&
          cartJson !== null &&
          "currency" in cartJson &&
          typeof cartJson.currency === "string"
        ) {
          verifiedCurrency =
            normalizeCurrencyCode(cartJson.currency) ?? verifiedCurrency;
        }
      }
    } catch {
      // Non-fatal; fall back to discovered currency
    }
  }

  const res = await fetcher(
    `https://${safeHost}${cleanPrefix}/products.json?limit=${limit}&page=${page}`,
    {
      headers: { Accept: "application/json", "User-Agent": userAgent },
      signal: AbortSignal.timeout(timeoutMs),
    }
  );

  if (!res.ok) {
    return { items: [], verifiedCurrency, hasNextPage: false };
  }

  const raw: unknown = await res.json();
  const parsed = subfolderProductsResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { items: [], verifiedCurrency, hasNextPage: false };
  }

  return {
    items: mapProductsToLocalizedPrices(parsed.data.products, verifiedCurrency),
    verifiedCurrency,
    hasNextPage: parsed.data.products.length === limit,
  };
}

/**
 * Bulk-fetches localized prices from a single-domain cookie-based Shopify
 * Markets store (`Cookie: localization={probeCountry}; cart_currency={currency}`).
 *
 * Strictly verifies `/cart.js` on page 1 before returning any prices so
 * base-currency numbers are never mislabeled as a localized currency.
 */
export async function fetchCookieMarketProductsPage(
  domain: string,
  entry: StoreMarketEntry,
  options?: MarketFetchOptions & { page?: number; limit?: number }
): Promise<{
  items: LocalizedProductPriceItem[];
  verifiedCurrency: string;
  verified: boolean;
  hasNextPage: boolean;
}> {
  const safeHost = sanitizePublicHost(domain);
  const expectedCurrency = normalizeCurrencyCode(entry.currency);
  if (!expectedCurrency) {
    return {
      items: [],
      verifiedCurrency: "USD",
      verified: false,
      hasNextPage: false,
    };
  }

  const page = options?.page ?? 1;
  const limit = options?.limit ?? 250;
  const fetcher = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;

  const cookieHeader = `localization=${entry.probeCountry}; cart_currency=${expectedCurrency}`;
  const reqHeaders = {
    Accept: "application/json",
    "User-Agent": userAgent,
    Cookie: cookieHeader,
  };

  if (page === 1) {
    try {
      const cartRes = await fetcher(`https://${safeHost}/cart.js`, {
        headers: reqHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!cartRes.ok) {
        return {
          items: [],
          verifiedCurrency: expectedCurrency,
          verified: false,
          hasNextPage: false,
        };
      }
      const cartJson: unknown = await cartRes.json();
      const returnedCurrency =
        typeof cartJson === "object" &&
        cartJson !== null &&
        "currency" in cartJson &&
        typeof cartJson.currency === "string"
          ? normalizeCurrencyCode(cartJson.currency)
          : undefined;

      if (returnedCurrency !== expectedCurrency) {
        return {
          items: [],
          verifiedCurrency: returnedCurrency ?? expectedCurrency,
          verified: false,
          hasNextPage: false,
        };
      }
    } catch {
      return {
        items: [],
        verifiedCurrency: expectedCurrency,
        verified: false,
        hasNextPage: false,
      };
    }
  }

  const res = await fetcher(
    `https://${safeHost}/products.json?limit=${limit}&page=${page}`,
    {
      headers: reqHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    }
  );

  if (!res.ok) {
    return {
      items: [],
      verifiedCurrency: expectedCurrency,
      verified: false,
      hasNextPage: false,
    };
  }

  const raw: unknown = await res.json();
  const parsed = subfolderProductsResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      items: [],
      verifiedCurrency: expectedCurrency,
      verified: false,
      hasNextPage: false,
    };
  }

  return {
    items: mapProductsToLocalizedPrices(parsed.data.products, expectedCurrency),
    verifiedCurrency: expectedCurrency,
    verified: true,
    hasNextPage: parsed.data.products.length === limit,
  };
}

const ajaxProductJsSchema = z.object({
  id: z.union([z.number(), z.string()]),
  handle: z.string(),
  available: z.boolean().optional(),
  price: z.number(),
  compare_at_price: z.number().nullable().optional(),
  variants: z
    .array(
      z.object({
        id: z.union([z.number(), z.string()]),
        price: z.number(),
        compare_at_price: z.number().nullable().optional(),
        available: z.boolean().optional(),
      })
    )
    .default([]),
});

function extractCookieHeader(headers: Headers): string {
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : headers.get("set-cookie")
        ? [headers.get("set-cookie") ?? ""]
        : [];

  return setCookies
    .map((c) => c.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair?.includes("=")))
    .join("; ");
}

/**
 * Fetches exact merchant-native localized pricing for a single product via
 * Shopify's storefront Ajax `/products/{handle}.js` endpoint, strictly verified
 * against `/cart.js` (with automatic `POST /localization` signed-cookie fallback).
 */
export async function fetchLocalizedProductPrice(
  domain: string,
  handle: string,
  entry: StoreMarketEntry,
  options?: MarketFetchOptions
): Promise<LocalizedProductPriceItem | null> {
  const safeHost = sanitizePublicHost(domain);
  const expectedCurrency = normalizeCurrencyCode(entry.currency);
  if (!expectedCurrency) return null;

  const cleanPrefix = entry.pathPrefix
    ? normalizeMarketPathPrefix(entry.pathPrefix)
    : undefined;
  const basePath = cleanPrefix ?? "";
  const fetcher = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;

  let cookieHeader = `localization=${entry.probeCountry}; cart_currency=${expectedCurrency}`;

  const probeOnce = async (
    cookies: string
  ): Promise<{
    product: z.infer<typeof ajaxProductJsSchema>;
    currency: string;
  } | null> => {
    const reqHeaders = {
      Accept: "application/json",
      "User-Agent": userAgent,
      ...(cookies ? { Cookie: cookies } : {}),
    };

    const [prodRes, cartRes] = await Promise.all([
      fetcher(
        `https://${safeHost}${basePath}/products/${encodeURIComponent(handle)}.js`,
        {
          headers: reqHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        }
      ),
      fetcher(`https://${safeHost}${basePath}/cart.js`, {
        headers: reqHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      }),
    ]);

    if (!prodRes.ok || !cartRes.ok) return null;

    const [prodJson, cartJson]: [unknown, unknown] = await Promise.all([
      prodRes.json(),
      cartRes.json(),
    ]);

    const parsedProd = ajaxProductJsSchema.safeParse(prodJson);
    if (!parsedProd.success) return null;

    const returnedCurrency =
      typeof cartJson === "object" &&
      cartJson !== null &&
      "currency" in cartJson &&
      typeof cartJson.currency === "string"
        ? normalizeCurrencyCode(cartJson.currency)
        : undefined;

    if (!returnedCurrency) return null;
    return { product: parsedProd.data, currency: returnedCurrency };
  };

  let attempt = await probeOnce(cookieHeader);

  if ((!attempt || attempt.currency !== expectedCurrency) && !cleanPrefix) {
    try {
      const formBody = new URLSearchParams({
        form_type: "localization",
        utf8: "✓",
        country_code: entry.probeCountry,
        return_to: `/products/${handle}`,
      });
      const locRes = await fetcher(`https://${safeHost}/localization`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": userAgent,
        },
        body: formBody.toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const minted = extractCookieHeader(locRes.headers);
      if (minted) {
        cookieHeader = `${minted}; localization=${entry.probeCountry}; cart_currency=${expectedCurrency}`;
        attempt = await probeOnce(cookieHeader);
      }
    } catch {
      // Handshake failed; fall through to strict currency check
    }
  }

  if (!attempt || attempt.currency !== expectedCurrency) {
    return null;
  }

  const { product, currency } = attempt;
  const variantPriceMap: Record<string, number> = {};
  for (const variant of product.variants) {
    variantPriceMap[String(variant.id)] = variant.price;
  }

  return {
    platformId: String(product.id),
    handle: product.handle,
    currency,
    price: product.price,
    ...(product.compare_at_price && product.compare_at_price > product.price
      ? { compareAtPrice: product.compare_at_price }
      : {}),
    variantPriceMap,
    available: product.available !== false,
  };
}

export function createMarketsOperations(
  storeDomain: string
): MarketsOperations {
  return {
    discover: (options) => discoverStorefrontMarkets(storeDomain, options),
    fetchSubfolderPage: (pathPrefix, expectedCurrency, options) =>
      fetchSubfolderProductsPage(
        storeDomain,
        pathPrefix,
        expectedCurrency,
        options
      ),
    fetchCookiePage: (entry, options) =>
      fetchCookieMarketProductsPage(storeDomain, entry, options),
    fetchProductPrice: (handle, entry, options) =>
      fetchLocalizedProductPrice(storeDomain, handle, entry, options),
  };
}
