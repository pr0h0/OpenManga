import { AsyncLocalStorage } from "node:async_hooks";
import { type DbOrTx, sql } from "@openmanga/db";

const authorization = new AsyncLocalStorage<{ userId: string | null; confirmed: boolean }>();

/** Carries the browser/MCP/run's explicit confirmation to every job created by its existing route handler. */
export const withBudgetAuthorization = <T>(userId: string | null, confirmed: boolean, work: () => T): T =>
  authorization.run({ userId, confirmed }, work);

export async function budgetOverrideConfirmed(tx: DbOrTx, projectId: string | null, userId: string | null) {
  const request = authorization.getStore();
  if (!request?.confirmed || !projectId || !userId || request.userId !== userId) return false;
  const [allowed] = await tx.execute<{
    allowed: boolean;
  }>(sql`select p.owner_user_id = ${userId} or u.role = 'admin' as allowed
    from projects p join users u on u.id = ${userId} where p.id = ${projectId}`);
  return allowed?.allowed === true;
}
