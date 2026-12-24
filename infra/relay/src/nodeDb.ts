// @effect-diagnostics nodeBuiltinImport:off - Uses Node filesystem and URL APIs to locate and apply PGlite SQL migrations.
// @effect-diagnostics globalDate:off - Records migration timestamps inside plain async PGlite startup before Effect services run.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PgClient as PgClientTag, type PgClient } from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlError from "effect/sql/SqlError";

import * as RelayDb from "./db.ts";

class PgliteTransactionDepth extends Context.Reference<number>(
  "t3code-relay/nodeDb/PgliteTransactionDepth",
  { defaultValue: () => 0 },
) {}

export interface NodeRelayDbOptions {
  /** Directory path for persistent PGlite storage, or undefined / ":memory:" for in-memory. */
  readonly dataDir?: string | undefined;
  /** Path to `migrations/postgres` directory. Defaults to `../migrations/postgres`. */
  readonly migrationsDir?: string | undefined;
}

function defaultMigrationsDir(): string {
  const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const candidates = [
    NodePath.resolve(here, "../migrations/postgres"),
    NodePath.resolve(here, "./migrations/postgres"),
    NodePath.resolve(process.cwd(), "migrations/postgres"),
    NodePath.resolve(process.cwd(), "infra/relay/migrations/postgres"),
  ];
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

async function applyMigrations(pg: PGlite, migrationsDir: string): Promise<void> {
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS relay_pglite_migrations (
      name text PRIMARY KEY,
      applied_at text NOT NULL
    );
  `);

  const applied = new Set(
    (await pg.query<{ name: string }>("SELECT name FROM relay_pglite_migrations")).rows.map(
      (row) => row.name,
    ),
  );

  const entries = NodeFS.readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();

  for (const name of entries) {
    if (applied.has(name)) {
      continue;
    }
    const sqlPath = NodePath.join(migrationsDir, name, "migration.sql");
    if (!NodeFS.existsSync(sqlPath)) {
      continue;
    }
    const migrationSql = NodeFS.readFileSync(sqlPath, "utf8");
    await pg.exec(migrationSql);
    await pg.query(
      "INSERT INTO relay_pglite_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [name, new Date().toISOString()],
    );
  }
}

function toSqlError(cause: unknown): SqlError.SqlError {
  return new SqlError.SqlError({
    reason: new SqlError.UnknownError({ cause }),
  });
}

const execSql = Effect.fn("NodeRelayDb.execSql")(function (
  pg: PGlite,
  statement: string,
): Effect.Effect<void, SqlError.SqlError> {
  return Effect.tryPromise({
    try: async () => {
      await pg.exec(statement);
    },
    catch: toSqlError,
  });
});

function makePglitePgClient(pg: PGlite): PgClient {
  const semaphore = Semaphore.makeUnsafe(1);
  let savepointCounter = 0;

  const withConnectionPermit = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(PgliteTransactionDepth, (depth) =>
      depth > 0 ? effect : semaphore.withPermit(effect),
    );

  const runQuery = <T>(
    sqlText: string,
    params: ReadonlyArray<unknown> | undefined,
    rowMode: "array" | "object",
  ): Effect.Effect<Array<T>, SqlError.SqlError> =>
    withConnectionPermit(
      Effect.tryPromise({
        try: async () => {
          const result = await pg.query<T>(
            sqlText,
            params ? [...params] : [],
            rowMode === "array" ? { rowMode: "array" } : { rowMode: "object" },
          );
          return result.rows;
        },
        catch: toSqlError,
      }),
    );

  const withTransaction = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SqlError.SqlError, R> =>
    Effect.flatMap(PgliteTransactionDepth, (depth): Effect.Effect<A, E | SqlError.SqlError, R> => {
      if (depth === 0) {
        return semaphore.withPermit(
          Effect.uninterruptibleMask((restore) =>
            execSql(pg, "BEGIN").pipe(
              Effect.andThen(
                restore(Effect.provideService(effect, PgliteTransactionDepth, 1)).pipe(Effect.exit),
              ),
              Effect.flatMap((exit): Effect.Effect<A, E | SqlError.SqlError> =>
                Exit.isSuccess(exit)
                  ? execSql(pg, "COMMIT").pipe(Effect.as(exit.value))
                  : execSql(pg, "ROLLBACK").pipe(
                      Effect.ignore,
                      Effect.andThen(Effect.failCause(exit.cause)),
                    ),
              ),
            ),
          ),
        );
      }

      const savepoint = `t3_sp_${++savepointCounter}`;
      return Effect.uninterruptibleMask((restore) =>
        execSql(pg, `SAVEPOINT ${savepoint}`).pipe(
          Effect.andThen(
            restore(Effect.provideService(effect, PgliteTransactionDepth, depth + 1)).pipe(
              Effect.exit,
            ),
          ),
          Effect.flatMap((exit): Effect.Effect<A, E | SqlError.SqlError> =>
            Exit.isSuccess(exit)
              ? execSql(pg, `RELEASE SAVEPOINT ${savepoint}`).pipe(Effect.as(exit.value))
              : execSql(pg, `ROLLBACK TO SAVEPOINT ${savepoint}`).pipe(
                  Effect.ignore,
                  Effect.andThen(Effect.failCause(exit.cause)),
                ),
          ),
        ),
      );
    });

  const unsafe = (sqlText: string, params?: ReadonlyArray<unknown>) => {
    const asObjects = runQuery<Record<string, unknown>>(sqlText, params, "object");
    const asArrays = runQuery<Array<unknown>>(sqlText, params, "array");
    return Object.assign(asObjects, {
      values: asArrays,
      withoutTransform: asObjects,
      raw: asObjects,
    });
  };

  return {
    unsafe,
    withTransaction,
  } as unknown as PgClient;
}

export const layerNodeRelayDb = (options: NodeRelayDbOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const dataDir =
        options.dataDir && options.dataDir !== ":memory:" ? options.dataDir : undefined;
      if (dataDir) {
        NodeFS.mkdirSync(dataDir, { recursive: true });
      }
      const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();
      const pg = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const client = dataDir ? await PGlite.create(dataDir) : await PGlite.create();
          await applyMigrations(client, migrationsDir);
          return client;
        }),
        (client) => Effect.promise(() => client.close()),
      );
      const pgClient = makePglitePgClient(pg);
      const db = yield* PgDrizzle.makeWithDefaults().pipe(
        Effect.provideService(PgClientTag, pgClient),
      );
      return RelayDb.RelayTransactions.layer.pipe(
        Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, db as RelayDb.RelayDb["Service"])),
      );
    }),
  );
