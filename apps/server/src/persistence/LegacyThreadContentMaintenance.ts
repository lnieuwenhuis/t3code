import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export const makeLegacyThreadContentMaintenance = (sql: SqlClient.SqlClient) => ({
  hasMessages: (threadId: Statement.Fragment) => sql`
    EXISTS (SELECT 1 FROM projection_thread_messages WHERE thread_id = ${threadId})
  `,
  deleteMessageBatch: (threadId: ThreadId, stillDeleted: Statement.Fragment, batchSize: number) =>
    sql`
      DELETE FROM projection_thread_messages
      WHERE rowid IN (
        SELECT rowid FROM projection_thread_messages WHERE thread_id = ${threadId} LIMIT ${batchSize}
      )
        AND ${stillDeleted}
      RETURNING 1 AS purged
    `,
  scrubTitle: (threadId: ThreadId, stillDeleted: Statement.Fragment, title: string) => sql`
    UPDATE projection_threads SET title = ${title}
    WHERE thread_id = ${threadId} AND ${stillDeleted}
  `,
});
