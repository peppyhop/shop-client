import { createShopOperations } from "../store";

jest.mock("../utils/detect-country", () => ({
  detectShopCountry: jest.fn(async () => ({ country: "US" })),
}));

describe("ShopOperations.info parsing", () => {
  const baseUrl = "https://examplestore.com/";

  const html = `
    <meta name="og:site_name" content="Example Store">
    <meta property="og:title" content="Example OG Title">
    <meta name="description" content="An example description">
    <meta name="twitter:description" content="An example twitter description">
    <meta name="shopify-digital-wallet" content="/123456/digital_wallets/dialog">
    <link rel="canonical" href="https://examplestore.com/">
    <a href="//instagram.com/example">Instagram</a>
    <a href="https://www.twitter.com/example">Twitter</a>
    <a href="https://www.linkedin.com/company/example/">LinkedIn</a>
    <a href="/pages/contact">Contact Us</a>
    <a href="mailto:support@example.com">Email</a>
    <a href="tel:+1234567890">Call</a>
    <script type="application/ld+json">{"name":"Example"}</script>
  `;

  beforeEach(() => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      text: async () => html,
    }) as unknown as Response;
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    (global.fetch as unknown as jest.Mock | undefined)?.mockReset();
  });

  test("parses social links including protocol-relative and normalizes to https", async () => {
    const ops = createShopOperations({
      baseUrl,
      storeDomain: baseUrl,
      validateProductExists: async () => true,
      validateCollectionExists: async () => true,
      validateLinksInBatches: async <T>(items: T[]) => items,
      handleFetchError: (error: unknown) => {
        throw error as Error;
      },
    });

    const info = await ops.info();
    expect(info.socialLinks).toBeDefined();
    expect(info.socialLinks.instagram).toBe("https://instagram.com/example");
    expect(info.socialLinks.twitter).toBe("https://www.twitter.com/example");
    expect(info.socialLinks.linkedin).toBe(
      "https://www.linkedin.com/company/example/"
    );
  });

  test("parses contact links for tel, mailto, and contact page", async () => {
    const ops = createShopOperations({
      baseUrl,
      storeDomain: baseUrl,
      validateProductExists: async () => true,
      validateCollectionExists: async () => true,
      validateLinksInBatches: async <T>(items: T[]) => items,
      handleFetchError: (error: unknown) => {
        throw error as Error;
      },
    });

    const info = await ops.info();
    expect(info.contactLinks.tel).toBe("+1234567890");
    expect(info.contactLinks.email).toBe("support@example.com");
    expect(info.contactLinks.contactPage).toBe("/pages/contact");
  });

  test("returns seo parsed from store homepage html", async () => {
    const ops = createShopOperations({
      baseUrl,
      storeDomain: baseUrl,
      validateProductExists: async () => true,
      validateCollectionExists: async () => true,
      validateLinksInBatches: async <T>(items: T[]) => items,
      handleFetchError: (error: unknown) => {
        throw error as Error;
      },
    });

    const seo = await ops.getSeo();
    expect(seo).toBeDefined();
    expect(seo.title).toBe("Example OG Title");
    expect(seo.description).toBe("An example description");
    expect(seo.canonical).toBe("https://examplestore.com/");
    expect(seo.meta["shopify-digital-wallet"]).toBe(
      "/123456/digital_wallets/dialog"
    );
  });

  test("prefers Organization.logo from JSON-LD over lazysizes data-src templates", async () => {
    const mladaHtml = `
      <meta name="shopify-digital-wallet" content="/72494547231/digital_wallets/dialog">
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"Organization","name":"Mlada","logo":"https://mlada.in/cdn/shop/files/Mlada_website_header.png?width=476"}
      </script>
      <img data-src="//mlada.in/cdn/shop/files/1792160185_0_{width}x.jpg?v=1">
    `;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: async () => mladaHtml,
    }) as unknown as typeof fetch;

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
  });
});
