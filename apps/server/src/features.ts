import {
  isFeatureAvailable as isAvailable,
  resolveFeatureEnvironment,
  type FeatureId,
} from "@t3tools/shared/features";

import packageJson from "../package.json" with { type: "json" };
import type { ServerConfig } from "./config.ts";

export function isFeatureAvailable(
  feature: FeatureId,
  config: Pick<ServerConfig["Service"], "devUrl">,
): boolean {
  return isAvailable(
    feature,
    resolveFeatureEnvironment({
      version: packageJson.version,
      development: config.devUrl !== undefined,
    }),
  );
}
