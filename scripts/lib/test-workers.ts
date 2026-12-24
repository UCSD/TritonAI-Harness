// Vitest defaults to a worker per core, so agents testing at once oversubscribe the machine.
// `--maxWorkers` and `VITEST_MAX_WORKERS` override this. Every config in the root `projects`
// list needs the same value: Vitest rejects projects that disagree on `maxWorkers`.
export const localTestWorkers = process.env.CI ? {} : { maxWorkers: "50%" };
