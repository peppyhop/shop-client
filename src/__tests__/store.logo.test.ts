import {
  extractStoreLogoCandidates,
  extractStoreLogoUrl,
  resolveStoreLogoUrl,
} from "../client/get-info";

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

  test("matches BEM-underscored logo classes like header__logo-image inside <header>", () => {
    const html = `
      <header id="shopify-section-header">
        <x-header class="header">
          <img src="//www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.png?v=1&amp;width=1500" class="header__logo-image" />
          <img src="//www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.webp?v=2" class="header__logo-image header__logo-image--transparent" />
        </x-header>
      </header>
    `;

    expect(
      extractStoreLogoCandidates({
        html,
        baseUrl: "https://www.rarabarefoot.com/",
        ogImageSecureUrl:
          "https://www.rarabarefoot.com/cdn/shop/files/NEW_ra_LOGO_2.png?v=1",
      })
    ).toEqual([
      "https://www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.png?v=1&width=1500",
      "https://www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.webp?v=2",
      "https://www.rarabarefoot.com/cdn/shop/files/NEW_ra_LOGO_2.png?v=1",
    ]);
  });

  test("ranks standard header logo ahead of transparent/white overlay variant", () => {
    const html = `
      <header>
        <img class="logo__image-transparent" src="//example.com/cdn/shop/files/white-logo.png?v=1" alt="Brand" />
        <img class="logo__image" src="//example.com/cdn/shop/files/dark-logo.png?v=1" alt="Brand" />
      </header>
    `;

    expect(
      extractStoreLogoCandidates({
        html,
        baseUrl: "https://example.com/",
      })
    ).toEqual([
      "https://example.com/cdn/shop/files/dark-logo.png?v=1",
      "https://example.com/cdn/shop/files/white-logo.png?v=1",
    ]);
  });

  test("finds site-logo <img> outside <header> and ignores press/payment/footer logos (rarabarefoot.com regression)", () => {
    const html = `
      <store-header class="header">
        <img src="//www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.webp?v=2" class="header__logo-image header__logo-image--transparent" />
        <img src="//www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.png?v=1&amp;width=1500" class="header__logo-image" />
      </store-header>
      <section>
        <img src="//www.rarabarefoot.com/cdn/shop/files/yourstory-logo-png.png" alt="Press Logo" />
        <img src="https://cdn.shopify.com/s/files/1/Dummy_Logo.png" alt="Razorpay" />
      </section>
      <footer>
        <img class="logo__image" src="//www.rarabarefoot.com/cdn/shop/files/footer-white.png" alt="Footer" />
      </footer>
    `;

    const candidates = extractStoreLogoCandidates({
      html,
      baseUrl: "https://www.rarabarefoot.com/",
      ogImageSecureUrl:
        "https://www.rarabarefoot.com/cdn/shop/files/NEW_ra_LOGO_2.png?v=1",
    });

    expect(candidates[0]).toBe(
      "https://www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.png?v=1&width=1500"
    );
    expect(candidates[1]).toBe(
      "https://www.rarabarefoot.com/cdn/shop/files/2_-_Copy_2.webp?v=2"
    );
    expect(candidates[2]).toBe(
      "https://www.rarabarefoot.com/cdn/shop/files/NEW_ra_LOGO_2.png?v=1"
    );
    expect(candidates).not.toContain(
      "https://www.rarabarefoot.com/cdn/shop/files/yourstory-logo-png.png"
    );
    expect(candidates).not.toContain(
      "https://cdn.shopify.com/s/files/1/Dummy_Logo.png"
    );
    expect(candidates).not.toContain(
      "https://www.rarabarefoot.com/cdn/shop/files/footer-white.png"
    );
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

  test("falls back to apple-touch-icon before arbitrary /cdn/shop/ images", () => {
    const html = `
      <head>
        <link rel="apple-touch-icon" href="//example.com/cdn/shop/files/touch-icon.png?v=1" />
      </head>
      <main>
        <img src="//example.com/cdn/shop/files/product-hero.jpg" alt="Hero" />
      </main>
    `;

    expect(
      extractStoreLogoCandidates({
        html,
        baseUrl: "https://example.com/",
      })
    ).toEqual([
      "https://example.com/cdn/shop/files/touch-icon.png?v=1",
      "https://example.com/cdn/shop/files/product-hero.jpg",
    ]);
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
});

describe("resolveStoreLogoUrl", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test("skips dead 404 OnlineStore JSON-LD logo and falls through to working Organization logo (sundaystory.in regression)", async () => {
    const deadUrl =
      "https://cdn.shopify.com/s/files/1/0909/6328/0241/files/Square_Logo_dead.png";
    const workingUrl =
      "https://sundaystory.in/cdn/shop/files/SecondaryLogo.png?v=1779103661&width=200";

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === deadUrl) {
        return new Response("Not Found", {
          status: 404,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url === workingUrl) {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const resolved = await resolveStoreLogoUrl({
      html: `<header><img class="logo__image" src="${workingUrl}" /></header>`,
      baseUrl: "https://sundaystory.in/",
      jsonLdEntries: [
        { "@type": "OnlineStore", logo: deadUrl },
        { "@type": "Organization", logo: workingUrl },
      ],
    });

    expect(resolved).toBe(workingUrl);
  });

  test("rejects HTTP 200 soft-404 responses with text/html content-type", async () => {
    const soft404Url = "https://example.com/cdn/shop/files/deleted.png";
    const validUrl = "https://example.com/cdn/shop/files/live.png";

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === soft404Url) {
        return new Response("<html>404</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(null, {
        status: 200,
        headers: { "content-type": "image/webp" },
      });
    }) as unknown as typeof fetch;

    const resolved = await resolveStoreLogoUrl({
      html: "",
      baseUrl: "https://example.com/",
      jsonLdEntries: [{ "@type": "Organization", logo: soft404Url }],
      ogImage: validUrl,
    });

    expect(resolved).toBe(validUrl);
  });

  test("falls back to GET when HEAD returns 405 Method Not Allowed", async () => {
    const logoUrl = "https://example.com/cdn/shop/files/logo.png";

    global.fetch = jest.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "HEAD") {
          return new Response(null, { status: 405 });
        }
        return new Response(null, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
    ) as unknown as typeof fetch;

    const resolved = await resolveStoreLogoUrl({
      html: "",
      baseUrl: "https://example.com/",
      ogImage: logoUrl,
    });

    expect(resolved).toBe(logoUrl);
  });

  test("returns null when every candidate definitively fails with 404", async () => {
    global.fetch = jest.fn(async () => {
      return new Response("Not Found", {
        status: 404,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;

    const resolved = await resolveStoreLogoUrl({
      html: `<header><img class="logo" src="https://example.com/cdn/shop/files/gone.png" /></header>`,
      baseUrl: "https://example.com/",
      ogImage: "https://example.com/cdn/shop/files/also-gone.png",
    });

    expect(resolved).toBeNull();
  });

  test("falls back to highest-priority candidate when probes fail due to transient network error", async () => {
    const logoUrl = "https://example.com/cdn/shop/files/logo.png";

    global.fetch = jest.fn(async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;

    const resolved = await resolveStoreLogoUrl({
      html: "",
      baseUrl: "https://example.com/",
      ogImage: logoUrl,
    });

    expect(resolved).toBe(logoUrl);
  });
});
