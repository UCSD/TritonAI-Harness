import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });

  describe("browser origins", () => {
    beforeEach(() => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
      vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    });

    it.each(["https://example.com", "https://nightly.app.example.com:443"])(
      "enables production auth on the configured root and subdomains: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(true);
      },
    );

    it.each(["http://localhost:3773", "https://machine.example.ts.net"])(
      "disables production auth on private browser origins: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each(["http://app.example.com:443", "https://app.example.com:3773"])(
      "rejects unsupported schemes and ports even on the configured domain: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each(["https://notexample.com", "https://example.com.evil.test"])(
      "rejects domain lookalikes: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each([
      ["https://tenant.clerk.accounts.dev", true],
      ["https://other.clerk.accounts.dev", false],
    ])("keeps a provider hostname scoped to its own instance: %s", (origin, expected) => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("tenant.clerk.accounts.dev$")}`);
      vi.stubGlobal("window", { location: new URL(origin) });

      expect(hasCloudPublicConfig()).toBe(expected);
    });

    it("keeps production keys available in the Electron auth shell", () => {
      vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

      expect(hasCloudPublicConfig()).toBe(true);
    });
  });

  describe("UCSD OAuth mode", () => {
    it("defaults to UCSD auth and t3_relay when a relay URL is configured without Clerk keys", () => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "");
      vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://pod2.david.apps.ucsd.edu");
      vi.stubGlobal("window", { location: new URL("http://localhost:3773") });

      expect(hasCloudPublicConfig()).toBe(true);
      expect(resolveCloudPublicConfig()).toMatchObject({
        authMode: "ucsd",
        managedEndpointProviderKind: "t3_relay",
        relayUrl: "https://pod2.david.apps.ucsd.edu",
      });
    });

    it("honors explicit VITE_CLOUD_AUTH_MODE=ucsd even if Clerk keys are present", () => {
      vi.stubEnv("VITE_CLOUD_AUTH_MODE", "ucsd");
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
      vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://pod2.david.apps.ucsd.edu");
      vi.stubGlobal("window", { location: new URL("https://harness.david.apps.ucsd.edu") });

      expect(hasCloudPublicConfig()).toBe(true);
      expect(resolveCloudPublicConfig()).toMatchObject({
        authMode: "ucsd",
        managedEndpointProviderKind: "t3_relay",
      });
    });

    it("rejects insecure non-loopback relay URLs in UCSD mode", () => {
      vi.stubEnv("VITE_CLOUD_AUTH_MODE", "ucsd");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://pod2.david.apps.ucsd.edu");

      expect(hasCloudPublicConfig()).toBe(false);
    });

    it("disables UCSD cloud auth on a backend-less hosted static app", () => {
      vi.stubEnv("VITE_CLOUD_AUTH_MODE", "ucsd");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://pod2.david.apps.ucsd.edu");
      vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "latest");
      vi.stubGlobal("window", { location: new URL("https://app.t3.codes") });

      expect(hasCloudPublicConfig()).toBe(false);
    });
  });
});
