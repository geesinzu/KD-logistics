import { TRPCError } from "@trpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { branches, shipments, trackingEvents, activityLog } from "@db/schema";
import type { getDb } from "../queries/connection";
import { withShipmentLock } from "./shipment-transaction";
import {
  resolveShipmentHub,
  hasDeliveryRouteChoice,
} from "@contracts/shipment-route";

export async function correctMakurdiHub(
  db: ReturnType<typeof getDb>,
  input: { shipmentId: number; expectedStatus: string; confirmed: true },
  actorId: number
) {
  if (![780065, 780068].includes(input.shipmentId))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This correction is restricted to the two requested Makurdi shipments.",
    });
  return withShipmentLock(db, input.shipmentId, async (tx, s) => {
    const offices = await tx.select().from(branches);
    const destination = offices.find(b => b.id === s.destBranchId);
    if (!destination || !hasDeliveryRouteChoice(destination.name))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This is not a Makurdi shipment.",
      });
    let hubId: number | null;
    try {
      hubId = resolveShipmentHub(destination, "hub", offices);
    } catch (e) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: (e as Error).message,
      });
    }
    if (s.hubBranchId === hubId) return { success: true };
    if (s.status !== input.expectedStatus)
      throw new TRPCError({
        code: "CONFLICT",
        message: "Shipment changed. Refresh and review again.",
      });
    const allowed = [
      "created",
      "labeled",
      "assigned_to_3pl",
      "waiting_driver_pickup",
      "picked_up",
      "at_3pl",
      "waiting_3pl_pickup",
      "picked_up_by_3pl",
      "tpl_confirmed",
      "in_transit_with_3pl",
    ];
    const hasDate = (v: unknown) =>
      v != null && !isNaN(new Date(v as string).getTime());
    if (
      s.hubBranchId ||
      !allowed.includes(s.status) ||
      (s.deliveredQty ?? 0) > 0 ||
      [
        s.deliveredAt,
        s.completedAt,
        s.hubArrivedAt,
        s.hubAcknowledgedAt,
        s.onwardDispatchedAt,
      ].some(hasDate)
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Receipt or another hub route is already recorded. This shipment needs an individual delivery-record review before changing its route.",
      });
    const [receipt] = await tx
      .select({ id: trackingEvents.id })
      .from(trackingEvents)
      .where(
        and(
          eq(trackingEvents.shipmentId, s.id),
          inArray(trackingEvents.eventType, [
            "tpl_partial_delivery",
            "tpl_full_delivery",
            "delivery_acknowledged",
            "branch_marked_delivered",
            "hub_acknowledged",
            "onward_dispatched",
          ])
        )
      )
      .limit(1);
    if (receipt)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Delivery history already exists. Review it before changing the route.",
      });
    await tx
      .update(shipments)
      .set({ hubBranchId: hubId })
      .where(eq(shipments.id, s.id));
    await tx
      .insert(trackingEvents)
      .values({
        shipmentId: s.id,
        eventType: "note_added",
        oldStatus: s.status,
        newStatus: s.status,
        notes:
          "Route corrected by Super Admin: via Abuja hub, then onward to Makurdi. Existing quantities, driver, company, dates and delivery stage retained.",
        createdBy: actorId,
        actorRole: "super_admin",
        actorType: "kedi_user",
      });
    await tx
      .insert(activityLog)
      .values({
        userId: actorId,
        action: "correct_makurdi_hub_route",
        entityType: "shipment",
        entityId: s.id,
        details: {
          before: { hubBranchId: s.hubBranchId },
          after: { hubBranchId: hubId },
          preservedStatus: s.status,
          reason:
            "Owner requested Abuja hub routing for shipments 780065 and 780068",
          confirmed: input.confirmed,
        },
      });
    return { success: true };
  });
}
