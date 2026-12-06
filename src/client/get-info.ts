import { unique } from "remeda";
import type { ShopInfo } from "../store";
import type { EnhancedProductSeo, JsonLdEntry } from "../types";
import { detectShopCountry } from "../utils/detect-country";
import {
  extractDomainWithoutSuffix,
  generateStoreSlug,
  sanitizeDomain,
} from "../utils/func";
import { rateLimitedFetch } from "../utils/rate-limit";

/**
 * Normalizes parsed JSON-LD values into a flat list of object entries.
 *
 * A single `ld+json` block may hold a top-level array (`[{...},{...}]`), which
 * is valid and common; those are flattened one level so each descriptor
 * surfaces as its own entry rather than being dropped or nested. Non-object
 * values (strings, numbers, null) carry no descriptor and are discarded.
 */
const LOGO_ENTITY_TYPES = new Set([
  "organization",
  "store",
  "onlinestore",
  "localbusiness",
  "brand",
  "corporation",
]);

const UNRESOLVED_TEMPLATE_RE = /\{width\}|%7bwidth%7d|\{\{|\}\}|\$\{/i;
const DEFAULT_LOGO_FALLBACK_WIDTH = "400";

function normalizeLogoUrl(
  raw: unknown,
  baseUrl: string,
  options?: { resolveWidthPlaceholder?: boolean }
): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim().replace(/&amp;/gi, "&");
  if (!value) return null;

  if (/^(?:data|blob|javascript):/i.test(value)) return null;

  if (UNRESOLVED_TEMPLATE_RE.test(value)) {
    if (!options?.resolveWidthPlaceholder) return null;
    value = value.replace(
      /\{width\}|%7bwidth%7d/gi,
      DEFAULT_LOGO_FALLBACK_WIDTH
    );
    if (UNRESOLVED_TEMPLATE_RE.test(value)) return null;
  }

  try {
    if (value.startsWith("//")) {
      value = `https:${value}`;
    } else if (value.startsWith("/")) {
      value = new URL(value, baseUrl).toString();
    } else if (value.startsWith("http://")) {
      value = `https://${value.slice("http://".length)}`;
    }
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.protocol === "http:") {
      parsed.protocol = "https:";
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function hasLogoEntityType(rawType: unknown): boolean {
  if (typeof rawType === "string") {
    return LOGO_ENTITY_TYPES.has(rawType.toLowerCase());
  }
  if (Array.isArray(rawType)) {
    return rawType.some(
      (entry) =>
        typeof entry === "string" && LOGO_ENTITY_TYPES.has(entry.toLowerCase())
    );
  }
  return false;
}

function extractLogoValueFromNode(
  node: Record<string, unknown>
): string | null {
  const logo = node.logo;
  if (typeof logo === "string") return logo;
  if (typeof logo === "object" && logo !== null && !Array.isArray(logo)) {
    const obj = logo as Record<string, unknown>;
    if (typeof obj.url === "string") return obj.url;
    if (typeof obj.contentUrl === "string") return obj.contentUrl;
  }
  return null;
}

function extractJsonLdLogoUrl(
  entries: readonly JsonLdEntry[] | undefined,
  baseUrl: string
): string | null {
  if (!entries || entries.length === 0) return null;

  const queue: unknown[] = [...entries];
  let visited = 0;
  const MAX_NODES = 100;

  while (queue.length > 0 && visited < MAX_NODES) {
    const current = queue.shift();
    visited++;
    if (Array.isArray(current)) {
      queue.push(...current);
      continue;
    }
    if (typeof current !== "object" || current === null) continue;
    const node = current as Record<string, unknown>;

    if (hasLogoEntityType(node["@type"])) {
      const rawLogo = extractLogoValueFromNode(node);
      const normalized = normalizeLogoUrl(rawLogo, baseUrl);
      if (normalized) return normalized;
    }

    if (Array.isArray(node["@graph"])) {
      queue.push(...node["@graph"]);
    }
  }

  return null;
}

function extractHeaderLogoUrl(html: string, baseUrl: string): string | null {
  const headerMatches = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/gi);
  if (!headerMatches) return null;

  for (const headerHtml of headerMatches) {
    const imgTags = headerHtml.match(/<img\b[^>]*>/gi) ?? [];
    for (const tag of imgTags) {
      if (!/\blogo\b/i.test(tag)) continue;
      const srcMatch = tag.match(/(?<![\w-])src=["']([^"']+)["']/i);
      const normalized = normalizeLogoUrl(srcMatch?.[1], baseUrl);
      if (normalized) return normalized;
    }
  }

  return null;
}

/**
 * Extracts and normalizes the store logo URL from homepage HTML, JSON-LD, and
 * Open Graph metadata.
 *
 * Priority order:
 * 1. JSON-LD `Organization` / `Store` / `Brand` `.logo` (most reliable on Shopify)
 * 2. `<header>` `<img>` with a real `src=` attribute whose markup references `logo`
 * 3. `og:image:secure_url` / `og:image`
 * 4. First Shopify CDN `<img ... src=".../cdn/shop/...">` (excluding `data-src`
 *    lazysizes templates containing `{width}`)
 * 5. Last-resort resolution of a `{width}` Shopify CDN template (`{width}` → `400`)
 */
export function extractStoreLogoUrl(args: {
  html: string;
  baseUrl: string;
  jsonLdEntries?: readonly JsonLdEntry[];
  ogImage?: string | null;
  ogImageSecureUrl?: string | null;
}): string | null {
  const { html, baseUrl, jsonLdEntries, ogImage, ogImageSecureUrl } = args;

  const fromJsonLd = extractJsonLdLogoUrl(jsonLdEntries, baseUrl);
  if (fromJsonLd) return fromJsonLd;

  const fromHeader = extractHeaderLogoUrl(html, baseUrl);
  if (fromHeader) return fromHeader;

  const fromOg =
    normalizeLogoUrl(ogImageSecureUrl, baseUrl) ||
    normalizeLogoUrl(ogImage, baseUrl);
  if (fromOg) return fromOg;

  // Match genuine `src=` attributes only — never `data-src=` lazysizes templates.
  for (const match of html.matchAll(
    /<img\b[^>]*?(?<![\w-])src=["']([^"']*\/cdn\/shop\/[^"']+)["']/gi
  )) {
    const normalized = normalizeLogoUrl(match[1], baseUrl);
    if (normalized) return normalized;
  }

  // Last resort: resolve a `{width}` lazysizes template so callers still get a
  // fetchable image instead of a guaranteed 404 placeholder URL.
  const templateMatch = html.match(
    /<img\b[^>]*?(?:data-)?src=["']([^"']*\/cdn\/shop\/[^"']+)["']/i
  );
  return normalizeLogoUrl(templateMatch?.[1], baseUrl, {
    resolveWidthPlaceholder: true,
  });
}

export function toJsonLdEntries(values: readonly unknown[]): JsonLdEntry[] {
  return values
    .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
    .filter(
      (entry): entry is JsonLdEntry =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry)
    );
}

