import { describe, expect, it, vi } from "vite-plus/test";

import { resolveCloudAuthMode, resolveCloudPublicConfig } from "./publicConfig";

const DEFAULT_ACCOUNT_SERVICE_URL = "https://23ys8aak93.execute-api.us-west-2.amazonaws.com";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    expect(
      resolveCloudPublicConfig({
        clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
        relay: { url: "http://relay.example.test" },
      }),
    ).toEqual({
      cloudAuth: {
        mode: null,
        accountServiceUrl: DEFAULT_ACCOUNT_SERVICE_URL,
      },
      clerk: {
        publishableKey: "pk_test_example",
        jwtTemplate: "t3-relay",
      },
      relay: {
        url: null,
      },
      observability: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });
});

describe("resolveCloudAuthMode", () => {
  const relay = { url: "https://relay.example.test" };
  const clerk = { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" };
  type Extra = NonNullable<Parameters<typeof resolveCloudPublicConfig>[0]>;

  it.each<[string, Extra, "clerk" | "ucsd" | null]>([
    ["nothing without a relay", { clerk, cloudAuth: { mode: "ucsd" } }, null],
    ["UCSD for a relay alone", { relay }, "ucsd"],
    ["Clerk when its keys are present", { relay, clerk }, "clerk"],
    ["UCSD when Clerk is half configured", { relay, clerk: { ...clerk, jwtTemplate: "" } }, "ucsd"],
    ["UCSD over Clerk when asked", { relay, clerk, cloudAuth: { mode: "ucsd" } }, "ucsd"],
    ["no fallback from a Clerk without keys", { relay, cloudAuth: { mode: "clerk" } }, null],
    [
      "no fallback from a UCSD without a usable service",
      { relay, clerk, cloudAuth: { mode: "ucsd", accountServiceUrl: "http://accounts.test" } },
      null,
    ],
    ["detection for an unknown mode", { relay, cloudAuth: { mode: "other" } }, "ucsd"],
  ])("picks %s", (_name, extra, expected) => {
    expect(resolveCloudAuthMode(resolveCloudPublicConfig(extra))).toBe(expected);
  });

  it("only accepts a bare HTTPS origin for the account service", () => {
    const accountServiceUrl = (value: string) =>
      resolveCloudPublicConfig({ cloudAuth: { accountServiceUrl: value } }).cloudAuth
        .accountServiceUrl;

    expect(accountServiceUrl("https://accounts.example.test/")).toBe(
      "https://accounts.example.test",
    );
    for (const rejected of [
      "disabled",
      "http://accounts.example.test",
      "https://accounts.example.test/v1",
      "https://user:secret@accounts.example.test",
    ]) {
      expect(accountServiceUrl(rejected)).toBeNull();
    }
  });
});
