import { useClientSettings } from "../hooks/useSettings";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

/**
 * Whether this build offers the opt-in Settings -> Labs toggle for UCSD TritonAI Connect.
 * Stable builds with no relay URL configured return `false`, keeping the row hidden.
 */
export function isUcsdConnectLabsToggleAvailable(): boolean {
  return hasCloudPublicConfig() && resolveCloudPublicConfig().authMode === "ucsd";
}

/**
 * Whether TritonAI Connect UI and background relay discovery are active in this client.
 * - Upstream Clerk builds: matches `hasCloudPublicConfig()`.
 * - UCSD OAuth builds: opt-in via Settings -> Labs -> TritonAI Connect (beta).
 */
export function useCloudConnectEnabled(): boolean {
  const betaEnabled = useClientSettings((settings) => settings.tritonConnectBetaEnabled);
  if (!hasCloudPublicConfig()) {
    return false;
  }
  if (resolveCloudPublicConfig().authMode === "ucsd") {
    return betaEnabled;
  }
  return true;
}
