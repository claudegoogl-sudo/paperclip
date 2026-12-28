import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";

// A run can become the lock holder of an issue only for the agent and company
// it belongs to. A run never changes either, so this needs no row lock.
// Returns null for any other run.
export async function findRunOfAgent(
  db: Pick<Db, "select">,
  actor: { issueId: string; companyId: string; agentId: string; runId: string },
) {
  const run = await db
    .select({ status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, actor.runId),
        eq(heartbeatRuns.agentId, actor.agentId),
        eq(heartbeatRuns.companyId, actor.companyId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  if (!run) {
    logger.warn(
      { issueId: actor.issueId, companyId: actor.companyId, agentId: actor.agentId, runId: actor.runId },
      "refused issue lock for a run that does not belong to the agent",
    );
  }
  return run;
}

export async function assertCheckoutRunOfAgent(
  db: Pick<Db, "select">,
  actor: { issueId: string; companyId: string; agentId: string; runId: string },
) {
  if (await findRunOfAgent(db, actor)) return;
  throw forbidden("Checkout run does not belong to this agent", {
    code: "checkout_run_not_owned",
    issueId: actor.issueId,
    agentId: actor.agentId,
    checkoutRunId: actor.runId,
  });
}
