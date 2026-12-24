import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { localTestWorkers } from "../../scripts/lib/test-workers.ts";

export default defineConfig({
  test: {
    ...localTestWorkers,
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Same project ceiling as the web and desktop suites that share this code; Harness CI runs
    // these suites in parallel on 4-vCPU runners, where the megabyte approval-text case exceeds 5 s.
    testTimeout: 15_000,
    setupFiles: [
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
  },
});
