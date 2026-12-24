import Constants from "expo-constants";
import { relayClerkTokenOptions } from "@t3tools/shared/relayAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";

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

const DEFAULT_ACCOUNT_SERVICE_URL = "https://23ys8aak93.execute-api.us-west-2.amazonaws.com";

export interface CloudPublicConfig {
  readonly cloudAuth: {
    /** The build's requested provider; `resolveCloudAuthMode` decides whether it is usable. */
    readonly mode: string | null;
    readonly accountServiceUrl: string | null;
  };
  readonly clerk: {
    readonly publishableKey: string | null;
    readonly jwtTemplate: string | null;
  };
  readonly relay: {
    readonly url: string | null;
  };
  readonly observability: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

type UntrustedSection<T> = {
  readonly [Key in keyof T]?: unknown;
};

type ExpoExtra =
  | {
      readonly [Section in keyof CloudPublicConfig]?: UntrustedSection<CloudPublicConfig[Section]>;
    }
  | undefined;

function trimNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeSecureUrl(value: unknown): string | null {
  const raw = trimNonEmpty(value);
  if (raw === null) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Null when campus sign-in is switched off or the override is not a bare HTTPS origin. */
function resolveAccountServiceUrl(value: unknown): string | null {
  const raw = trimNonEmpty(value) ?? DEFAULT_ACCOUNT_SERVICE_URL;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" &&
      url.pathname === "/" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

export function resolveCloudPublicConfig(extra: ExpoExtra = Constants.expoConfig?.extra) {
  return {
    cloudAuth: {
      mode: trimNonEmpty(extra?.cloudAuth?.mode)?.toLowerCase() ?? null,
      accountServiceUrl: resolveAccountServiceUrl(extra?.cloudAuth?.accountServiceUrl),
    },
    clerk: {
      publishableKey: trimNonEmpty(extra?.clerk?.publishableKey),
      jwtTemplate: trimNonEmpty(extra?.clerk?.jwtTemplate),
    },
    relay: {
      url: normalizeSecureRelayUrl(trimNonEmpty(extra?.relay?.url) ?? ""),
    },
    observability: {
      tracesUrl: normalizeSecureUrl(extra?.observability?.tracesUrl),
      tracesDataset: trimNonEmpty(extra?.observability?.tracesDataset),
      tracesToken: trimNonEmpty(extra?.observability?.tracesToken),
    },
  } satisfies CloudPublicConfig;
}

/**
 * The sign-in provider this build uses, or null when it ships without a usable relay. Matches the
 * server's and web's rules, so one set of environment variables configures every client.
 */
export function resolveCloudAuthMode(
  config: CloudPublicConfig = resolveCloudPublicConfig(),
): CloudAuthMode | null {
  if (!config.relay.url) return null;
  const clerk = config.clerk.publishableKey && config.clerk.jwtTemplate ? "clerk" : null;
  const ucsd = config.cloudAuth.accountServiceUrl ? "ucsd" : null;
  if (config.cloudAuth.mode === "ucsd") return ucsd;
  if (config.cloudAuth.mode === "clerk") return clerk;
  return clerk ?? ucsd;
}

export function hasCloudPublicConfig(): boolean {
  return resolveCloudAuthMode() !== null;
}

type Configured<T> = {
  readonly [Key in keyof T]: NonNullable<T[Key]>;
};

type TracingPublicConfig = Omit<CloudPublicConfig, "observability"> & {
  readonly observability: Configured<CloudPublicConfig["observability"]>;
};

export function hasTracingPublicConfig(
  config: CloudPublicConfig = resolveCloudPublicConfig(),
): config is TracingPublicConfig {
  return Boolean(
    config.observability.tracesUrl &&
    config.observability.tracesDataset &&
    config.observability.tracesToken,
  );
}

export function resolveRelayClerkTokenOptions() {
  const { jwtTemplate } = resolveCloudPublicConfig().clerk;
  if (!jwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(jwtTemplate);
}
