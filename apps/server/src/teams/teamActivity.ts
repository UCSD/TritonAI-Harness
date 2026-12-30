import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Auxiliary models may summarize accepted conversation history, but must not become
 * another delivery route for a held Teams prompt. `m` is a harness_activity_messages
 * row. A root-run acceptance only covers its own user message: protected steering
 * text without individual acceptance evidence stays excluded.
 */
export const auxiliaryMessageCondition = (sql: SqlClient.SqlClient) => sql`(
  m.role <> 'user'
  OR NOT EXISTS (
    SELECT 1 FROM teams_message_contexts context WHERE context.message_id = m.message_id
  )
  OR EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_run_attempts attempt
      ON attempt.run_id = run.run_id AND attempt.thread_id = run.thread_id
    JOIN orchestration_v2_projection_provider_turns provider_turn
      ON provider_turn.run_attempt_id = attempt.attempt_id AND provider_turn.thread_id = run.thread_id
    WHERE run.run_id = m.turn_id AND run.thread_id = m.thread_id
      AND json_extract(run.payload_json, '$.userMessageId') = m.message_id
      AND (provider_turn.started_at IS NOT NULL
        OR json_extract(provider_turn.payload_json, '$.nativeTurnRef.nativeId') IS NOT NULL)
  )
)`;

/**
 * How thread `t`, a harness_activity_threads row, stands for team sharing. Side chats, delegated
 * tasks and workflow steps are part of the thread they were started from, so its Don't share and
 * its deletion cover them. A fork stands alone: it only copies the choice when it is made.
 */
export const teamSharingOf = (sql: SqlClient.SqlClient) => {
  const line = sql`WITH RECURSIVE line(thread_id) AS (
    SELECT t.thread_id
    UNION
    SELECT json_extract(part.payload_json, '$.lineage.parentThreadId')
    FROM line JOIN orchestration_v2_projection_threads part ON part.thread_id = line.thread_id
    WHERE json_extract(part.payload_json, '$.lineage.parentThreadId') IS NOT NULL
      AND (json_extract(part.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        OR json_extract(part.payload_json, '$.lineage.sideChat') = 1
        OR json_extract(part.payload_json, '$.lineage.workflowStep') = 1)
  )`;
  const owners = sql`line JOIN orchestration_v2_projection_threads owner
    ON owner.thread_id = line.thread_id`;
  return {
    off: sql`(t.team_sharing_off_at IS NOT NULL OR EXISTS (${line} SELECT 1 FROM ${owners}
      WHERE json_extract(owner.payload_json, '$.teamSharingOffAt') IS NOT NULL))`,
    deleted: sql`(t.deleted_at IS NOT NULL OR EXISTS (${line} SELECT 1 FROM ${owners}
      WHERE owner.deleted_at IS NOT NULL))`,
    /** The last Share this thread that covers it; work from before that stays out. */
    resumedAt: sql`COALESCE((${line}
      SELECT MAX(json_extract(owner.payload_json, '$.teamSharingResumedAt')) FROM ${owners}
    ), t.team_sharing_resumed_at)`,
  };
};
