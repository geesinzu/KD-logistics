import { and, desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { activityLog } from "@db/schema";
import { externalTransportConfig } from "@contracts/external-transport";
import type { getDb } from "../queries/connection";
type Database = ReturnType<typeof getDb>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
// Immutable configuration snapshots use the existing JSON audit store. No change
// to legacy shipment columns or enums is needed. All writers lock the shipment.
export async function getExternalTransport(
  db: Database | Transaction,
  shipmentId: number
) {
  const [row] = await db
    .select({ details: activityLog.details })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.entityType, "shipment"),
        eq(activityLog.entityId, shipmentId),
        eq(activityLog.action, "external_transport_configured")
      )
    )
    .orderBy(desc(activityLog.id))
    .limit(1);
  if (!row) return null;
  const details =
    typeof row.details === "string" ? JSON.parse(row.details) : row.details;
  const result = externalTransportConfig.safeParse(details);
  if (!result.success)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Transport details could not be read. Contact Super Admin.",
    });
  return result.data;
}
