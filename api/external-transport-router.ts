import { z } from "zod";
import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  shipments,
  thirdPartyLogistics,
  trackingEvents,
  activityLog,
} from "@db/schema";
import { createRouter, kediQuery, logisticsQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { getExternalTransport } from "./lib/external-transport";
import { withShipmentLock } from "./lib/shipment-transaction";
import { assertShipmentReadAccess, assertStage } from "./lib/shipment-access";
import {
  externalTransportInput,
  externalUpdateInput,
} from "@contracts/external-transport";
import { receivedAtError } from "./lib/shipment-flow";
import { notify3plStatusUpdate } from "./lib/push";
export const externalTransportRouter = createRouter({
  get: kediQuery
    .input(z.object({ shipmentId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const [s] = await getDb()
        .select()
        .from(shipments)
        .where(eq(shipments.id, input.shipmentId))
        .limit(1);
      if (!s) throw new TRPCError({ code: "NOT_FOUND" });
      assertShipmentReadAccess(ctx, s);
      const config = await getExternalTransport(getDb(), s.id);
      return config
        ? { ...config, needsContactReview: config.tplId !== s.tplId }
        : null;
    }),
  updateContact: logisticsQuery
    .input(
      externalTransportInput.extend({
        shipmentId: z.number().int().positive(),
        expectedTplId: z.number().int().positive(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (tx, s) => {
        assertStage(s.status, [
          "waiting_driver_pickup",
          "picked_up",
          "at_3pl",
          "waiting_3pl_pickup",
          "picked_up_by_3pl",
          "tpl_confirmed",
          "in_transit_with_3pl",
          "partially_delivered",
        ]);
        if (!s.tplId || s.tplId !== input.expectedTplId)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Assigned company changed. Refresh first.",
          });
        if (!(await getExternalTransport(tx, s.id)))
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "This shipment uses the normal 3PL app workflow.",
          });
        const config = {
          ...externalTransportInput.parse(input),
          tplId: s.tplId,
        };
        await tx.insert(activityLog).values({
          userId: ctx.user.id,
          action: "external_transport_configured",
          entityType: "shipment",
          entityId: s.id,
          details: config,
        });
        await tx.insert(trackingEvents).values({
          shipmentId: s.id,
          eventType: "note_added",
          notes: `Logistics updated external transport contact / waybill. Contact: ${config.contactName}, ${config.contactPhone}. Waybill: ${config.waybill || "not yet issued"}.`,
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
        });
        return { success: true };
      });
    }),
  recordUpdate: logisticsQuery
    .input(externalUpdateInput)
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(
        getDb(),
        input.shipmentId,
        async (tx, s, afterCommit) => {
          const config = await getExternalTransport(tx, s.id);
          if (!config)
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "This shipment uses the normal 3PL app workflow.",
            });
          if (config.tplId !== s.tplId)
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Company changed. Review the contact and waybill details first.",
            });
          if (s.status !== input.expectedStatus)
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Shipment changed. Refresh before recording this update.",
            });
          const partialFollowUp =
            s.status === "partially_delivered" &&
            ["progress", "delay"].includes(input.action);
          if (
            (s.deliveryReportedBy === "branch" && !partialFollowUp) ||
            s.deliveredAt ||
            s.completedAt ||
            s.hubArrivedAt ||
            s.hubAcknowledgedAt ||
            s.onwardDispatchedAt
          )
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "Branch receipt or onward handling has begun. Transport updates cannot change it.",
            });
          const occurredAt = new Date(input.occurredAt);
          const timeError = receivedAtError(
            occurredAt,
            new Date(),
            s.assignedAt ? new Date(s.assignedAt) : null
          );
          if (timeError)
            throw new TRPCError({ code: "BAD_REQUEST", message: timeError });
          const [company] = await tx
            .select({ name: thirdPartyLogistics.name })
            .from(thirdPartyLogistics)
            .where(eq(thirdPartyLogistics.id, s.tplId!))
            .limit(1);
          let status = s.status;
          if (input.action === "handover") {
            assertStage(s.status, [
              "waiting_3pl_pickup",
              "at_3pl",
              "picked_up_by_3pl",
            ]);
            if (
              !input.receivedQty ||
              !s.actualItemCount ||
              input.receivedQty > s.actualItemCount
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "Enter the quantity accepted by the transport company, up to the shipment total.",
              });
            status = "tpl_confirmed";
            await tx
              .update(shipments)
              .set({
                status,
                tplConfirmedQty: input.receivedQty,
                tplConfirmedAt: occurredAt,
                tplCondition: input.condition,
                tplNotes: `Recorded by logistics from ${input.source}: ${input.note}`,
              })
              .where(eq(shipments.id, s.id));
          } else {
            assertStage(s.status, [
              "tpl_confirmed",
              "in_transit_with_3pl",
              ...(partialFollowUp ? ["partially_delivered"] : []),
            ]);
            status =
              input.action === "departed" ? "in_transit_with_3pl" : s.status;
            await tx
              .update(shipments)
              .set({ status })
              .where(eq(shipments.id, s.id));
          }
          const labels = {
            handover: "Company accepted shipment",
            departed: "Dispatched by transport company",
            progress: "Progress update",
            delay: "Delay reported",
          };
          const eventType =
            input.action === "handover"
              ? "tpl_receipt_confirmed"
              : input.action === "delay"
                ? "delay_reported"
                : "tpl_location_update";
          const occurrence =
            occurredAt.toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) +
            " WAT";
          const notes = `[Recorded by KEDI logistics on behalf of ${company?.name || "transport company"}] ${labels[input.action]}. Source: ${input.source}; reported by: ${input.reportedBy}; occurred: ${occurrence}. Location: ${input.location}.${input.action === "handover" ? ` Accepted ${input.receivedQty}/${s.actualItemCount} items (${input.condition}).` : ""} ${input.note}`;
          // createdAt is the recording time; the supplied occurrence time is preserved
          // separately in the event text and audit JSON so backdating is transparent.
          await tx.insert(trackingEvents).values({
            shipmentId: s.id,
            eventType,
            oldStatus: s.status,
            newStatus: status,
            location: input.location,
            notes,
            createdBy: ctx.user.id,
            actorRole: ctx.user.role,
            actorType: "kedi_user",
          });
          await tx.insert(activityLog).values({
            userId: ctx.user.id,
            action: "external_transport_update",
            entityType: "shipment",
            entityId: s.id,
            details: {
              ...input,
              previousStatus: s.status,
              nextStatus: status,
            },
          });
          afterCommit(() =>
            notify3plStatusUpdate(
              s.id,
              s.tplId!,
              s.trackingId || String(s.id),
              eventType
            )
          );
          return { success: true };
        }
      );
    }),
});
