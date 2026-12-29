import {
  clerkFrontendApiHostnameFromPublishableKey,
  relayClerkTokenOptions,
} from "@t3tools/shared/relayAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";

import { isHostedStaticApp } from "../hostedPairing";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("T3CODE_CLERK_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export type CloudAuthMode = "clerk" | "ucsd";

export interface CloudPublicConfig {
  readonly authMode: CloudAuthMode | null;
  readonly managedEndpointProviderKind: "cloudflare_tunnel" | "t3_relay";
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function resolveCloudPublicConfig(): CloudPublicConfig {
  const clerkPublishableKey = trimNonEmpty(
    import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined,
  );
  const clerkJwtTemplate = trimNonEmpty(
    import.meta.env.VITE_CLERK_JWT_TEMPLATE as string | undefined,
  );
  const relayUrl = normalizeSecureRelayUrl(
    (import.meta.env.VITE_T3CODE_RELAY_URL as string | undefined) ?? "",
  );
  const explicitAuthMode = trimNonEmpty(
    import.meta.env.VITE_CLOUD_AUTH_MODE as string | undefined,
  )?.toLowerCase();
  const hasClerk = Boolean(clerkPublishableKey && clerkJwtTemplate);
  const authMode: CloudAuthMode | null = !relayUrl
    ? null
    : explicitAuthMode === "ucsd"
      ? "ucsd"
      : explicitAuthMode === "clerk"
        ? hasClerk
          ? "clerk"
          : null
        : hasClerk
          ? "clerk"
          : "ucsd";

  return {
    authMode,
    managedEndpointProviderKind: authMode === "ucsd" ? "t3_relay" : "cloudflare_tunnel",
    clerkPublishableKey,
    clerkJwtTemplate,
    relayUrl,
    relayTracing: {
      tracesUrl: normalizeSecureUrl(
        (import.meta.env.VITE_RELAY_OTLP_TRACES_URL as string | undefined) ?? "",
      ),
      tracesDataset: trimNonEmpty(
        import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET as string | undefined,
      ),
      tracesToken: trimNonEmpty(import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN as string | undefined),
    },
  };
}

let desktopRelayTelemetry: boolean | null = null;
let serverRelayTelemetry: boolean | null = null;

export function setServerRelayTelemetry(allowed: boolean | null): void {
  serverRelayTelemetry = allowed;
}

export function relayTelemetryEnabled(): boolean | null {
  if (typeof window === "undefined") return true;
  if (window.desktopBridge) {
    desktopRelayTelemetry ??= window.desktopBridge.getRelayTelemetryEnabled();
    return desktopRelayTelemetry;
  }
  return serverRelayTelemetry ?? (isHostedStaticApp() ? true : null);
}

export function resolveRelayTracingConfig() {
  // The relay exporter is created during module initialization, so this must be synchronous.
  if (relayTelemetryEnabled() === false) {
    return null;
  }
  const { relayTracing } = resolveCloudPublicConfig();
  return relayTracing.tracesUrl && relayTracing.tracesDataset && relayTracing.tracesToken
    ? {
        tracesUrl: relayTracing.tracesUrl,
        tracesDataset: relayTracing.tracesDataset,
        tracesToken: relayTracing.tracesToken,
      }
    : null;
}

export function hasCloudPublicConfig(): boolean {
  const config = resolveCloudPublicConfig();
  if (!config.relayUrl || !config.authMode) {
    return false;
  }
  if (config.authMode === "ucsd") {
    // UCSD OAuth runs through a Harness backend (desktop, local web, or DSMLP), not a backend-less static hosted app.
    return !isHostedStaticApp();
  }
  if (!config.clerkPublishableKey || !config.clerkJwtTemplate) {
    return false;
  }

  // Electron has its own auth runtime; development keys also support private browser origins.
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !config.clerkPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }

  try {
    // Custom Frontend API hosts use clerk.<production domain>.
    const domain = clerkFrontendApiHostnameFromPublishableKey(config.clerkPublishableKey).replace(
      /^clerk\./u,
      "",
    );
    const { hostname, protocol, port } = window.location;
    return (
      protocol === "https:" &&
      port === "" &&
      (hostname === domain || hostname.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

export function resolveRelayClerkTokenOptions() {
  const { clerkJwtTemplate } = resolveCloudPublicConfig();
  if (!clerkJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(clerkJwtTemplate);
}
