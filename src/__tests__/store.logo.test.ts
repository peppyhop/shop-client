import { extractStoreLogoUrl } from "../client/get-info";
import { createShopOperations } from "../store";

jest.mock("../utils/detect-country", () => ({
  detectShopCountry: jest.fn(async () => ({ country: "IN", currencyCode: "INR" })),
}));

describe("extractStoreLogoUrl", () => {
  const baseUrl = "https://mlada.in/";

  test("prefers Organization.logo JSON-LD over data-src {width} lazysizes templates (mlada.in regression)", () => {
    const html = `
      <main>
        <img class="lazyload" data-src="//mlada.in/cdn/shop/files/1792160185_0_{width}x.jpg?v=2435626407419849661" alt="Banner" />
      </main>
    `;
    const jsonLdEntries = [
      {
        "@context": "https://schema.org",
        "@type": "Organization",
        name: "Mlada",
        logo: "https://mlada.in/cdn/shop/files/Mlada_website_header_bc256126-364e-46fe-b1d2-d8d0a2857fd6.png?v=1703325085&width=476",
        url: "https://mlada.in",
      },
    ];

    expect(
      extractStoreLogoUrl({
        html,
        baseUrl,
        jsonLdEntries,
      })
    ).toBe(
      "https://mlada.in/cdn/shop/files/Mlada_website_header_bc256126-364e-46fe-b1d2-d8d0a2857fd6.png?v=1703325085&width=476"
    );
  });

  test("extracts Organization.logo from ImageObject and @graph and normalizes protocol-relative URLs", () => {
    const jsonLdEntries = [
      {
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebSite", name: "Example" },
          {
            "@type": "Organization",
            logo: {
              "@type": "ImageObject",
              url: "//cdn.shopify.com/s/files/1/logo.png?v=1&amp;width=300",
            },
          },
        ],
      },
    ];

    expect(
      extractStoreLogoUrl({
        html: "",
        baseUrl: "https://example.com/",
        jsonLdEntries,
        ogImage: "https://example.com/hero.jpg",
      })
    ).toBe("https://cdn.shopify.com/s/files/1/logo.png?v=1&width=300");
  });

  test("prefers <header> logo <img> over og:image hero banner when JSON-LD logo is absent", () => {
    const html = `
      <header>
        <a href="/"><img class="header__heading-logo" src="//example.com/cdn/shop/files/brand-logo.png?v=2" alt="Brand Logo" /></a>
      </header>
    `;

    expect(
      extractStoreLogoUrl({
        html,
        baseUrl: "https://example.com/",
        ogImage: "https://example.com/cdn/shop/files/hero-banner.jpg",
      })
    ).toBe("https://example.com/cdn/shop/files/brand-logo.png?v=2");
  });

  test("falls back to og:image:secure_url / og:image and upgrades http to https", () => {
    expect(
      extractStoreLogoUrl({
        html: "<div>No header logo</div>",
        baseUrl: "https://example.com/",
        ogImage: "http://example.com/cdn/shop/files/share.png",
      })
    ).toBe("https://example.com/cdn/shop/files/share.png");
  });

  test("does not match data-src= when looking for real Shopify CDN src= images", () => {
    const html = `
      <img data-src="//example.com/cdn/shop/files/lazy_{width}x.jpg" alt="Lazy" />
      <img src="/cdn/shop/files/real-logo.png?v=1" alt="Real" />
    `;

    expect(
      extractStoreLogoUrl({
        html,
        baseUrl: "https://example.com/",
      })
    ).toBe("https://example.com/cdn/shop/files/real-logo.png?v=1");
  });

  test("resolves {width} template as a last resort instead of returning a broken 404 placeholder", () => {
    const html = `
      <img data-src="//mlada.in/cdn/shop/files/1792160185_0_{width}x.jpg?v=123" alt="Banner" />
    `;

    expect(
      extractStoreLogoUrl({
        html,
        baseUrl,
      })
    ).toBe("https://mlada.in/cdn/shop/files/1792160185_0_400x.jpg?v=123");
  });

  test("rejects data: URIs", () => {
    const html = `<header><img class="logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></header>`;
    expect(
      extractStoreLogoUrl({
        html,
        baseUrl,
      })
    ).toBeNull();
  });

  test("end-to-end ShopOperations.info picks JSON-LD logo over lazysizes data-src", async () => {
    const html = `
      <html>
        <head>
          <meta name="shopify-digital-wallet" content="/72494547231/digital_wallets/dialog">
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Organization",
              "name": "Mlada",
              "logo": "https://mlada.in/cdn/shop/files/Mlada_website_header.png?width=476"
            }
          </script>
        </head>
        <body>
          <img data-src="//mlada.in/cdn/shop/files/1792160185_0_{width}x.jpg?v=1" />
        </body>
      </html>
    `;

    const prevFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      url: "https://mlada.in/",
      text: async () => html,
    }) as unknown as typeof fetch;

    try {
      const ops = createShopOperations({
        baseUrl: "https://mlada.in/",
        storeDomain: "https://mlada.in/",
        validateProductExists: async () => true,
        validateCollectionExists: async () => true,
        validateLinksInBatches: async <T>(items: T[]) => items,
        handleFetchError: (error: unknown) => {
          throw error as Error;
        },
      });
      const info = await ops.info();
      expect(info.logoUrl).toBe(
        "https://mlada.in/cdn/shop/files/Mlada_website_header.png?width=476"
      );
    } finally {
      global.fetch = prevFetch;
    }
  });
});
