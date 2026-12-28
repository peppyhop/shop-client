import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fetchShopifyMeta, parseShopifyMeta, ShopClient } from "../index";
import { discoverStorefrontMarkets } from "../markets";

describe("parseShopifyMeta", () => {
  test("parses India-only store like de-novoo.com/meta.json", () => {
    const parsed = parseShopifyMeta({
      id: 123456,
      name: "De Novoo",
      city: "Jaipur",
      province: "Rajasthan",
      country: "in",
      currency: "inr",
      domain: "de-novoo.com",
      myshopify_domain: "de-novoo.myshopify.com",
      description: "Contemporary womenswear",
      money_format: "Rs. {{amount}}",
      ships_to_countries: ["in"],
      published_products_count: 86,
      published_collections_count: 8,
    });

    expect(parsed).toEqual({
      id: 123456,
      name: "De Novoo",
      city: "Jaipur",
      province: "Rajasthan",
      country: "IN",
      currency: "INR",
      domain: "de-novoo.com",
      myshopifyDomain: "de-novoo.myshopify.com",
      description: "Contemporary womenswear",
      moneyFormat: "Rs. {{amount}}",
      shipsToCountries: ["IN"],
      shipsWorldwide: false,
      publishedProductsCount: 86,
      publishedCollectionsCount: 8,
    });
  });

  test("parses multi-country store like anuki.in/meta.json and separates wildcard '*'", () => {
    const multi = parseShopifyMeta({
      name: "Anuki",
      currency: "INR",
      ships_to_countries: ["US", "IN", "GB", "AE", "in", "BAD"],
      published_products_count: 240,
    });
    expect(multi?.shipsToCountries).toEqual(["AE", "GB", "IN", "US"]);
    expect(multi?.shipsWorldwide).toBe(false);

    const worldwide = parseShopifyMeta({
      name: "Global Shop",
      currency: "USD",
      ships_to_countries: ["US", "*"],
    });
    expect(worldwide?.shipsToCountries).toEqual(["US"]);
    expect(worldwide?.shipsWorldwide).toBe(true);
  });

  test("returns null for empty or non-object payloads", () => {
    expect(parseShopifyMeta(null)).toBeNull();
    expect(parseShopifyMeta([])).toBeNull();
    expect(parseShopifyMeta({})).toBeNull();
  });
});

describe("fetchShopifyMeta, ShopClient.getShopifyMeta & getInfo({ includeMeta })", () => {
  let originalFetch: typeof fetch;
  let metaFetchCount = 0;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    metaFetchCount = 0;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("fetchShopifyMeta fetches /meta.json and degrades cleanly on 404", async () => {
    const okFetch = (async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://de-novoo.com/meta.json");
      return Response.json({
        name: "De Novoo",
        currency: "INR",
        ships_to_countries: ["IN"],
        published_products_count: 90,
      });
    }) as unknown as typeof fetch;

    const meta = await fetchShopifyMeta("de-novoo.com", { fetchImpl: okFetch });
    expect(meta?.shipsToCountries).toEqual(["IN"]);
    expect(meta?.currency).toBe("INR");

    const notFoundFetch = (async () =>
      new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    expect(
      await fetchShopifyMeta("blocked.example.com", { fetchImpl: notFoundFetch })
    ).toBeNull();
    expect(
      await fetchShopifyMeta("not-a-domain", { fetchImpl: notFoundFetch })
    ).toBeNull();
  });

  test("ShopClient.getShopifyMeta caches & dedupes concurrent calls, and getInfo({ includeMeta: true }) merges fields", async () => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = String(input);
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (url.endsWith("/meta.json")) {
        metaFetchCount += 1;
        return Response.json({
          name: "De Novoo",
          currency: "INR",
          ships_to_countries: ["IN"],
          published_products_count: 84,
          published_collections_count: 7,
        });
      }
      return new Response(
        `<!doctype html><html><head><title>De Novoo</title><meta property="og:site_name" content="De Novoo"><meta name="shopify-digital-wallet" content="/123456/digital_wallets/dialog"><script>window.Shopify = { shop: "de-novoo.myshopify.com" };</script></head><body><h1>De Novoo</h1></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }) as unknown as typeof fetch;

    const shop = new ShopClient("https://de-novoo.com");
    const [m1, m2] = await Promise.all([
      shop.getShopifyMeta(),
      shop.getShopifyMeta(),
    ]);
    expect(metaFetchCount).toBe(1);
    expect(m1).toBe(m2);
    expect(m1?.shipsToCountries).toEqual(["IN"]);

    const info = await shop.getInfo({ includeMeta: true, verifyLogo: false });
    expect(info.currency).toBe("INR");
    expect(info.shipsToCountries).toEqual(["IN"]);
    expect(info.shipsWorldwide).toBe(false);
    expect(info.publishedProductsCount).toBe(84);
    expect(info.publishedCollectionsCount).toBe(7);
  });

  test("discoverStorefrontMarkets merges /meta.json ships_to_countries & currency", async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/meta.json")) {
        return Response.json({
          name: "De Novoo",
          currency: "INR",
          ships_to_countries: ["IN"],
        });
      }
      return new Response(
        `<!doctype html><html><head><title>De Novoo</title></head><body></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }) as unknown as typeof fetch;

    const discovered = await discoverStorefrontMarkets("de-novoo.com", {
      fetchImpl: fakeFetch,
    });
    expect(discovered.baseCurrency).toBe("INR");
    expect(discovered.supportedCountries).toEqual(["IN"]);
    expect(discovered.shipsToCountries).toEqual(["IN"]);
    expect(discovered.shipsWorldwide).toBe(false);
  });
});
