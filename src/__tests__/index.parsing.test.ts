import { ShopClient } from "../index";

jest.mock("../utils/detect-country", () => ({
  detectShopCountry: jest.fn(async () => ({ country: "US" })),
}));

describe("ShopClient.getInfo parsing", () => {
  const baseUrl = "https://examplestore.com/";

  const html = `
    <meta name="og:site_name" content="Example Store">
    <meta name="description" content="An example description">
    <meta name="shopify-digital-wallet" content="/123456/digital_wallets/dialog">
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

  test("normalizes protocol-relative social URLs and extracts contact links", async () => {
    const shop = new ShopClient(baseUrl);
    const info = await shop.getInfo();

    expect(info.socialLinks.instagram).toBe("https://instagram.com/example");
    expect(info.socialLinks.twitter).toBe("https://www.twitter.com/example");
    expect(info.socialLinks.linkedin).toBe(
      "https://www.linkedin.com/company/example/"
    );

    expect(info.contactLinks.tel).toBe("+1234567890");
    expect(info.contactLinks.email).toBe("support@example.com");
    expect(info.contactLinks.contactPage).toBe("/pages/contact");
  });

  test("extracts og:site_name and og:title from property meta tags and preserves myshopify subdomain", async () => {
    const myshopifyHtml = `
      <meta property="og:site_name" content="Kora Threads">
      <meta property="og:title" content="Kora Threads Official">
      <meta name="shopify-digital-wallet" content="/123456/digital_wallets/dialog">
    `;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: async () => myshopifyHtml,
    }) as unknown as typeof fetch;

    const shop = new ShopClient("https://kora-threads.myshopify.com");
    const info = await shop.getInfo();

    expect(info.name).toBe("Kora Threads");
    expect(info.title).toBe("Kora Threads Official");
    expect(info.slug).toBe("kora-threads");
    expect(info.domain).toBe("kora-threads.myshopify.com");
  });

  test("falls back to myshopify subdomain instead of 'myshopify' when og:site_name is absent", async () => {
    const minimalHtml = `
      <meta name="shopify-digital-wallet" content="/123456/digital_wallets/dialog">
    `;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: async () => minimalHtml,
    }) as unknown as typeof fetch;

    const shop = new ShopClient("https://kora-threads.myshopify.com");
    const info = await shop.getInfo();

    expect(info.name).toBe("kora-threads");
    expect(info.slug).toBe("kora-threads");
    expect(info.domain).toBe("kora-threads.myshopify.com");
  });
});
