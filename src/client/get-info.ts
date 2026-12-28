import { unique } from "remeda";
import { fetchShopifyMeta } from "../shopify-meta";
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
const MAX_LOGO_CANDIDATES_TO_PROBE = 6;
const DEFAULT_LOGO_PROBE_TIMEOUT_MS = 4000;

const TRANSPARENT_LOGO_ATTR_RE =
  /(?:^|[\s_-])(?:transparent|inverse|inverted|white|light)(?:$|[\s_-])/i;
const LOGO_TOKEN_RE = /(?:^|[^a-z0-9])logo(?:$|[^a-z0-9])/i;
const EXCLUDED_LOGO_RE =
  /\b(?:press|partner|payment|razorpay|stripe|paypal|visa|mastercard|amex|discover|shopify[-_]?pay|badge|award|as[-_]?seen|featured[-_]?in|media[-_]?logo|client[-_]?logo|footer[-_]?logo)\b/i;
const SITE_LOGO_CLASS_OR_ID_RE =
  /(?:^|\s)(?:(?:site|header|brand|navbar|nav|store|shop|main|primary)[-_]+(?:heading[-_]+)?logo(?:[-_][\w-]+)?|logo(?:[-_]+(?:image|img|heading|brand|primary|main|dark|default|desktop|mobile|transparent|white|inverted|inverse)(?:[-_][\w-]+)?)?)(?=\s|$)/i;

function getAttrValue(tag: string, attr: string): string {
  const regex = new RegExp(`(?<![\\w-])${attr}=["']([^"']*)["']`, "i");
  return tag.match(regex)?.[1] ?? "";
}

function isVariantLogoTag(tag: string): boolean {
  const classAttr = getAttrValue(tag, "class");
  const idAttr = getAttrValue(tag, "id");
  return (
    TRANSPARENT_LOGO_ATTR_RE.test(classAttr) ||
    TRANSPARENT_LOGO_ATTR_RE.test(idAttr)
  );
}

function isExcludedLogoTag(tag: string): boolean {
  const classAttr = getAttrValue(tag, "class");
  const idAttr = getAttrValue(tag, "id");
  const altAttr = getAttrValue(tag, "alt");
  const srcAttr = getAttrValue(tag, "src");
  return (
    EXCLUDED_LOGO_RE.test(classAttr) ||
    EXCLUDED_LOGO_RE.test(idAttr) ||
    EXCLUDED_LOGO_RE.test(altAttr) ||
    EXCLUDED_LOGO_RE.test(srcAttr)
  );
}

function extractImgLogoSrc(tag: string, baseUrl: string): string | null {
  const src = getAttrValue(tag, "src");
  const normalizedSrc = normalizeLogoUrl(src, baseUrl);
  if (normalizedSrc) return normalizedSrc;

  const srcset = getAttrValue(tag, "srcset");
  if (srcset) {
    const firstEntry = srcset.split(",")[0]?.trim().split(/\s+/)[0];
    const normalizedSrcset = normalizeLogoUrl(firstEntry, baseUrl);
    if (normalizedSrcset) return normalizedSrcset;
  }

  return null;
}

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

function extractJsonLdLogoUrls(
  entries: readonly JsonLdEntry[] | undefined,
  baseUrl: string
): string[] {
  if (!entries || entries.length === 0) return [];

  const results: string[] = [];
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
      if (normalized) results.push(normalized);
    }

    if (
      typeof node.publisher === "object" &&
      node.publisher !== null &&
      !Array.isArray(node.publisher)
    ) {
      queue.push(node.publisher);
    }

    if (Array.isArray(node["@graph"])) {
      queue.push(...node["@graph"]);
    }
  }

  return results;
}

function extractHeaderLogoUrls(html: string, baseUrl: string): string[] {
  const headerMatches = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/gi);
  if (!headerMatches) return [];

  const primary: string[] = [];
  const variants: string[] = [];

  for (const headerHtml of headerMatches) {
    const imgTags = headerHtml.match(/<img\b[^>]*>/gi) ?? [];
    for (const tag of imgTags) {
      if (!LOGO_TOKEN_RE.test(tag)) continue;
      if (isExcludedLogoTag(tag)) continue;
      const normalized = extractImgLogoSrc(tag, baseUrl);
      if (!normalized) continue;
      if (isVariantLogoTag(tag)) {
        variants.push(normalized);
      } else {
        primary.push(normalized);
      }
    }
  }

  return [...primary, ...variants];
}

