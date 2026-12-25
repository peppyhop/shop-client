import { describe, expect, test } from "bun:test";
import {
  fetchCookieMarketProductsPage,
  fetchLocalizedProductPrice,
  fetchSubfolderProductsPage,
  normalizeMarketPathPrefix,
  parseStorefrontMarketsHtml,
} from "../markets";

describe("Shopify Markets discovery & localized pricing", () => {
  test("parses base currency, hreflang subfolders, and Dawn localization selectors", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <link rel="alternate" hreflang="x-default" href="https://examplebrand.com/" />
          <link rel="alternate" hreflang="en-IN" href="https://examplebrand.com/en-in/" />
          <link rel="alternate" hreflang="en-GB" href="https://examplebrand.com/en-gb/" />
          <link rel="alternate" hreflang="de-DE" href="https://examplebrand.com/en-eu/" />
          <link rel="alternate" hreflang="en-US" href="https://otherdomain.com/en-us/" />
          <script>Shopify.currency = {"active":"USD","rate":"1.0"};</script>
        </head>
        <body>
          <form action="/localization" method="post">
            <select name="country_code">
              <option value="IN">India (INR ₹)</option>
              <option value="GB" data-currency="GBP">United Kingdom</option>
              <option value="AU">Australia (AUD $)</option>
            </select>
            <a data-value="CA">Canada (CAD $)</a>
          </form>
        </body>
      </html>
    `;

    const discovered = parseStorefrontMarketsHtml(html, "www.examplebrand.com");
    expect(discovered.baseCurrency).toBe("USD");
    expect(discovered.supportedCountries).toEqual(["AU", "CA", "DE", "GB", "IN"]);
    expect(discovered.subfoldersByCountry).toEqual({
      IN: "/en-in",
      GB: "/en-gb",
      DE: "/en-eu",
    });
    expect(discovered.markets.IN).toEqual({
      currency: "INR",
      mode: "subfolder",
      pathPrefix: "/en-in",
      probeCountry: "IN",
    });
    expect(discovered.markets.EU).toEqual({
      currency: "EUR",
      mode: "subfolder",
      pathPrefix: "/en-eu",
      probeCountry: "DE",
    });
    expect(discovered.markets.AU).toEqual({
      currency: "AUD",
      mode: "cookie",
      probeCountry: "AU",
    });
    expect(discovered.markets.CA).toEqual({
      currency: "CAD",
      mode: "cookie",
      probeCountry: "CA",
    });
  });

  test("normalizes valid subfolder prefixes and rejects unsafe paths", () => {
    expect(normalizeMarketPathPrefix("/EN-IN/")).toBe("/en-in");
    expect(normalizeMarketPathPrefix("/fr")).toBe("/fr");
    expect(normalizeMarketPathPrefix("/")).toBeUndefined();
    expect(normalizeMarketPathPrefix("/products/foo")).toBeUndefined();
  });

  test("fetchSubfolderProductsPage verifies cart currency and maps minor units", async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/en-in/cart.js")) {
        return new Response(JSON.stringify({ currency: "INR" }), { status: 200 });
      }
      if (url.includes("/en-in/products.json")) {
        return new Response(
          JSON.stringify({
            products: [
              {
                id: 101,
                handle: "linen-shirt",
                variants: [
                  { id: 1001, price: "4999.00", compare_at_price: "5999.00", available: true },
                  { id: 1002, price: "5499.00", available: false },
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const res = await fetchSubfolderProductsPage("examplebrand.com", "/en-in", "USD", {
      fetchImpl: fakeFetch,
    });
    expect(res.verifiedCurrency).toBe("INR");
    expect(res.hasNextPage).toBe(false);
    expect(res.items).toEqual([
      {
        platformId: "101",
        handle: "linen-shirt",
        currency: "INR",
        price: 499900,
        compareAtPrice: 599900,
        variantPriceMap: { "1001": 499900, "1002": 549900 },
        available: true,
      },
    ]);
  });

  test("fetchCookieMarketProductsPage rejects unverified currency mismatch", async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/cart.js")) {
        // Store ignored localization cookie and stayed in INR
        return new Response(JSON.stringify({ currency: "INR" }), { status: 200 });
      }
      throw new Error("Should not fetch products.json when currency check fails");
    }) as typeof fetch;

    const res = await fetchCookieMarketProductsPage(
      "examplebrand.com",
      { currency: "USD", mode: "cookie", probeCountry: "US" },
      { fetchImpl: fakeFetch }
    );
    expect(res.verified).toBe(false);
    expect(res.items).toEqual([]);
    expect(res.verifiedCurrency).toBe("INR");
  });

  test("fetchLocalizedProductPrice falls back to POST /localization handshake when raw cookie is ignored", async () => {
    let minted = false;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const cookie = (init?.headers as Record<string, string> | undefined)?.Cookie ?? "";
      if (url.endsWith("/localization") && init?.method === "POST") {
        minted = true;
        return new Response("", {
          status: 302,
          headers: { "set-cookie": "_shopify_y=signed123; Path=/" },
        });
      }
      if (url.endsWith("/cart.js")) {
        return new Response(
          JSON.stringify({ currency: cookie.includes("_shopify_y=signed123") ? "USD" : "INR" }),
          { status: 200 }
        );
      }
      if (url.endsWith("/products/jacket.js")) {
        return new Response(
          JSON.stringify({
            id: 55,
            handle: "jacket",
            available: true,
            price: 18500,
            compare_at_price: 22000,
            variants: [{ id: 551, price: 18500, available: true }],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const item = await fetchLocalizedProductPrice(
      "examplebrand.com",
      "jacket",
      { currency: "USD", mode: "cookie", probeCountry: "US" },
      { fetchImpl: fakeFetch }
    );
    expect(minted).toBe(true);
    expect(item).toEqual({
      platformId: "55",
      handle: "jacket",
      currency: "USD",
      price: 18500,
      compareAtPrice: 22000,
      variantPriceMap: { "551": 18500 },
      available: true,
    });
  });
});
