import { describe, expect, it } from "vite-plus/test";
import {
  decodeReverseTunnelFrame,
  decodeReverseTunnelJsonPayload,
  encodeReverseTunnelFrame,
  encodeReverseTunnelJsonFrame,
  extractTunnelSlugFromPath,
  normalizeTunnelPathPrefix,
  parseValidWsSubprotocols,
  ReverseTunnelFrameType,
  sanitizeWsCloseCode,
  truncateWsCloseReason,
  validateReverseTunnelForwardPath,
} from "./reverseTunnelProtocol.ts";

describe("reverseTunnelProtocol", () => {
  it("round-trips binary and JSON tunnel frames", () => {
    const jsonFrame = encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpReqStart, 42, {
      method: "POST",
      path: "/oauth/token",
      headers: [["content-type", "application/x-www-form-urlencoded"]],
      publicOrigin: "https://pod2.david.apps.ucsd.edu",
      publicPrefix: "/t/abc12345",
    });
    const decoded = decodeReverseTunnelFrame(jsonFrame);
    expect(decoded).not.toBeNull();
    expect(decoded?.type).toBe(ReverseTunnelFrameType.HttpReqStart);
    expect(decoded?.streamId).toBe(42);
    expect(decodeReverseTunnelJsonPayload(decoded!.payload)).toEqual({
      method: "POST",
      path: "/oauth/token",
      headers: [["content-type", "application/x-www-form-urlencoded"]],
      publicOrigin: "https://pod2.david.apps.ucsd.edu",
      publicPrefix: "/t/abc12345",
    });

    const rawBytes = new Uint8Array([0, 1, 2, 255, 128]);
    const binFrame = encodeReverseTunnelFrame(ReverseTunnelFrameType.WsBinary, 999, rawBytes);
    const decodedBin = decodeReverseTunnelFrame(binFrame);
    expect(decodedBin?.type).toBe(ReverseTunnelFrameType.WsBinary);
    expect(decodedBin?.streamId).toBe(999);
    expect(Array.from(decodedBin!.payload)).toEqual([0, 1, 2, 255, 128]);
  });

  it("extracts tunnel slugs and preserves forwarded paths and query strings", () => {
    expect(extractTunnelSlugFromPath("/t/env_slug_123/oauth/token?foo=bar")).toEqual({
      slug: "env_slug_123",
      forwardPath: "/oauth/token?foo=bar",
      publicPrefix: "/t/env_slug_123",
    });
    expect(extractTunnelSlugFromPath("/t/env_slug_123")).toEqual({
      slug: "env_slug_123",
      forwardPath: "/",
      publicPrefix: "/t/env_slug_123",
    });
    expect(extractTunnelSlugFromPath("/v1/environments")).toBeNull();
    expect(extractTunnelSlugFromPath("/t/../etc/passwd")).toBeNull();
  });

  it("extracts RFC 8414 and RFC 9728 well-known discovery paths for path-prefixed tunnels", () => {
    expect(
      extractTunnelSlugFromPath("/.well-known/oauth-authorization-server/t/env_slug_123", {
        allowWellKnownDiscovery: true,
      }),
    ).toEqual({
      slug: "env_slug_123",
      forwardPath: "/.well-known/oauth-authorization-server",
      publicPrefix: "/t/env_slug_123",
    });
    expect(
      extractTunnelSlugFromPath("/.well-known/openid-configuration/t/env_slug_123", {
        allowWellKnownDiscovery: true,
      }),
    ).toEqual({
      slug: "env_slug_123",
      forwardPath: "/.well-known/oauth-authorization-server",
      publicPrefix: "/t/env_slug_123",
    });
    expect(
      extractTunnelSlugFromPath("/.well-known/oauth-protected-resource/t/env_slug_123/mcp", {
        allowWellKnownDiscovery: true,
      }),
    ).toEqual({
      slug: "env_slug_123",
      forwardPath: "/.well-known/oauth-protected-resource/mcp",
      publicPrefix: "/t/env_slug_123",
    });
    // Without opt-in (e.g., WebSocket upgrades), well-known paths are not matched.
    expect(
      extractTunnelSlugFromPath("/.well-known/oauth-authorization-server/t/env_slug_123"),
    ).toBeNull();
    // Root relay well-known routes stay on the relay control plane.
    expect(
      extractTunnelSlugFromPath("/.well-known/oauth-authorization-server", {
        allowWellKnownDiscovery: true,
      }),
    ).toBeNull();
    expect(
      extractTunnelSlugFromPath("/.well-known/oauth-authorization-server/t/env_slug_123/extra", {
        allowWellKnownDiscovery: true,
      }),
    ).toBeNull();
  });

  it("validates normalized tunnel path prefixes", () => {
    expect(normalizeTunnelPathPrefix("/t/abc123/")).toBe("/t/abc123");
    expect(normalizeTunnelPathPrefix("/t/abc/../def")).toBeNull();
    expect(normalizeTunnelPathPrefix("t/abc")).toBeNull();
  });

  it("blocks protocol-relative and backslash forward paths", () => {
    expect(extractTunnelSlugFromPath("/t/env_slug_123//169.254.169.254/latest")).toBeNull();
    expect(extractTunnelSlugFromPath("/t/env_slug_123/\\evil.test/x")).toBeNull();
    expect(validateReverseTunnelForwardPath("//evil.test/foo")).toBeNull();
    expect(validateReverseTunnelForwardPath("/\\evil.test/foo")).toBeNull();
    expect(validateReverseTunnelForwardPath("/oauth/token?x=1")).toBe("/oauth/token?x=1");
  });

  it("sanitizes reserved WebSocket close codes, truncates multibyte close reasons by UTF-8 bytes, and validates subprotocols", () => {
    expect(sanitizeWsCloseCode(1000)).toBe(1000);
    expect(sanitizeWsCloseCode(1005)).toBe(1000);
    expect(sanitizeWsCloseCode(1006)).toBe(1011);
    expect(sanitizeWsCloseCode(1015)).toBe(1000);
    expect(sanitizeWsCloseCode(2500)).toBe(1000);
    expect(sanitizeWsCloseCode(4001)).toBe(4001);

    const emojiReason = "🔥".repeat(50); // 200 UTF-8 bytes
    const truncated = truncateWsCloseReason(emojiReason);
    expect(new TextEncoder().encode(truncated).byteLength).toBeLessThanOrEqual(123);
    expect(truncated.length).toBeGreaterThan(0);

    expect(parseValidWsSubprotocols(undefined)).toEqual([]);
    expect(parseValidWsSubprotocols("json, rpc.v1")).toEqual(["json", "rpc.v1"]);
    expect(parseValidWsSubprotocols("dup, dup")).toBeNull();
    expect(parseValidWsSubprotocols("bad proto")).toBeNull();
  });
});
