import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { migrationManifest, runMigrations } from "../Migrations.ts";
import migrateTeamSharing from "./130_TeamSharing.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("130_TeamSharing", (it) => {
  it.effect("adds the column with existing threads shared", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 71 });
      const now = "2026-01-01T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode,
          created_at, updated_at
        ) VALUES (
          'thread-1', 'project-1', 'Existing thread',
          '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', ${now}, ${now}
        )
      `;
      yield* runMigrations();
      const read = sql<{
        readonly teamSharingOffAt: string | null;
        readonly teamSharingResumedAt: string | null;
      }>`
        SELECT team_sharing_off_at AS "teamSharingOffAt", team_sharing_resumed_at AS "teamSharingResumedAt"
        FROM projection_threads WHERE thread_id = 'thread-1'
      `;
      assert.deepEqual(yield* read, [{ teamSharingOffAt: null, teamSharingResumedAt: null }]);
      // Re-running against a database that already has the column keeps its value.
      yield* sql`UPDATE projection_threads SET team_sharing_off_at = ${now} WHERE thread_id = 'thread-1'`;
      yield* migrateTeamSharing;
      assert.deepEqual(yield* read, [{ teamSharingOffAt: now, teamSharingResumedAt: null }]);
    }),
  );
});

// Each unreleased Teams build recorded its migration right after the last id main had shipped.
const previews = [72, 78] as const;
const seedTeamsPreview = Effect.fn("seedTeamsPreview")(function* (previewId: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: previewId - 1 });
  yield* migrateTeamSharing;
  yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${previewId}, 'TeamSharing')`;
});
const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

describe("Teams preview upgrade", () => {
  it.effect.each(previews)(
    "upgrades a preview recorded at %i without losing sharing choices or references",
    (previewId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedTeamsPreview(previewId);
        const now = "2026-10-22T12:00:00.000Z";
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            created_at, updated_at, team_sharing_off_at
          ) VALUES (
            'preview-thread', 'preview-project', 'Private preview work',
            '{"instanceId":"codex","model":"test-model"}', 'full-access', ${now}, ${now}, ${now}
          )
        `;
        yield* sql`INSERT INTO teams_issued_references (id, payload_json) VALUES ('retained-reference', '{"source":"preview"}')`;
        assert.deepEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id >= previewId),
        );
        assert.deepEqual(yield* history, migrationManifest);
        assert.deepEqual(
          yield* sql`SELECT team_sharing_off_at FROM projection_threads WHERE thread_id = 'preview-thread'`,
          [{ team_sharing_off_at: now }],
        );
        assert.deepEqual(yield* sql`SELECT id FROM teams_issued_references`, [
          { id: "retained-reference" },
        ]);
        assert.deepEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(previews)(
    "keeps the preview %i ledger when its history is rejected",
    (previewId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedTeamsPreview(previewId);
        yield* sql`UPDATE effect_sql_migrations SET name = 'UnknownFork' WHERE migration_id = 70`;
        const before = yield* history;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        assert.deepEqual(yield* history, before);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("resumes an upgrade after a later migration fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedTeamsPreview(72);
      yield* sql`INSERT INTO teams_issued_references (id, payload_json) VALUES ('retained-reference', '{}')`;
      yield* sql`CREATE TABLE project_next_step_dismissals (unexpected TEXT)`;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
      yield* sql`DROP TABLE project_next_step_dismissals`;
      yield* runMigrations();
      assert.deepEqual(yield* history, migrationManifest);
      assert.deepEqual(yield* sql`SELECT id FROM teams_issued_references`, [
        { id: "retained-reference" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