function extractDocumentLogoUrls(html: string, baseUrl: string): string[] {
  // Exclude <footer> (often contains partner/payment logos or white footer
  // marks) before scanning for theme custom-element headers like `<x-header>`,
  // `<store-header>`, or nested `<header>` sections.
  const bodyHtml = html.replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, " ");

  const primary: string[] = [];
  const variants: string[] = [];

  for (const match of bodyHtml.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    if (isExcludedLogoTag(tag)) continue;

    const itemprop = getAttrValue(tag, "itemprop").trim().toLowerCase();
    const classAttr = getAttrValue(tag, "class");
    const idAttr = getAttrValue(tag, "id");
    const isStructuralLogo =
      itemprop === "logo" ||
      SITE_LOGO_CLASS_OR_ID_RE.test(classAttr) ||
      SITE_LOGO_CLASS_OR_ID_RE.test(idAttr);

    if (!isStructuralLogo) continue;

    const normalized = extractImgLogoSrc(tag, baseUrl);
    if (!normalized) continue;

    if (isVariantLogoTag(tag)) {
      variants.push(normalized);
    } else {
      primary.push(normalized);
    }
  }

  return [...primary, ...variants];
}

function extractLinkIconUrls(html: string, baseUrl: string): string[] {
  const touchIcons: string[] = [];
  const otherIcons: string[] = [];

  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = getAttrValue(tag, "rel").toLowerCase();
    if (!rel) continue;

    const isTouchIcon = /\bapple-touch-icon(?:-precomposed)?\b/.test(rel);
    const isIcon = !isTouchIcon && /\bicon\b/.test(rel);
    if (!isTouchIcon && !isIcon) continue;

    const normalized = normalizeLogoUrl(getAttrValue(tag, "href"), baseUrl);
    if (!normalized) continue;

    if (isTouchIcon) {
      touchIcons.push(normalized);
    } else if (!/\.ico(?:$|\?)/i.test(normalized)) {
      otherIcons.push(normalized);
    }
  }

  return [...touchIcons, ...otherIcons];
}

export type ExtractStoreLogoArgs = {
  html: string;
  baseUrl: string;
  jsonLdEntries?: readonly JsonLdEntry[];
  ogImage?: string | null;
  ogImageSecureUrl?: string | null;
};

/**
 * Collects an ordered, deduplicated list of candidate store logo URLs from
 * homepage HTML, JSON-LD, Open Graph metadata, and icon links.
 *
 * Priority order:
 * 1. JSON-LD `Organization` / `Store` / `OnlineStore` / `Brand` `.logo`
 * 2. `<header>` `<img>` whose markup references `logo` (primary before transparent/white variants)
 * 3. Non-`<header>` site-logo `<img>` (`itemprop="logo"`, `header__logo-image`, `logo__image`, etc.)
 * 4. `og:image:secure_url` / `og:image`
 * 5. `<link rel="apple-touch-icon">` / non-`.ico` `<link rel="icon">`
 * 6. Real Shopify CDN `<img src=".../cdn/shop/...">` (excluding `data-src` templates)
 * 7. Last-resort resolution of a `{width}` Shopify CDN template (`{width}` → `400`)
 */
export function extractStoreLogoCandidates(
  args: ExtractStoreLogoArgs
): string[] {
  const { html, baseUrl, jsonLdEntries, ogImage, ogImageSecureUrl } = args;

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (url: string | null | undefined) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    candidates.push(url);
  };

  for (const url of extractJsonLdLogoUrls(jsonLdEntries, baseUrl)) {
    add(url);
  }

  for (const url of extractHeaderLogoUrls(html, baseUrl)) {
    add(url);
  }

  for (const url of extractDocumentLogoUrls(html, baseUrl)) {
    add(url);
  }

  add(normalizeLogoUrl(ogImageSecureUrl, baseUrl));
  add(normalizeLogoUrl(ogImage, baseUrl));

  for (const url of extractLinkIconUrls(html, baseUrl)) {
    add(url);
  }

  // Match genuine `src=` attributes only — never `data-src=` lazysizes templates
  // and never footer assets (often white-on-dark or payment badges).
  const nonFooterHtml = html.replace(
    /<footer\b[^>]*>[\s\S]*?<\/footer>/gi,
    " "
  );
  let cdnImgCount = 0;
  for (const match of nonFooterHtml.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    if (isExcludedLogoTag(tag)) continue;
    const src = getAttrValue(tag, "src");
    if (!src.includes("/cdn/shop/")) continue;
    const normalized = normalizeLogoUrl(src, baseUrl);
    if (normalized) {
      add(normalized);
      cdnImgCount++;
      if (cdnImgCount >= 3) break;
    }
  }

  if (candidates.length === 0) {
    // Last resort: resolve a `{width}` lazysizes template so callers still get a
    // fetchable image instead of a guaranteed 404 placeholder URL.
    const templateMatch = html.match(
      /<img\b[^>]*?(?:data-)?src=["']([^"']*\/cdn\/shop\/[^"']+)["']/i
    );
    add(
      normalizeLogoUrl(templateMatch?.[1], baseUrl, {
        resolveWidthPlaceholder: true,
      })
    );
  }

  return candidates;
}

/**
 * Extracts and normalizes the highest-priority store logo URL synchronously
 * without network verification.
 */
