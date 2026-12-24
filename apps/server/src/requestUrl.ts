// @effect-diagnostics nodeBuiltinImport:off - Constant-time secret verification for local reverse-tunnel prefix forwarding.
import * as NodeCrypto from "node:crypto";
import {
  normalizeTunnelPathPrefix,
  REVERSE_TUNNEL_PREFIX_AUTH_HEADER,
  REVERSE_TUNNEL_PREFIX_HEADER,
} from "@t3tools/shared/reverseTunnelProtocol";
import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

let reverseTunnelPrefixAuthSecret: Buffer | null = null;

/**
 * Registers the in-process shared secret that the local `ReverseTunnelConnector` sends in
 * `x-t3-tunnel-prefix-auth` so `requestUrl` only honors `x-forwarded-prefix` from our own
 * reverse-tunnel forwarder (preventing external DPoP `htu` prefix spoofing).
 */
export function registerReverseTunnelPrefixAuth(secret: string): void {
  reverseTunnelPrefixAuthSecret = Buffer.from(secret, "utf8");
}

function isAuthorizedTunnelPrefixHeader(headerValue: string | undefined): boolean {
  if (!reverseTunnelPrefixAuthSecret || !headerValue) {
    return false;
  }
  const provided = Buffer.from(headerValue, "utf8");
  return (
    provided.length === reverseTunnelPrefixAuthSecret.length &&
    NodeCrypto.timingSafeEqual(provided, reverseTunnelPrefixAuthSecret)
  );
}

function authorizedTunnelPrefix(request: HttpServerRequest.HttpServerRequest): string {
  const rawPrefix = request.headers[REVERSE_TUNNEL_PREFIX_HEADER];
  if (
    typeof rawPrefix !== "string" ||
    !isAuthorizedTunnelPrefixHeader(request.headers[REVERSE_TUNNEL_PREFIX_AUTH_HEADER])
  ) {
    return "";
  }
  return normalizeTunnelPathPrefix(rawPrefix) ?? "";
}

/**
 * Returns the public base URL (`origin` + any authenticated reverse-tunnel path prefix such as
 * `/t/<slug>`) for constructing externally reachable OAuth, MCP, and metadata URLs.
 */
export const requestBaseOrigin = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<string> =>
  HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  ).pipe(Option.map((url) => `${url.origin}${authorizedTunnelPrefix(request)}`));

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https` and authenticated
 * `X-Forwarded-Prefix` headers from the local reverse-tunnel connector. Effect 4.1
 * stopped reading forwarded headers, but TLS-terminating proxies and path-routed
 * reverse tunnels rely on them for OAuth, DPoP (`htu`) and pairing URLs.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  ).pipe(
    Option.map((url) => {
      const prefix = authorizedTunnelPrefix(request);
      if (!prefix) {
        return url;
      }
      if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
        return url;
      }
      const next = new URL(url.toString());
      next.pathname = `${prefix}${url.pathname.startsWith("/") ? url.pathname : `/${url.pathname}`}`;
      return next;
    }),
  );