function parseSeoFromHtml(html: string, url: string): EnhancedProductSeo {
  const esc = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const getMeta = (key: string) => {
    const k = esc(key);
    const regex = new RegExp(
      `<meta[^>]*(?:name|property)=["']${k}["'][^>]*content=["'](.*?)["']`,
      "i"
    );
    const match = html.match(regex);
    return match?.[1] ?? "";
  };
  const titleTag = () => {
    const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    return match?.[1]?.trim() ?? "";
  };
  const canonicalTag = () => {
    const match = html.match(
      /<link[^>]*rel=["']canonical["'][^>]*href=["'](.*?)["']/i
    );
    return match?.[1] ?? "";
  };
  const charsetTag = () => {
    const match = html.match(/<meta[^>]*charset=["']?([^"'>\s]+)["']?/i);
    return match?.[1] ?? "";
  };
  const xuaTag = () => {
    const match = html.match(
      /<meta[^>]*http-equiv=["']X-UA-Compatible["'][^>]*content=["'](.*?)["']/i
    );
    return match?.[1] ?? "";
  };

  const canonical = canonicalTag() || url;
  const description = getMeta("description") || getMeta("og:description");
  const title = getMeta("og:title") || getMeta("twitter:title") || titleTag();

  const meta = {
    charset: charsetTag(),
    "x-ua-compatible": xuaTag(),
    viewport: getMeta("viewport"),
    description,
    "og:site_name": getMeta("og:site_name"),
    "og:url": getMeta("og:url") || canonical,
    "og:title": getMeta("og:title") || title,
    "og:type": getMeta("og:type"),
    "og:description": getMeta("og:description") || description,
    "og:image": getMeta("og:image"),
    "og:image:secure_url": getMeta("og:image:secure_url"),
    "og:image:width": getMeta("og:image:width"),
    "og:image:height": getMeta("og:image:height"),
    "og:price:amount": getMeta("og:price:amount"),
    "og:price:currency": getMeta("og:price:currency"),
    "twitter:card": getMeta("twitter:card"),
    "twitter:title": getMeta("twitter:title") || title,
    "twitter:description": getMeta("twitter:description") || description,
    "shopify-digital-wallet": getMeta("shopify-digital-wallet"),
  };

  const openGraph = {
    "og:site_name": meta["og:site_name"],
    "og:url": meta["og:url"],
    "og:title": meta["og:title"],
    "og:type": meta["og:type"],
    "og:description": meta["og:description"],
    "og:image": meta["og:image"],
    "og:image:secure_url": meta["og:image:secure_url"],
    "og:image:width": meta["og:image:width"],
    "og:image:height": meta["og:image:height"],
    "og:price:amount": meta["og:price:amount"],
    "og:price:currency": meta["og:price:currency"],
  };

  const twitter = {
    "twitter:card": meta["twitter:card"],
    "twitter:title": meta["twitter:title"],
    "twitter:description": meta["twitter:description"],
  };

  const jsonLdRaw =
    html
      .match(
        /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
      )
      ?.map((match) => match.replace(/^.*?>/, "").replace(/<\/script>$/i, ""))
      ?.map((json) => {
        try {
          return JSON.parse(json);
        } catch {
          return undefined;
        }
      })
      .filter((x) => x !== undefined) ?? [];

  const jsonLd = jsonLdRaw
    .filter((e) => e && typeof e === "object")
    .map((e: any) => ({
      "@context": e?.["@context"] ?? "",
      "@type": e?.["@type"] ?? "",
      name: e?.name ?? "",
      logo: e?.logo,
      sameAs: e?.sameAs,
      url: e?.url ?? "",
      "@id": e?.["@id"],
      brand: e?.brand,
      category: e?.category,
      description: e?.description,
      hasVariant: e?.hasVariant,
      productGroupID: e?.productGroupID,
    }))
    .filter((e) => e["@context"] && e["@type"]);

  const productJsonLd = jsonLdRaw.filter((e: any) => {
    const t = e?.["@type"];
    if (!t) return false;
    if (Array.isArray(t)) return t.includes("Product");
    return t === "Product";
  });

  const requiredKeys = [
    "description",
    "og:site_name",
    "og:url",
    "og:title",
    "og:type",
    "og:description",
    "og:image",
    "twitter:card",
    "twitter:title",
    "twitter:description",
    "shopify-digital-wallet",
  ];
  const missing = requiredKeys.filter((k) => (meta as any)[k] === "");

  return {
    title,
    description,
    canonical,
    meta,
    openGraph,
    twitter,
    jsonLd,
    jsonLdRaw,
    productJsonLd,
    missing,
  };
}

export async function getSeoForUrl(args: {
  url: string;
  rateLimitClass: string;
  timeoutMs?: number;
}): Promise<EnhancedProductSeo> {
  const response = await rateLimitedFetch(args.url, {
    rateLimitClass: args.rateLimitClass,
    timeoutMs: args.timeoutMs ?? 7000,
  });
  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }
  const html = await response.text();
  return parseSeoFromHtml(html, response.url || args.url);
}

type Args = {
  baseUrl: string;
  storeDomain: string;
  validateProductExists: (handle: string) => Promise<boolean>;
  validateCollectionExists: (handle: string) => Promise<boolean>;
  validateLinksInBatches: <T>(
    items: T[],
    validator: (item: T) => Promise<boolean>,
    batchSize?: number
  ) => Promise<T[]>;
};

/**
 * Fetches comprehensive store information including metadata, social links, and showcase content.
 * Returns the structured StoreInfo and detected currency code (if available).
 */
export async function getInfoForShop(
  args: Args,
  options?: { validateShowcase?: boolean; validationBatchSize?: number }
): Promise<{ info: ShopInfo; currencyCode?: string }> {
  const {
    baseUrl,
    storeDomain,
    validateProductExists,
    validateCollectionExists,
    validateLinksInBatches,
  } = args;

  const response = await rateLimitedFetch(baseUrl, {
    rateLimitClass: "store:info",
    timeoutMs: 7000,
  });
  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }
  const html = await response.text();

  const getMetaTag = (name: string) => {
    const regex = new RegExp(
      `<meta[^>]*name=["']${name}["'][^>]*content=["'](.*?)["']`
    );
    const match = html.match(regex);
    return match ? match[1] : null;
  };

  const shopifyWalletId = getMetaTag("shopify-digital-wallet")?.split("/")[1];

  const isShopifyStore =
    html.includes("cdn.shopify.com") ||
    html.includes("myshopify.com") ||
    html.includes("shopify-digital-wallet") ||
    html.includes("Shopify.shop") ||
    html.includes("Shopify.currency") ||
    html.includes("shopify-section");

  if (!isShopifyStore || !shopifyWalletId) {
    throw new Error(
      "The provided URL does not appear to be a valid Shopify store."
    );
  }

  const getPropertyMetaTag = (property: string) => {
    const regex = new RegExp(
      `<meta[^>]*property=["']${property}["'][^>]*content=["'](.*?)["']`
    );
    const match = html.match(regex);
    return match ? match[1] : null;
  };

  const name =
    getMetaTag("og:site_name") ?? extractDomainWithoutSuffix(baseUrl);
  const title = getMetaTag("og:title") ?? getMetaTag("twitter:title");
  const description =
    getMetaTag("description") || getPropertyMetaTag("og:description");

  const myShopifySubdomainMatch = html.match(/['"](.*?\.myshopify\.com)['"]/);
  const myShopifySubdomain = myShopifySubdomainMatch
    ? myShopifySubdomainMatch[1]
    : null;

  const socialLinks: Record<string, string> = {};
  const socialRegex =
    /<a[^>]+href=["']([^"']*(?:facebook|twitter|instagram|pinterest|youtube|linkedin|tiktok|vimeo)\.com[^"']*)["']/g;
  for (const match of html.matchAll(socialRegex)) {
    const str = match[1];
    if (!str) continue;
    let href: string = str;
    try {
      if (href.startsWith("//")) {
        href = `https:${href}`;
      } else if (href.startsWith("/")) {
        href = new URL(href, baseUrl).toString();
      }
      const parsed = new URL(href);
      const domain = parsed.hostname.replace("www.", "").split(".")[0];
      if (domain) {
        socialLinks[domain] = parsed.toString();
      }
    } catch {
      // Skip invalid URLs without failing
    }
  }

  const contactLinks = {
    tel: null as string | null,
    email: null as string | null,
    contactPage: null as string | null,
  };

  for (const match of html.matchAll(/href=["']tel:([^"']+)["']/g)) {
    contactLinks.tel = match?.[1]?.trim() || null;
  }
  for (const match of html.matchAll(/href=["']mailto:([^"']+)["']/g)) {
    contactLinks.email = match?.[1]?.trim() || null;
  }
  for (const match of html.matchAll(
    /href=["']([^"']*(?:\/contact|\/pages\/contact)[^"']*)["']/g
  )) {
    contactLinks.contactPage = match?.[1] || null;
  }

  const extractedProductLinks = unique(
    html
      .match(/href=["']([^"']*\/products\/[^"']+)["']/g)
      ?.map((match) =>
        match?.split("href=")[1]?.replace(/["']/g, "")?.split("/").at(-1)
      )
      ?.filter(Boolean) || []
  ).slice(0, 8);

  const extractedCollectionLinks = unique(
    html
      .match(/href=["']([^"']*\/collections\/[^"']+)["']/g)
      ?.map((match) =>
        match?.split("href=")[1]?.replace(/["']/g, "")?.split("/").at(-1)
      )
      ?.filter(Boolean) || []
  ).slice(0, 8);

  const headerLinks =
    html
      .match(
        /<(header|nav|div|section)\b[^>]*\b(?:id|class)=["'][^"']*(?=.*shopify-section)(?=.*\b(header|navigation|nav|menu)\b)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi
      )
      ?.flatMap((header) => {
        const links = header
          .match(/href=["']([^"']+)["']/g)
          ?.filter(
            (link) =>
              link.includes("/products/") ||
              link.includes("/collections/") ||
              link.includes("/pages/")
          );
        return (
          links
            ?.map((link) => {
              const href = link.match(/href=["']([^"']+)["']/)?.[1];
              if (
                href &&
                !href.startsWith("#") &&
                !href.startsWith("javascript:")
              ) {
                try {
                  const url = new URL(href, storeDomain);
                  return url.pathname.replace(/^\/|\/$/g, "");
                } catch {
                  return href.replace(/^\/|\/$/g, "");
                }
              }
              return null;
            })
            .filter((item): item is string => Boolean(item)) ?? []
        );
      }) ?? [];

  const slug = generateStoreSlug(baseUrl);

  const countryDetection = await detectShopCountry(html);

  const doValidate = options?.validateShowcase === true;
  let homePageProductLinks: string[] = [];
  let homePageCollectionLinks: string[] = [];
  if (doValidate) {
    const batchSize = options?.validationBatchSize ?? 5;
    const validated = await Promise.all([
      validateLinksInBatches(
        extractedProductLinks.filter((handle): handle is string =>
          Boolean(handle)
        ),
        (handle) => validateProductExists(handle),
        batchSize
      ),
      validateLinksInBatches(
        extractedCollectionLinks.filter((handle): handle is string =>
          Boolean(handle)
        ),
        (handle) => validateCollectionExists(handle),
        batchSize
      ),
    ]);
    homePageProductLinks = validated[0] ?? [];
    homePageCollectionLinks = validated[1] ?? [];
  } else {
    homePageProductLinks = extractedProductLinks.filter(
      (handle): handle is string => Boolean(handle)
    );
    homePageCollectionLinks = extractedCollectionLinks.filter(
      (handle): handle is string => Boolean(handle)
    );
  }

  const dedupeByNormalized = (arr: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const h of arr) {
      const base = h?.split("?")[0]?.replace(/^\/|\/$/g, "");
      if (!base) continue;
      if (seen.has(base)) continue;
      seen.add(base);
      out.push(base);
    }
    return out;
  };

  const seo = parseSeoFromHtml(html, baseUrl);
  // Reuse the blocks already parsed by parseSeoFromHtml: it tolerates
  // malformed LD+JSON and its regex handles multi-line/nested blocks that
  // a `[^<]+` character class would truncate.
  const jsonLdData = toJsonLdEntries(seo.jsonLdRaw);
  const logoUrl = extractStoreLogoUrl({
    html,
    baseUrl,
    jsonLdEntries: jsonLdData,
    ogImage: getPropertyMetaTag("og:image"),
    ogImageSecureUrl: getPropertyMetaTag("og:image:secure_url"),
  });

  const info: ShopInfo = {
    name: name || slug,
    domain: sanitizeDomain(baseUrl),
    slug,
    title: title || null,
    description: description || null,
    logoUrl,
    socialLinks,
    contactLinks,
    headerLinks,
    showcase: {
      products: dedupeByNormalized(homePageProductLinks ?? []),
      collections: dedupeByNormalized(homePageCollectionLinks ?? []),
    },
    jsonLdData,
    seo,
    techProvider: {
      name: shopifyWalletId ? "shopify" : "",
      walletId: shopifyWalletId,
      subDomain: myShopifySubdomain ?? null,
    },
    country: countryDetection?.country ?? "US",
    currency: countryDetection?.currencyCode ?? null,
  };

  const currencyCode = countryDetection?.currencyCode;
  return { info, currencyCode };
}