export function extractStoreLogoUrl(args: ExtractStoreLogoArgs): string | null {
  return extractStoreLogoCandidates(args)[0] ?? null;
}

type LogoProbeResult = "ok" | "invalid" | "inconclusive";

function classifyLogoResponse(response: Response): LogoProbeResult {
  if (!response.ok) {
    if (response.status === 429 || response.status === 503) {
      return "inconclusive";
    }
    return "invalid";
  }

  const contentType =
    response.headers?.get?.("content-type")?.trim().toLowerCase() ?? "";
  if (contentType && !contentType.startsWith("image/")) {
    return "invalid";
  }

  return "ok";
}

async function probeLogoUrl(
  url: string,
  timeoutMs: number
): Promise<LogoProbeResult> {
  try {
    const headResponse = await rateLimitedFetch(url, {
      method: "HEAD",
      redirect: "follow",
      rateLimitClass: "store:logo",
      timeoutMs,
      retry: { maxRetries: 0 },
    });

    if (headResponse.status === 405 || headResponse.status === 501) {
      const getResponse = await rateLimitedFetch(url, {
        method: "GET",
        redirect: "follow",
        rateLimitClass: "store:logo",
        timeoutMs,
        retry: { maxRetries: 0 },
      });
      const result = classifyLogoResponse(getResponse);
      getResponse.body?.cancel?.().catch(() => {});
      return result;
    }

    return classifyLogoResponse(headResponse);
  } catch {
    return "inconclusive";
  }
}

/**
 * Resolves the best reachable store logo URL by probing ranked candidates in
 * priority order and skipping dead (404 / non-image) URLs.
 */
export async function resolveStoreLogoUrl(
  args: ExtractStoreLogoArgs,
  options?: {
    verify?: boolean;
    maxCandidates?: number;
    timeoutMs?: number;
  }
): Promise<string | null> {
  const candidates = extractStoreLogoCandidates(args);
  if (candidates.length === 0) return null;

  if (options?.verify === false) {
    return candidates[0] ?? null;
  }

  const maxCandidates = Math.max(
    1,
    options?.maxCandidates ?? MAX_LOGO_CANDIDATES_TO_PROBE
  );
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOGO_PROBE_TIMEOUT_MS;

  let firstInconclusive: string | null = null;

  for (const candidate of candidates.slice(0, maxCandidates)) {
    const probe = await probeLogoUrl(candidate, timeoutMs);
    if (probe === "ok") {
      return candidate;
    }
    if (probe === "inconclusive" && firstInconclusive === null) {
      firstInconclusive = candidate;
    }
  }

  return firstInconclusive;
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
  options?: {
    validateShowcase?: boolean;
    validationBatchSize?: number;
    verifyLogo?: boolean;
    /** When true, concurrently fetches `/meta.json` to populate `shipsToCountries`, `shipsWorldwide`, `publishedProductsCount`, and authoritative `currency`. */
    includeMeta?: boolean;
  }
): Promise<{ info: ShopInfo; currencyCode?: string }> {
  const {
    baseUrl,
    storeDomain,
    validateProductExists,
    validateCollectionExists,
    validateLinksInBatches,
  } = args;

  const [response, shopifyMeta] = await Promise.all([
    rateLimitedFetch(baseUrl, {
      rateLimitClass: "store:info",
      timeoutMs: 7000,
    }),
    options?.includeMeta === true
      ? fetchShopifyMeta(storeDomain)
      : Promise.resolve(null),
  ]);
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
    getPropertyMetaTag("og:site_name") ||
    getMetaTag("og:site_name") ||
    extractDomainWithoutSuffix(baseUrl);
  const title =
    getPropertyMetaTag("og:title") ||
    getMetaTag("og:title") ||
    getMetaTag("twitter:title");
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
  const logoUrl = await resolveStoreLogoUrl(
    {
      html,
      baseUrl,
      jsonLdEntries: jsonLdData,
      ogImage: getPropertyMetaTag("og:image"),
      ogImageSecureUrl: getPropertyMetaTag("og:image:secure_url"),
    },
    { verify: options?.verifyLogo !== false }
  );

  const resolvedCurrency =
    shopifyMeta?.currency ?? countryDetection?.currencyCode ?? null;

  const info: ShopInfo = {
    name: name || shopifyMeta?.name || slug,
    domain: sanitizeDomain(baseUrl),
    slug,
    title: title || null,
    description: description || shopifyMeta?.description || null,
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
    currency: resolvedCurrency,
    ...(shopifyMeta
      ? {
          shipsToCountries: shopifyMeta.shipsToCountries,
          shipsWorldwide: shopifyMeta.shipsWorldwide,
          publishedProductsCount: shopifyMeta.publishedProductsCount,
          publishedCollectionsCount: shopifyMeta.publishedCollectionsCount,
        }
      : {}),
  };

  const currencyCode = resolvedCurrency ?? undefined;
  return { info, currencyCode };
}
