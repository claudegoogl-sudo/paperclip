import { activityLog, type Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";

/**
 * Comments that never reopen a finished task.
 *
 * A board API key locked to one of these profiles belongs to a machine that
 * reports results (the `pa-job` job runner). The server sees its comment as a
 * user's comment, so it would reopen a done or cancelled task. The comment
 * route records the key's locked profile on the comment's own
 * `issue.comment_added` activity, and every path that can reopen a task for a
 * comment reads that record. The comment body plays no part.
 */
const NO_REOPEN_LOCKED_PROFILES: readonly string[] = ["pa-job"];

/** Activity detail that names the locked profile of the commenting key. */
export const NO_REOPEN_ACTIVITY_DETAIL = "noReopenProfile";

/** The actor's locked profile when its comments must not reopen tasks. */
export function noReopenCommentProfile(actor: {
  type?: string;
  source?: string;
  keyLockedProfile?: string | null;
}): string | null {
  if (actor.type !== "board" || actor.source !== "board_key") return null;
  // Key creation keeps the typed case; profile matching elsewhere ignores it.
  const profile = actor.keyLockedProfile?.trim().toLowerCase();
  return profile && NO_REOPEN_LOCKED_PROFILES.includes(profile) ? profile : null;
}

/** SQL: the comment was recorded as one that never reopens its task. */
export function noReopenCommentSql(companyId: unknown, issueId: unknown, commentId: unknown) {
  return sql`exists (select 1 from ${activityLog} no_reopen
    where no_reopen.company_id = ${companyId} and no_reopen.entity_type = 'issue'
      and no_reopen.entity_id = ${issueId}::text and no_reopen.action = 'issue.comment_added'
      and no_reopen.actor_type = 'user'
      and no_reopen.details->>'commentId' = ${commentId}::text
      and no_reopen.details->>'noReopenProfile' is not null)`;
}

/** The ids among `commentIds` that never reopen their task. */
export async function readNoReopenCommentIds(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; commentIds: readonly string[] },
): Promise<Set<string>> {
  if (input.commentIds.length === 0) return new Set();
  const commentId = sql<string>`${activityLog.details}->>'commentId'`;
  const rows = await db
    .select({ commentId })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, input.companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.issueId),
      eq(activityLog.action, "issue.comment_added"),
      eq(activityLog.actorType, "user"),
      inArray(commentId, [...input.commentIds]),
      sql`${activityLog.details}->>'noReopenProfile' is not null`,
    ));
  return new Set(rows.map((row) => row.commentId));
}
