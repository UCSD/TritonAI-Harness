import { describe, expect, it } from "vite-plus/test";

import { deriveWsBaseUrl, environmentEndpointUrl, normalizeHttpBaseUrl } from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("normalizes HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });

  it("preserves path prefixes when building environment endpoint URLs", () => {
    expect(
      environmentEndpointUrl("https://pod2.david.apps.ucsd.edu/t/abc123", "/oauth/token"),
    ).toBe("https://pod2.david.apps.ucsd.edu/t/abc123/oauth/token");
    expect(
      environmentEndpointUrl("https://pod2.david.apps.ucsd.edu/t/abc123/", "api/assets/1/a.png"),
    ).toBe("https://pod2.david.apps.ucsd.edu/t/abc123/api/assets/1/a.png");
    expect(environmentEndpointUrl("https://example.com/", "/oauth/token")).toBe(
      "https://example.com/oauth/token",
    );
  });
});
