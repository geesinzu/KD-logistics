import { correctMakurdiHub } from "./lib/makurdi-hub-correction";
import { resolveShipmentHub } from "@contracts/shipment-route";
import { validatePackagePhotos } from "./lib/package-photos";
import { externalTransportInput } from "@contracts/external-transport";
import { getExternalTransport } from "./lib/external-transport";
import { includeDepartmentPackages, releaseDepartmentPackages } from "./lib/department-packages";
import { departmentsReady, requireDepartmentsReady } from "./lib/department-schema";
import { branchTrackingCode } from "./lib/branch-tracking";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, desc, and, or, sql, inArray, gte, lt, lte, like } from "drizzle-orm";
import { shipments, trackingEvents, users, branches, thirdPartyLogistics, activityLog, operationFiles } from "@db/schema";
import { getDb } from "./queries/connection";
import { createRouter, authedQuery, kediQuery, adminQuery, superAdminQuery, branchManagerQuery, branchOnlyQuery, shipmentCreatorQuery, warehouseQuery, logisticsQuery, driverQuery } from "./middleware";
import { SHIPMENT_STATUSES, STATUS_LABELS, IN_TRANSIT_STATUSES, TPL_DONE_STATUSES, ONWARD_STATUSES } from "@contracts/constants";
import {
  notifyShipmentCreated, notifyWarehouseProcessed, notify3plAssigned, notifyDriverAssigned,
  notify3plStatusUpdate, notifyShipmentDelivered, notifyShipmentCompleted,
  notifyDriverPickedUp, notifyDriverDroppedAtTpl, notifyDeliveryDateChanged, notifyShipmentCancelled,
  notifyDeliveredToHub, notifyHubAcknowledged, notifyOnwardDispatched, notifyBranchMarkedDelivered,
  notifyBranchReportedIssue,
} from "./lib/push";
import {
  receivingBranchId, statusAfterTplFullDelivery, hubAcknowledgeGuard, dispatchOnwardGuard,
  finalAcknowledgeGuard, markReceivedGuard, receiptOutcome, receivedAtError,
} from "./lib/shipment-flow";
import { checkTplUpdateReminders } from "./lib/reminders";
import { shipmentMonthRange, hasCompleteShipmentMonth, shipmentFilter } from "@contracts/shipment-navigation";
import { correctTplAssignment, withAssignedShipment } from "./lib/tpl-assignment";
import { withShipmentLock } from "./lib/shipment-transaction";
import { assertShipmentReadAccess, assertStage, TPL_ACTIVE_STAGES, tplVisibleHistory } from "./lib/shipment-access";
import { partialIncrement } from "@contracts/partial-delivery";
import { operationsReady } from "./lib/operations-schema";
import { correctPartialTotal, deleteShipmentEvent } from "./lib/delivery-quantity-correction";

// A branch manager sees a shipment if it is going to their branch OR routed
// through it as a hub. One definition, so the list, stats, attention counts
// and activity feed can't drift apart on who counts as "their" shipments.
const branchScope = (branchId: number) =>
  or(eq(shipments.destBranchId, branchId), eq(shipments.hubBranchId, branchId));

function generateTrackingId(branch: { code: string }): string {
  const code = branchTrackingCode(branch.code);
  const now = new Date();
  const yy = String(now.getFullYear()).slice(2);
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const seq = String(Math.floor(Math.random() * 999) + 1).padStart(3, "0");
  return `KEDI-${code}${yy}${mm}${seq}`;
}

function generateQrToken(): string {
  return "qr_" + Math.random().toString(36).substring(2, 15) + Date.now().toString(36);
}

// Helper to get 3PL name
async function getTplName(db: any, tplId: number): Promise<string> {
  const tpl = await db.select().from(thirdPartyLogistics).where(eq(thirdPartyLogistics.id, tplId)).limit(1);
  return tpl[0]?.name || `3PL #${tplId}`;
}

// Helper to get driver name
async function getDriverName(db: any, driverId: number): Promise<string> {
  const driver = await db.select({ name: users.name }).from(users).where(eq(users.id, driverId)).limit(1);
  return driver[0]?.name || `Driver #${driverId}`;
}

// Same validation uploadProfilePicture (api/user-router.ts) applies to a
// single image, run over a branch's damage-documentation photos -- a
// tighter per-photo cap than the profile picture's 3MB since there can be
// up to 5 of these on one event.
function validatePhotos(photos: string[] | undefined): void {
  if (!photos) return;
  for (const photo of photos) {
    if (!photo.startsWith("data:image/")) throw new Error("Invalid photo format. Must be a valid image.");
    if (photo.length > 2 * 1024 * 1024) throw new Error("Photo too large. Max ~1.5MB each.");
  }
}

// Drizzle (this project's mysql2/planetscale mode) doesn't auto-parse the
// trackingEvents.photos JSON column on read -- it comes back as the raw
// JSON string, not an array, so every read site needs to parse it before
// handing it to the frontend or checking it in JS. Storage itself is fine
// (insert writes valid JSON); already-parsed/array/null all pass through
// safely too, so this is safe to call defensively everywhere photos is read.
function parseEventPhotos(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function isValidEventDate(d: unknown): boolean {
  if (!d) return false;
  const time = new Date(d as string).getTime();
  return !isNaN(time) && new Date(d as string).getFullYear() >= 2000;
}

type ShipmentDateAnchors = Partial<Record<
  "createdAt" | "labeledAt" | "assignedAt" | "deliveredAt" | "completedAt",
  unknown
>>;

// Maps an event type to the shipment-level milestone column set in the same
// mutation that inserted it (see warehouseProcess/assign3pl/tplUpdateLocation/
// acknowledgeDelivery). Those columns are nullable with no default, so unlike
// created_at they were never touched by the NOT NULL enforcement that
// corrupted legacy tracking_events timestamps -- wherever the app actually
// set one, it's a genuine, precise value, not a guess.
const EVENT_TYPE_SHIPMENT_DATE_FIELD: Record<string, keyof ShipmentDateAnchors> = {
  created: "createdAt",
  items_input: "labeledAt",
  label_generated: "labeledAt",
  assigned_to_3pl: "assignedAt",
  tpl_full_delivery: "deliveredAt",
  delivery_acknowledged: "completedAt",
};

// Some legacy tracking_events rows have a corrupted created_at (originally
// NULL; forcing the column NOT NULL during a schema push coerced those to a
// value that reads back as null/invalid, not their true original time --
// that value is gone and can't be recovered from this column alone). Same
// root cause can affect a shipment's own created_at too.
//
// Three passes over events already sorted oldest-first (by id):
//  1. Anchor: for an event with no valid createdAt of its own, use the
//     shipment-level milestone column for that exact event type (see
//     EVENT_TYPE_SHIPMENT_DATE_FIELD), if that's valid.
//  2. Forward: anything still missing carries the nearest earlier genuine
//     (own or anchored) time forward, seeded by the shipment's own createdAt.
//  3. Backward: anything still unfilled (nothing usable came before it)
//     borrows the nearest LATER genuine time in the same shipment instead.
// Only ever borrows from genuinely real timestamps (own, or a milestone
// column), never from another estimate, so estimates don't compound. Flags
// every filled entry so the UI can show that honestly instead of presenting
// a guess as fact.
function fillEventTimestamps<T extends { createdAt: unknown; eventType: string }>(
  eventsOldestFirst: T[],
  shipment: ShipmentDateAnchors | null | undefined,
): (T & { estimatedTime: boolean })[] {
  const values: unknown[] = eventsOldestFirst.map(e => {
    if (isValidEventDate(e.createdAt)) return e.createdAt;
    const anchorField = EVENT_TYPE_SHIPMENT_DATE_FIELD[e.eventType];
    const anchorValue = anchorField && shipment ? shipment[anchorField] : null;
    return isValidEventDate(anchorValue) ? anchorValue : null;
  });
  const genuine = values.map(isValidEventDate);

  let lastKnown: unknown = shipment?.createdAt ?? null;
  for (let i = 0; i < values.length; i++) {
    if (genuine[i]) {
      lastKnown = values[i];
    } else if (isValidEventDate(lastKnown)) {
      values[i] = lastKnown;
    }
  }

  let nextKnown: unknown = null;
  for (let i = values.length - 1; i >= 0; i--) {
    if (genuine[i]) {
      nextKnown = values[i];
    } else if (!isValidEventDate(values[i]) && isValidEventDate(nextKnown)) {
      values[i] = nextKnown;
    }
  }

  return eventsOldestFirst.map((e, i) => ({
    ...e,
    createdAt: values[i],
    estimatedTime: !isValidEventDate(e.createdAt),
  }));
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// estimatedDeliveryDate is a plain DATE column (no time-of-day), while
// deliveredAt/completedAt/"now" are full timestamps in Nigeria's actual
// operating timezone. Comparing those two kinds of value directly (raw ms
// diff) made a same-day delivery at e.g. 2pm look "late" against a
// midnight ETA, and inflated every genuinely-late delivery by an extra
// day -- the leftover hours-into-the-day on the finish side got rounded
// up into a whole extra day. Reducing both sides to a Lagos calendar date
// first means only whole days apart ever count.
function lagosCalendarDateMs(d: Date): number {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
  const [year, month, day] = formatted.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

// A DATE column has no time-of-day or timezone to begin with -- read its
// year/month/day straight off the UTC-midnight Date the driver returns it
// as, rather than re-interpreting it through another timezone conversion.
function dateOnlyMs(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

// Calendar-day lateness, shared by every on-time/late comparison in this
// file -- 0 means on time or early, a positive number is days late. Same
// Lagos-calendar-date reduction `computeDeliveryOutcome` uses, so "late"
// means the same thing everywhere it's computed (analytics' own KPIs,
// the per-3PL/per-priority breakdowns, and the 3PL trend chart each used
// to run their own raw-millisecond comparison instead of sharing this).
function daysLateOf(finishedAt: unknown, estimatedDeliveryDate: unknown): number {
  const finishedDateMs = lagosCalendarDateMs(new Date(finishedAt as string));
  const etaDateMs = dateOnlyMs(new Date(estimatedDeliveryDate as string));
  return finishedDateMs > etaDateMs ? Math.round((finishedDateMs - etaDateMs) / ONE_DAY_MS) : 0;
}

// Compares actual delivery/completion time against the ETA set at 3PL
// assignment -- the same comparison `analytics` already aggregates into
// the Reports page's on-time rate, surfaced per shipment instead. Only
// meaningful once a shipment is actually done; "no_eta" covers both a
// shipment that never had an ETA recorded and the (shouldn't-happen) case
// of a done shipment missing its finish timestamp -- both are honestly
// "can't tell", not a guess either way.
const DELIVERY_OUTCOME_STATUSES: readonly string[] = TPL_DONE_STATUSES;

function computeDeliveryOutcome(
  status: string,
  estimatedDeliveryDate: unknown,
  deliveredAt: unknown,
  completedAt: unknown,
): { deliveryOutcome: "on_time" | "late" | "no_eta" | null; daysLate: number | null } {
  if (!DELIVERY_OUTCOME_STATUSES.includes(status)) return { deliveryOutcome: null, daysLate: null };
  if (!isValidEventDate(estimatedDeliveryDate)) return { deliveryOutcome: "no_eta", daysLate: null };

  const finishedAt = deliveredAt ?? completedAt;
  if (!isValidEventDate(finishedAt)) return { deliveryOutcome: "no_eta", daysLate: null };

  const finishedDateMs = lagosCalendarDateMs(new Date(finishedAt as string));
  const etaDateMs = dateOnlyMs(new Date(estimatedDeliveryDate as string));
  if (finishedDateMs <= etaDateMs) return { deliveryOutcome: "on_time", daysLate: 0 };

  const daysLate = Math.round((finishedDateMs - etaDateMs) / ONE_DAY_MS);
  return { deliveryOutcome: "late", daysLate };
}

async function resolveCreationHub(destination: typeof branches.$inferSelect, route: "direct" | "hub" | undefined, db: Pick<ReturnType<typeof getDb>, "select">) {
  const offices = route === "hub" ? await db.select().from(branches) : [];
  try { return resolveShipmentHub(destination, route, offices); }
  catch (error) { throw new TRPCError({ code: "BAD_REQUEST", message: (error as Error).message }); }
}

export const shipmentRouter = createRouter({
  correctMakurdiHub: superAdminQuery.input(z.object({shipmentId:z.number().int().positive(),expectedStatus:z.string().min(1),confirmed:z.literal(true),carrierDeliveredToHub:z.boolean().optional()})).mutation(({input,ctx})=>correctMakurdiHub(getDb(),input,ctx.user.id)),
  // ── CREATE SHIPMENT (Step 1) ──
  create: shipmentCreatorQuery
    .input(z.object({
      destBranchId: z.number().int().positive(),
      deliveryRoute: z.enum(["direct", "hub"]).optional(),
      departmentPackageIds: z.array(z.number().int().positive()).max(100).default([]),
      receiverName: z.string().optional(),
      receiverPhone: z.string().optional(),
      description: z.string().optional(),
      priority: z.enum(["normal", "urgent", "low"]).default("normal"),
    }))
    .mutation(async ({ input, ctx }) => {
      if(input.departmentPackageIds.length)await requireDepartmentsReady();
      const result = await getDb().transaction(async db => {
      const branch = await db.select().from(branches).where(eq(branches.id, input.destBranchId)).limit(1);
      if(!branch[0] || branch[0].status !== "active")throw new TRPCError({code:"BAD_REQUEST",message:"Choose an active branch."});
      const result = await db.insert(shipments).values({
        createdBy: ctx.user.id,
        creatorRole: ctx.user.role,
        originBranchId: 19, // Lagos HQ
        destBranchId: input.destBranchId,
        // Snapshot the chosen route so branch changes cannot reroute this shipment.
        hubBranchId: await resolveCreationHub(branch[0], input.deliveryRoute, db),
        receiverName: input.receiverName,
        receiverPhone: input.receiverPhone,
        description: input.description,
        priority: input.priority,
        status: "created",
      });
      const shipmentId = Number(result[0].insertId);
      await db.insert(trackingEvents).values({
        shipmentId,
        eventType: "created",
        newStatus: "created",
        notes: `Shipment created by ${ctx.user.name} for ${input.receiverName || "branch"}`,
        createdBy: ctx.user.id,
        actorRole: ctx.user.role,
      });
      if(input.departmentPackageIds.length)await includeDepartmentPackages(db,input.departmentPackageIds,shipmentId,input.destBranchId,ctx.user.id);
      return {shipmentId,branch:branch[0]};
      });
      const {shipmentId}=result;
      // Push notification to destination (and hub) branch managers
      const trackingId = result.branch ? generateTrackingId(result.branch) : "pending";
      void notifyShipmentCreated(shipmentId, input.destBranchId, trackingId).catch(() => {});
      return { success: true, shipmentId };
    }),

  // ── LOOK UP EACH BRANCH'S MOST RECENT RECEIVER (for bulk-create pre-fill) ──
  lastReceiverForBranches: shipmentCreatorQuery
    .input(z.object({ branchIds: z.array(z.number()) }))
    .query(async ({ input }) => {
      if (input.branchIds.length === 0) return [];
      const db = getDb();
      const rows = await db.select({
        branchId: shipments.destBranchId,
        receiverName: shipments.receiverName,
        receiverPhone: shipments.receiverPhone,
      })
        .from(shipments)
        .where(and(inArray(shipments.destBranchId, input.branchIds), sql`${shipments.receiverName} is not null`))
        .orderBy(desc(shipments.id));
      // Rows arrive newest-first, so the first one seen per branch is the
      // most recent -- same in-memory-reduction style as `analytics`.
      const seen = new Set<number>();
      const result: { branchId: number; receiverName: string | null; receiverPhone: string | null }[] = [];
      for (const r of rows) {
        if (!r.branchId || seen.has(r.branchId)) continue;
        seen.add(r.branchId);
        result.push({ branchId: r.branchId, receiverName: r.receiverName, receiverPhone: r.receiverPhone });
      }
      return result;
    }),

  // Bulk creation commits shipments, department selections and history together.
  createBulk: shipmentCreatorQuery
    .input(z.object({
      description: z.string().optional(),
      branches: z.array(z.object({
        destBranchId: z.number().int().positive(),
        deliveryRoute: z.enum(["direct", "hub"]).optional(),
        departmentPackageIds: z.array(z.number().int().positive()).max(100).default([]),
        receiverName: z.string().optional(),
        receiverPhone: z.string().optional(),
        priority: z.enum(["normal", "urgent", "low"]).default("normal"),
      })).min(1),
    }))
    .mutation(async ({ input, ctx }) => {
      if(input.branches.some(b=>b.departmentPackageIds.length))await requireDepartmentsReady();
      const batch = await getDb().transaction(async db => {
      const notifications: {id:number;branchId:number;trackingId:string}[]=[];
      const shipmentIds: number[] = [];
      for (const b of input.branches) {
        const branch = await db.select().from(branches).where(eq(branches.id, b.destBranchId)).limit(1);
        if(!branch[0]||branch[0].status!=="active")throw new TRPCError({code:"BAD_REQUEST",message:"Choose active destination branches."});
        const result = await db.insert(shipments).values({
          createdBy: ctx.user.id,
          creatorRole: ctx.user.role,
          originBranchId: 19, // Lagos HQ
          destBranchId: b.destBranchId,
          hubBranchId: await resolveCreationHub(branch[0], b.deliveryRoute, db),
          receiverName: b.receiverName,
          receiverPhone: b.receiverPhone,
          description: input.description,
          priority: b.priority,
          status: "created",
        });
        const shipmentId = Number(result[0].insertId);
        shipmentIds.push(shipmentId);
        await db.insert(trackingEvents).values({
          shipmentId,
          eventType: "created",
          newStatus: "created",
          notes: `Shipment created by ${ctx.user.name} for ${b.receiverName || "branch"} (bulk create)`,
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
        });
        const trackingId = branch[0] ? generateTrackingId(branch[0]) : "pending";
        if(b.departmentPackageIds.length)await includeDepartmentPackages(db,b.departmentPackageIds,shipmentId,b.destBranchId,ctx.user.id);
        notifications.push({id:shipmentId,branchId:b.destBranchId,trackingId});
      }
      return {shipmentIds,notifications};
      });
      for(const n of batch.notifications)void notifyShipmentCreated(n.id,n.branchId,n.trackingId).catch(()=>{});
      return { success: true, shipmentIds:batch.shipmentIds };
    }),

  // ── WAREHOUSE: INPUT ITEMS & GENERATE LABEL (Step 2-3) ──
  warehouseProcess: warehouseQuery
    .input(z.object({
      shipmentId: z.number(),
      actualItemCount: z.number().int().min(1),
      itemDetails: z.string(),
      storageLocation: z.string(),
      weightKg: z.number().min(0.01, "Weight is required"),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, ["created"]);
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (!shipment[0]) throw new Error("Shipment not found");

        const branch = await db.select().from(branches).where(eq(branches.id, shipment[0].destBranchId)).limit(1);
        if (!branch[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Destination branch not found" });
        const trackingId = generateTrackingId(branch[0]);
        const qrToken = generateQrToken();

        await db.update(shipments)
          .set({
            actualItemCount: input.actualItemCount,
            itemDetails: input.itemDetails,
            storageLocation: input.storageLocation,
            weightKg: String(input.weightKg),
            warehouseOfficerId: ctx.user.id,
            trackingId,
            qrCodeToken: qrToken,
            status: "labeled",
            labeledAt: new Date(),
          })
          .where(eq(shipments.id, input.shipmentId));

        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "items_input",
          oldStatus: "created",
          newStatus: "labeled",
          notes: `${input.actualItemCount} items logged. Weight: ${input.weightKg}kg. Location: ${input.storageLocation}`,
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
      });
      await db.insert(trackingEvents).values({
        shipmentId: input.shipmentId,
        eventType: "label_generated",
        newStatus: "labeled",
        notes: `Shipping label generated: ${trackingId}`,
        createdBy: ctx.user.id,
        actorRole: ctx.user.role,
      });
      // Notify ops team that warehouse processing is done
      afterCommit(() => notifyWarehouseProcessed(input.shipmentId, shipment[0].destBranchId, trackingId));

      return { success: true, trackingId, qrToken };
      });
    }),

  // ── LOGISTICS: ASSIGN TO 3PL (Step 4) ──
  // If "3PL picks up directly" -> notify 3PL immediately
  // If "KEDI driver drops" -> notify driver to pick up
  assign3pl: logisticsQuery
    .input(z.object({
      shipmentId: z.number(),
      tplId: z.number(),
      tplPickupType: z.enum(["kedi_driver_drop", "tpl_pickup_direct"]),
      assignedDriverId: z.number().optional(),
      estimatedDeliveryDate: z.string().optional(),
      specialInstructions: z.string().optional(),
      externalTransport: externalTransportInput.optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, ["labeled"]);
        const [existing] = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Shipment not found." });
        if (existing.status !== "labeled") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Normal 3PL assignment is only available for labeled shipments. Ask Super Admin to use Correct 3PL assignment to preserve existing delivery progress." });
        const [partner] = await db.select().from(thirdPartyLogistics).where(eq(thirdPartyLogistics.id, input.tplId)).limit(1);
        if (!partner || partner.status !== "active") throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an active 3PL company." });
        if (input.tplPickupType === "kedi_driver_drop") {
          const [driver] = input.assignedDriverId ? await db.select().from(users).where(eq(users.id, input.assignedDriverId)).limit(1) : [];
          if (!driver || driver.role !== "driver" || driver.status !== "active") throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an active KEDI driver." });
        }
        const tplName = partner.name;
        if (input.externalTransport) {
          if (!input.estimatedDeliveryDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.estimatedDeliveryDate) || isNaN(new Date(input.estimatedDeliveryDate).getTime()) || new Date(input.estimatedDeliveryDate).toISOString().slice(0,10) !== input.estimatedDeliveryDate) throw new TRPCError({ code: "BAD_REQUEST", message: "Enter an expected delivery date for external transport." });
          await db.insert(activityLog).values({ userId: ctx.user.id, action: "external_transport_configured", entityType: "shipment", entityId: input.shipmentId, details: { ...input.externalTransport, tplId: input.tplId } });
        }


        if (input.tplPickupType === "kedi_driver_drop") {
          // KEDI DRIVER DROPS: assign driver, driver gets notification
          const driverName = input.assignedDriverId ? await getDriverName(db, input.assignedDriverId) : "Unassigned";

          await db.update(shipments)
            .set({
              tplId: input.tplId,
              tplPickupType: "kedi_driver_drop",
              assignedDriverId: input.assignedDriverId,
              logisticsOfficerId: ctx.user.id,
              status: "waiting_driver_pickup",
              assignedAt: new Date(),
              estimatedDeliveryDate: input.estimatedDeliveryDate ? new Date(input.estimatedDeliveryDate) : null,
              specialInstructions: input.specialInstructions,
            })
            .where(eq(shipments.id, input.shipmentId));

          // Tracking: driver assignment notification
          await db.insert(trackingEvents).values({
            shipmentId: input.shipmentId,
            eventType: "assigned_to_3pl",
            oldStatus: "labeled",
            newStatus: "waiting_driver_pickup",
            notes: `Assigned to driver: ${driverName} -> drops at ${tplName}. ${input.specialInstructions || ""}`,
            createdBy: ctx.user!.id,
            actorRole: ctx.user!.role,
          });
        } else {
          // 3PL PICKS UP DIRECTLY: notify 3PL to come pickup
          await db.update(shipments)
            .set({
              tplId: input.tplId,
              tplPickupType: "tpl_pickup_direct",
              logisticsOfficerId: ctx.user.id,
              status: "waiting_3pl_pickup",
              assignedAt: new Date(),
              estimatedDeliveryDate: input.estimatedDeliveryDate ? new Date(input.estimatedDeliveryDate) : null,
              specialInstructions: input.specialInstructions,
            })
            .where(eq(shipments.id, input.shipmentId));

          // Tracking: 3PL notification to pickup
          await db.insert(trackingEvents).values({
            shipmentId: input.shipmentId,
            eventType: "assigned_to_3pl",
            oldStatus: "labeled",
            newStatus: "waiting_3pl_pickup",
            notes: input.externalTransport ? `${tplName} assigned without app login. Logistics must arrange pickup from Lagos HQ warehouse. ${input.specialInstructions || ""}` : `${tplName} notified: Pick up from Lagos HQ warehouse. ${input.specialInstructions || ""}`,
            createdBy: ctx.user.id,
            actorRole: ctx.user.role,
          });
        }

        // Notify 3PL company and ops team
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (shipment[0]) {
          afterCommit(() => notify3plAssigned(input.shipmentId, input.tplId, shipment[0].trackingId || "N/A", shipment[0].destBranchId));
          if (input.tplPickupType === "kedi_driver_drop" && input.assignedDriverId) {
            afterCommit(() => notifyDriverAssigned(input.shipmentId, input.assignedDriverId!, shipment[0].trackingId || "N/A", tplName));
          }
        }

        return { success: true, tplName };
      });
    }),

  // ── DRIVER: CONFIRM PICKUP (Step 5) ──
  driverPickup: driverQuery
    .input(z.object({
      shipmentId: z.number(),
      notes: z.string().optional(),
      qtyMatch: z.boolean(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, ["waiting_driver_pickup"]);
        assertShipmentReadAccess(ctx, lockedShipment);
        await db.update(shipments).set({ status: "picked_up" }).where(eq(shipments.id, input.shipmentId));
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "driver_pickup_confirmed",
          oldStatus: "waiting_driver_pickup",
          newStatus: "picked_up",
          notes: `Driver ${ctx.user.name} picked up from warehouse. Qty verified: ${input.qtyMatch ? "Yes" : "No"}. ${input.notes || ""}`,
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
      });

      afterCommit(() => notifyDriverPickedUp(input.shipmentId, ctx.user.name));
      return { success: true };
      });
    }),

  // Correct an administrative assignment mistake without replaying physical events.
  correct3plAssignment: superAdminQuery
    .input(z.object({
      shipmentId: z.number().int().positive(), expectedTplId: z.number().int().positive(),
      expectedStatus: z.string().min(1).max(40), correctTplId: z.number().int().positive(),
      reason: z.string().trim().min(10, "Give a clear reason of at least 10 characters").max(1000),
    }))
    .mutation(({ ctx, input }) => {
      if (ctx.user.status !== "active") throw new TRPCError({ code: "FORBIDDEN", message: "An active Super Admin account is required." });
      return correctTplAssignment(getDb(), input, ctx.user.id);
    }),

  // ── DRIVER: DROP AT 3PL (Step 6A) ──
  // After driver drops, 3PL gets notified to confirm receipt
  driverDropAt3pl: driverQuery
    .input(z.object({
      shipmentId: z.number(),
      tplRepName: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, ["picked_up"]);
        assertShipmentReadAccess(ctx, lockedShipment);
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        const tplName = shipment[0]?.tplId ? await getTplName(db, shipment[0].tplId) : "3PL";

        await db.update(shipments).set({ status: "at_3pl" }).where(eq(shipments.id, input.shipmentId));

        const externalDrop = await getExternalTransport(db, input.shipmentId);
        // Tracking: driver physically dropped the shipment at the company.
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "driver_dropoff_at_3pl",
          oldStatus: "picked_up",
          newStatus: "at_3pl",
          notes: `Driver ${ctx.user.name} dropped at ${tplName}. Rep: ${input.tplRepName || "N/A"}. ${externalDrop ? "KEDI logistics records the company’s acceptance." : `${tplName} must confirm receipt.`}`,
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
      });

      afterCommit(() => notifyDriverDroppedAtTpl(input.shipmentId, ctx.user.name, tplName));
      return { success: true, message: externalDrop ? "Drop-off recorded. KEDI logistics will record the company’s acceptance." : `${tplName} has been notified to confirm receipt.` };
      });
    }),

  // ── 3PL: PICK UP FROM WAREHOUSE DIRECTLY (Step 6B) ──
  // When 3PL picks up from warehouse themselves
  tplPickupFromWarehouse: authedQuery
    .input(z.object({
      shipmentId: z.number(),
      receivedQty: z.number().int().min(1),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withAssignedShipment(getDb(), ctx, input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, ["waiting_3pl_pickup"]);
        if (!lockedShipment.actualItemCount || input.receivedQty > lockedShipment.actualItemCount) throw new TRPCError({ code: "BAD_REQUEST", message: "Received quantity cannot exceed the confirmed shipment total." });
        await db.update(shipments)
          .set({ status: "picked_up_by_3pl", tplConfirmedQty: input.receivedQty })
          .where(eq(shipments.id, input.shipmentId));

        const actorId = ctx.user?.id ?? ctx.tplUser?.id ?? 0;
        const actorRole = ctx.user?.role ?? ctx.tplUser?.role ?? "unknown";
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "tpl_pickup_from_warehouse",
          oldStatus: "waiting_3pl_pickup",
          newStatus: "picked_up_by_3pl",
          notes: `3PL picked up ${input.receivedQty} items from warehouse directly. ${input.notes || ""}`,
          createdBy: actorId,
          actorRole: actorRole,
          actorType: ctx.tplUser ? "tpl_user" : "kedi_user",
        });

        // Notify ops team that 3PL picked up
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (shipment[0] && shipment[0].tplId) {
          afterCommit(() => notify3plStatusUpdate(input.shipmentId, shipment[0].tplId!, shipment[0].trackingId || "N/A", "tpl_pickup_from_warehouse"));
        }

        return { success: true };
      });
    }),

  // ── 3PL: CONFIRM RECEIPT (Step 7) ──
  // 3PL logs in, confirms they received the shipment, verifies qty
  tplConfirmReceipt: authedQuery
    .input(z.object({
      shipmentId: z.number(),
      receivedQty: z.number().int().min(0),
      condition: z.enum(["good", "partial", "damaged"]),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withAssignedShipment(getDb(), ctx, input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, ["at_3pl", "picked_up_by_3pl"]);
        if (lockedShipment.tplConfirmedAt && isValidEventDate(lockedShipment.tplConfirmedAt)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Receipt has already been confirmed. Use Receive Remaining Items for a shortfall." });
        if (!lockedShipment.actualItemCount || input.receivedQty > lockedShipment.actualItemCount) throw new TRPCError({ code: "BAD_REQUEST", message: "Received quantity cannot exceed the confirmed shipment total." });
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (!shipment[0]) throw new Error("Shipment not found");

        const totalQty = shipment[0].actualItemCount || input.receivedQty;
        const conditionText = input.condition === "good" ? "All items in good condition"
          : input.condition === "partial" ? "Some items damaged/missing"
          : "Items significantly damaged";

        await db.update(shipments)
          .set({
            tplConfirmedQty: input.receivedQty,
            tplCondition: input.condition,
            tplConfirmedAt: new Date(),
            tplNotes: input.notes,
            status: "tpl_confirmed",
          })
          .where(eq(shipments.id, input.shipmentId));

        const actorId2 = ctx.user?.id ?? ctx.tplUser?.id ?? 0;
        const actorRole2 = ctx.user?.role ?? ctx.tplUser?.role ?? "unknown";
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "tpl_receipt_confirmed",
          oldStatus: shipment[0].status,
          newStatus: "tpl_confirmed",
          notes: `3PL confirmed receipt: ${input.receivedQty}/${totalQty} items. ${conditionText}. ${input.notes || ""}`,
          createdBy: actorId2,
          actorRole: actorRole2,
          actorType: ctx.tplUser ? "tpl_user" : "kedi_user",
        });

        // Notify ops team that 3PL confirmed receipt
        if (shipment[0].tplId) {
          afterCommit(() => notify3plStatusUpdate(input.shipmentId, shipment[0].tplId!, shipment[0].trackingId || "N/A", "tpl_receipt_confirmed"));
        }

        return { success: true, totalQty, receivedQty: input.receivedQty };
      });
    }),

  // ── 3PL: RECEIVE REMAINING ITEMS ──
  // Confirm Receipt above is one-time -- this covers the case where the
  // 3PL under-confirmed (e.g. 17/18) and the rest physically shows up
  // later. Only ever tops up tplConfirmedQty towards actualItemCount;
  // doesn't touch status or the original condition record, since those
  // describe what happened at the original confirmation.
  tplReceiveRemainingItems: authedQuery
    .input(z.object({
      shipmentId: z.number(),
      additionalQty: z.number().int().min(1),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withAssignedShipment(getDb(), ctx, input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, TPL_ACTIVE_STAGES);
        if (!isValidEventDate(lockedShipment.tplConfirmedAt)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Confirm the original receipt first." });
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (!shipment[0]) throw new Error("Shipment not found");

        if (ctx.tplUser && shipment[0].tplId !== ctx.tplUser.tplId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Not authorized to update this shipment" });
        }

        const totalQty = shipment[0].actualItemCount || 0;
        const outstanding = totalQty - (shipment[0].tplConfirmedQty || 0);
        if (outstanding <= 0) throw new Error("No outstanding items for this shipment");
        if (input.additionalQty > outstanding) throw new Error(`Cannot exceed the outstanding amount (${outstanding})`);

        const newConfirmedQty = (shipment[0].tplConfirmedQty || 0) + input.additionalQty;

        await db.update(shipments)
          .set({ tplConfirmedQty: newConfirmedQty })
          .where(eq(shipments.id, input.shipmentId));

        const actorId4 = ctx.user?.id ?? ctx.tplUser?.id ?? 0;
        const actorRole4 = ctx.user?.role ?? ctx.tplUser?.role ?? "unknown";
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "tpl_additional_items_received",
          oldStatus: shipment[0].status,
          newStatus: shipment[0].status,
          notes: `3PL received ${input.additionalQty} additional item(s) previously missing. Now ${newConfirmedQty}/${totalQty} confirmed.${input.notes ? ` ${input.notes}` : ""}`,
          createdBy: actorId4,
          actorRole: actorRole4,
          actorType: ctx.tplUser ? "tpl_user" : "kedi_user",
        });

        if (shipment[0].tplId) {
          afterCommit(() => notify3plStatusUpdate(input.shipmentId, shipment[0].tplId!, shipment[0].trackingId || "N/A", "tpl_additional_items_received"));
        }

        return { success: true, newConfirmedQty, outstanding: outstanding - input.additionalQty };
      });
    }),

  // ── 3PL: UPDATE LOCATION / DELIVERY STATUS (Step 8) ──
  // Only authorised actors can update an active 3PL stage.
  tplUpdateLocation: authedQuery
    .input(z.object({
      shipmentId: z.number(),
      location: z.string(),
      updateType: z.enum(["location_update", "sorting_update", "processing_update", "partial_delivery", "full_delivery", "delay_reported"]),
      deliveredQty: z.number().optional(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withAssignedShipment(getDb(), ctx, input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, TPL_ACTIVE_STAGES);
        if ([lockedShipment.completedAt, lockedShipment.deliveredAt, lockedShipment.hubArrivedAt, lockedShipment.hubAcknowledgedAt, lockedShipment.onwardDispatchedAt].some(isValidEventDate)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Delivery or receipt is already recorded. Review it before posting another 3PL update." });
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (!shipment[0]) throw new Error("Shipment not found");

        let newStatus = shipment[0].status;
        let eventNotes = "";

        if (input.updateType === "partial_delivery") {
          newStatus = "partially_delivered";
          let quantity;
          try { quantity = partialIncrement(shipment[0], input.deliveredQty); }
          catch (error) { throw new TRPCError({ code: "BAD_REQUEST", message: (error as Error).message }); }
          await db.update(shipments)
            .set({ status: newStatus, deliveredQty: quantity.deliveredQty, remainingQty: quantity.remainingQty })
            .where(eq(shipments.id, input.shipmentId));
          eventNotes = `Partial delivery: ${input.deliveredQty} additional items at ${input.location}. Total delivered: ${quantity.deliveredQty}. Remaining: ${quantity.remainingQty}`;
        } else if (input.updateType === "full_delivery") {
          if (!Number.isInteger(shipment[0].actualItemCount) || shipment[0].actualItemCount! <= 0 || (shipment[0].deliveredQty ?? 0) > shipment[0].actualItemCount!) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Review the recorded item quantities before confirming full delivery." });
          if (shipment[0].deliveryReportedBy === "branch") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The receiving branch has already reported quantities. The branch must confirm the remaining items." });
          // On a hub route the 3PL's job ends at the hub, not the final branch.
          newStatus = statusAfterTplFullDelivery(shipment[0]);
          const deliveredNow = new Date();
          await db.update(shipments)
            .set({
              status: newStatus,
              deliveredAt: deliveredNow,
              deliveredQty: shipment[0].actualItemCount,
              remainingQty: 0,
              deliveryReportedBy: "tpl",
              ...(newStatus === "at_hub" ? { hubArrivedAt: deliveredNow } : {}),
            })
            .where(eq(shipments.id, input.shipmentId));
          eventNotes = `Full delivery completed at ${input.location}. All ${shipment[0].actualItemCount} items delivered${newStatus === "at_hub" ? " to the hub" : ""}.`;
        } else if (input.updateType === "delay_reported") {
          eventNotes = `Delay reported at ${input.location}: ${input.notes || ""}`;
        } else {
          // location_update, sorting_update, processing_update all just mean
          // "still in transit, here's what's happening" -- same status change,
          // distinguished only by the event type/wording so the timeline shows
          // a precise label instead of generic free text.
          newStatus = shipment[0].status === "partially_delivered" ? "partially_delivered" : "in_transit_with_3pl";
          await db.update(shipments).set({ status: newStatus }).where(eq(shipments.id, input.shipmentId));
          const verb = input.updateType === "sorting_update" ? "Being sorted"
            : input.updateType === "processing_update" ? "Being processed"
            : "In transit";
          eventNotes = `${verb}: ${input.location}. ${input.notes || ""}`;
        }

        const actorId3 = ctx.user?.id ?? ctx.tplUser?.id ?? 0;
        const actorRole3 = ctx.user?.role ?? ctx.tplUser?.role ?? "unknown";
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: input.updateType === "partial_delivery" ? "tpl_partial_delivery"
            : input.updateType === "full_delivery" ? "tpl_full_delivery"
            : input.updateType === "delay_reported" ? "delay_reported"
            : input.updateType === "sorting_update" ? "tpl_sorting_update"
            : input.updateType === "processing_update" ? "tpl_processing_update"
            : "tpl_location_update",
          oldStatus: shipment[0].status,
          newStatus,
          location: input.location,
          notes: eventNotes,
          qtyDelivered: input.deliveredQty,
          createdBy: actorId3,
          actorRole: actorRole3,
          actorType: ctx.tplUser ? "tpl_user" : "kedi_user",
        });

        // Notify ops team (and branch manager on full delivery)
        if (shipment[0].tplId) {
          if (input.updateType === "full_delivery") {
            if (newStatus === "at_hub") {
              afterCommit(() => notifyDeliveredToHub(input.shipmentId));
            } else {
              afterCommit(() => notifyShipmentDelivered(input.shipmentId, shipment[0].destBranchId, shipment[0].trackingId || "N/A"));
            }
          } else {
            afterCommit(() => notify3plStatusUpdate(
              input.shipmentId, shipment[0].tplId!, shipment[0].trackingId || "N/A",
              input.updateType === "partial_delivery" ? "tpl_partial_delivery"
                : input.updateType === "delay_reported" ? "delay_reported"
                : input.updateType === "sorting_update" ? "tpl_sorting_update"
                : input.updateType === "processing_update" ? "tpl_processing_update"
                : "tpl_location_update",
              input.location
            ));
          }
        }

        return { success: true, newStatus };
      });
    }),

  // ── TPL: UPDATE ESTIMATED DELIVERY DATE ──
  tplUpdateDeliveryDate: authedQuery
    .input(z.object({
      shipmentId: z.number(),
      estimatedDeliveryDate: z.string(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withAssignedShipment(getDb(), ctx, input.shipmentId, async (db, lockedShipment, afterCommit) => {
        assertStage(lockedShipment.status, ["waiting_driver_pickup", "picked_up", "waiting_3pl_pickup", ...TPL_ACTIVE_STAGES]);
        const actorId = ctx.user?.id ?? ctx.tplUser?.id ?? 0;
        const actorRole = ctx.user?.role ?? ctx.tplUser?.role ?? "unknown";

        await db.update(shipments)
          .set({ estimatedDeliveryDate: new Date(input.estimatedDeliveryDate) })
          .where(eq(shipments.id, input.shipmentId));

        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "note_added",
          oldStatus: null,
          newStatus: null,
          notes: `Estimated delivery date updated to ${new Date(input.estimatedDeliveryDate).toLocaleDateString("en-NG")}. ${input.notes || ""}`,
          createdBy: actorId,
          actorRole,
          actorType: ctx.tplUser ? "tpl_user" : "kedi_user",
        });

        const changedBy = ctx.user ? ctx.user.name : ctx.tplUser ? await getTplName(db, ctx.tplUser.tplId) : "Unknown";
        afterCommit(() => notifyDeliveryDateChanged(input.shipmentId, input.estimatedDeliveryDate, changedBy, ctx.user?.id));
        return { success: true };
      });
    }),

  // ── BRANCH MANAGER: ACKNOWLEDGE DELIVERY (Step 9) ──
  // The destination branch confirms what actually arrived. A full count
  // closes it out as "completed"; a short count records "partially_delivered"
  // and stays open -- calling this again (guarded to also accept that status)
  // is how the remainder gets topped up later, same split as
  // markReceivedByBranch. Direct route: valid from "delivered" (or a prior
  // shortfall). Hub route: valid once the hub has sent it on
  // ("onward_in_transit"); if the hub never recorded the dispatch, the final
  // branch can still close it out from "at_hub" and the log says the step
  // was skipped. Who may do this is unchanged from before.
  acknowledgeDelivery: branchManagerQuery
    .input(z.object({
      shipmentId: z.number(),
      receivedQty: z.number().int().min(0),
      photos: z.array(z.string()).max(5).optional(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, _lockedShipment, afterCommit) => {
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (!shipment[0]) throw new Error("Shipment not found");
        const guard = finalAcknowledgeGuard(shipment[0]);
        if (!guard.ok) throw new Error(guard.message);
        if (ctx.user.role === "branch_manager" && shipment[0].destBranchId !== ctx.user.branchId) {
          throw new Error("You can only acknowledge deliveries to your own branch");
        }
        validatePhotos(input.photos);

        const expectedQty = shipment[0].actualItemCount ?? shipment[0].estimatedItemCount ?? null;
        if (expectedQty !== null && input.receivedQty > expectedQty) throw new TRPCError({ code: "BAD_REQUEST", message: "Received quantity cannot exceed the shipment total." });
        const outcome = receiptOutcome(input.receivedQty, expectedQty);
        const shortBy = outcome.kind === "partial" ? outcome.remaining : null;
        const hasPhotos = !!(input.photos && input.photos.length > 0);
        const branch = await db.select().from(branches).where(eq(branches.id, shipment[0].destBranchId)).limit(1);
        const branchName = branch[0]?.name || "Branch";

        // A shortfall stays open -- same partial/full split markReceivedByBranch
        // already uses, so "record what's missing" always means the same thing
        // everywhere in the app, and the remainder can be topped up later
        // instead of the shipment closing out on an acknowledged gap.
        if (outcome.kind === "partial") {
          await db.update(shipments)
            .set({ status: "partially_delivered", deliveredQty: input.receivedQty, remainingQty: outcome.remaining, deliveryReportedBy: "branch" })
            .where(eq(shipments.id, input.shipmentId));
          await db.insert(trackingEvents).values({
            shipmentId: input.shipmentId,
            eventType: "delivery_acknowledged",
            oldStatus: shipment[0].status,
            newStatus: "partially_delivered",
            qtyDelivered: input.receivedQty,
            qtyRemaining: outcome.remaining,
            photos: input.photos ?? null,
            notes: [
              `Delivery acknowledged by ${ctx.user.name}.`,
              `Confirmed ${input.receivedQty}/${expectedQty} items received. ${outcome.remaining} short of expected.`,
              hasPhotos ? "Damage photos attached." : "",
              input.notes || "",
            ].filter(Boolean).join(" "),
            createdBy: ctx.user.id,
            actorRole: ctx.user.role,
          });
          afterCommit(() => notifyBranchReportedIssue(input.shipmentId, branchName, { shortBy, hasPhotos }, ctx.user.id));
          return { success: true, completed: false, remaining: outcome.remaining, hasPhotos };
        }

        await db.update(shipments).set({ status: "completed", completedAt: new Date(), deliveredQty: input.receivedQty, remainingQty: 0 }).where(eq(shipments.id, input.shipmentId));
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "delivery_acknowledged",
          oldStatus: shipment[0].status,
          newStatus: "completed",
          qtyDelivered: input.receivedQty,
          photos: input.photos ?? null,
          notes: [
            guard.skippedOnward
              ? `Delivery acknowledged by ${ctx.user.name}. The hub did not record the onward dispatch.`
              : `Delivery acknowledged by ${ctx.user.name}.`,
            expectedQty !== null ? `Confirmed ${input.receivedQty}/${expectedQty} items received.` : `Confirmed ${input.receivedQty} items received.`,
            hasPhotos ? "Damage photos attached." : "",
            input.notes || "",
          ].filter(Boolean).join(" "),
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
      });

      afterCommit(() => notifyShipmentCompleted(input.shipmentId, shipment[0].destBranchId, shipment[0].trackingId || "N/A"));
      if (hasPhotos) {
        afterCommit(() => notifyBranchReportedIssue(input.shipmentId, branchName, { shortBy: null, hasPhotos }, ctx.user.id));
      }
      return { success: true, completed: true, remaining: 0, hasPhotos };
      });
    }),

  // ── HUB: ACKNOWLEDGE RECEIPT AT THE HUB (acknowledgement #1) ──
  // Only the manager of the hub the shipment is routed through, not an admin:
  // the person on record is the one who actually received it.
  acknowledgeAtHub: branchOnlyQuery
    .input(z.object({
      shipmentId: z.number(),
      receivedQty: z.number().int().min(0),
      photos: z.array(z.string()).max(5).optional(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, _lockedShipment, afterCommit) => {
        const rows = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        const shipment = rows[0];
        if (!shipment) throw new Error("Shipment not found");
        if (shipment.hubBranchId !== ctx.user.branchId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You can only acknowledge shipments at your own hub" });
        }
        const guard = hubAcknowledgeGuard(shipment);
        if (!guard.ok) throw new Error(guard.message);
        validatePhotos(input.photos);

        const expectedQty = shipment.actualItemCount ?? shipment.estimatedItemCount ?? null;
        const shortBy = expectedQty !== null && input.receivedQty < expectedQty ? expectedQty - input.receivedQty : null;
        const hasPhotos = !!(input.photos && input.photos.length > 0);

        await db.update(shipments)
          .set({ hubAcknowledgedAt: new Date(), hubAcknowledgedBy: ctx.user.id })
          .where(eq(shipments.id, input.shipmentId));
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "hub_acknowledged",
          oldStatus: "at_hub",
          newStatus: "at_hub",
          qtyDelivered: input.receivedQty,
          photos: input.photos ?? null,
          notes: [
            `Receipt acknowledged at the hub by ${ctx.user.name}.`,
            expectedQty !== null ? `Confirmed ${input.receivedQty}/${expectedQty} items received.` : `Confirmed ${input.receivedQty} items received.`,
            shortBy ? `${shortBy} short of expected.` : "",
            hasPhotos ? "Damage photos attached." : "",
            input.notes || "",
          ].filter(Boolean).join(" "),
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
      });

      afterCommit(() => notifyHubAcknowledged(input.shipmentId, ctx.user.id));
      if (shortBy || hasPhotos) {
        const hubBranch = await db.select().from(branches).where(eq(branches.id, shipment.hubBranchId!)).limit(1);
        afterCommit(() => notifyBranchReportedIssue(input.shipmentId, hubBranch[0]?.name || "Hub", { shortBy, hasPhotos }, ctx.user.id));
      }
      return { success: true, shortBy, hasPhotos };
      });
    }),

  // ── HUB: DISPATCH ONWARD TO THE FINAL BRANCH ──
  // Needs the hub's acknowledgement first (see dispatchOnwardGuard).
  dispatchOnward: branchOnlyQuery
    .input(z.object({
      shipmentId: z.number(),
      vehicle: z.string().min(1, "Enter the vehicle or driver"),
      waybill: z.string().optional(),
      expectedDate: z.string().optional(),
      note: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, _lockedShipment, afterCommit) => {
        const rows = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        const shipment = rows[0];
        if (!shipment) throw new Error("Shipment not found");
        if (shipment.hubBranchId !== ctx.user.branchId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You can only dispatch shipments from your own hub" });
        }
        const guard = dispatchOnwardGuard(shipment);
        if (!guard.ok) throw new Error(guard.message);

        const destName = (await db.select().from(branches).where(eq(branches.id, shipment.destBranchId)).limit(1))[0]?.name || "the branch";
        await db.update(shipments)
          .set({
            status: "onward_in_transit",
            onwardDispatchedAt: new Date(),
            onwardDetails: {
              vehicle: input.vehicle,
              waybill: input.waybill || null,
              expectedDate: input.expectedDate || null,
              note: input.note || null,
            },
          })
          .where(eq(shipments.id, input.shipmentId));
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "onward_dispatched",
          oldStatus: "at_hub",
          newStatus: "onward_in_transit",
          notes: [
            `Dispatched onward to ${destName} by ${ctx.user.name}.`,
            `Vehicle/driver: ${input.vehicle}.`,
            input.waybill ? `Waybill: ${input.waybill}.` : "",
            input.note || "",
          ].filter(Boolean).join(" "),
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
      });

      afterCommit(() => notifyOnwardDispatched(input.shipmentId, input.expectedDate, ctx.user.id));
      return { success: true };
      });
    }),

  // ── BRANCH: MARK RECEIVED (the 3PL never posted a delivery update) ──
  // The receiving branch (the hub on a hub route, otherwise the destination)
  // records what actually arrived and when. Same admin-override pattern as
  // acknowledgeDelivery: a branch_manager can only act for their own branch,
  // but super_admin/admin aren't tied to one -- this is also how a shortfall
  // from acknowledgeDelivery gets topped up later, and that step should be
  // reachable by whoever could do the step before it. "Time received" is
  // what the 3PL's on-time result is judged against, so it is the real
  // arrival time, not the moment of tapping. The quantity is the TOTAL
  // received so far: full completes the receipt, short records a partial
  // delivery and stays open for a later top-up.
  markReceivedByBranch: branchManagerQuery
    .input(z.object({
      shipmentId: z.number(),
      receivedAt: z.string(),
      photos: z.array(z.string()).max(5).optional(),
      receivedQty: z.number().int().min(1, "Enter how many items arrived"),
      note: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return withShipmentLock(getDb(), input.shipmentId, async (db, _lockedShipment, afterCommit) => {
        const rows = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        const shipment = rows[0];
        if (!shipment) throw new Error("Shipment not found");
        if (ctx.user.role === "branch_manager" && receivingBranchId(shipment) !== ctx.user.branchId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You can only record receipt for shipments arriving at your own branch" });
        }
        validatePackagePhotos(input.photos ?? []);
        const externalReceipt = await getExternalTransport(db, input.shipmentId);
        const guard = markReceivedGuard(shipment);
        if (!guard.ok) throw new Error(guard.message);

        const now = new Date();
        const receivedAt = new Date(input.receivedAt);
        const timeError = receivedAtError(receivedAt, now, shipment.assignedAt ? new Date(shipment.assignedAt) : null);
        if (timeError) throw new Error(timeError);

        const expected = shipment.actualItemCount ?? shipment.estimatedItemCount ?? null;
        if (expected !== null && input.receivedQty > expected) throw new TRPCError({ code: "BAD_REQUEST", message: "Received quantity cannot exceed the shipment total." });
        const outcome = receiptOutcome(input.receivedQty, expected);
        // "Still the hub's stage" only while it hasn't been dispatched onward
        // yet -- once onwardDispatchedAt is set, completing this is the final
        // branch's job (e.g. topping up a shortfall from their own earlier
        // acknowledgement), and should close out as "completed", not reopen
        // the hub-arrival step it already finished.
        const isHubRoute = !!shipment.hubBranchId && !shipment.onwardDispatchedAt;
        const branchName = (await db.select().from(branches).where(eq(branches.id, ctx.user.branchId!)).limit(1))[0]?.name || "Branch";
        const noteText = input.note ? ` ${input.note}` : "";
        const actor = { createdBy: ctx.user.id, actorRole: ctx.user.role };

        if (outcome.kind === "partial") {
          await db.update(shipments)
            .set({ status: "partially_delivered", deliveredQty: input.receivedQty, remainingQty: outcome.remaining, deliveryReportedBy: "branch" })
            .where(eq(shipments.id, input.shipmentId));
          await db.insert(trackingEvents).values({
            shipmentId: input.shipmentId,
            eventType: "branch_marked_delivered",
          photos: input.photos,
            oldStatus: shipment.status,
            newStatus: "partially_delivered",
            qtyDelivered: input.receivedQty,
            qtyRemaining: outcome.remaining,
            notes: `${branchName} recorded ${input.receivedQty} of ${expected} items received (${externalReceipt ? "external transport; recorded by receiving branch" : "3PL had not posted a delivery update"}). ${outcome.remaining} still to arrive.${noteText}`,
            ...actor,
          });
          afterCommit(() => notifyBranchMarkedDelivered(input.shipmentId, branchName, { received: input.receivedQty, expected: expected! }, ctx.user.id));
          return { success: true, completed: false, remaining: outcome.remaining };
        }

        const finalStatus = isHubRoute ? "at_hub" : "completed";
        await db.update(shipments)
          .set({
            status: finalStatus,
            deliveredAt: receivedAt,
            deliveredQty: input.receivedQty,
            remainingQty: 0,
            deliveryReportedBy: "branch",
            ...(isHubRoute
              ? { hubArrivedAt: receivedAt, hubAcknowledgedAt: now, hubAcknowledgedBy: ctx.user.id }
              : { completedAt: now }),
          })
          .where(eq(shipments.id, input.shipmentId));
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "branch_marked_delivered",
          photos: input.photos,
          oldStatus: shipment.status,
          newStatus: isHubRoute ? "at_hub" : "delivered",
          qtyDelivered: input.receivedQty,
          notes: `${branchName} recorded ${input.receivedQty} items received at ${receivedAt.toLocaleString("en-NG")} (${externalReceipt ? "external transport; recorded by receiving branch" : "3PL had not posted a delivery update"}).${noteText}`,
          ...actor,
      });
      // Recording the arrival is also the receiving branch's acknowledgement.
      await db.insert(trackingEvents).values({
        shipmentId: input.shipmentId,
        eventType: isHubRoute ? "hub_acknowledged" : "delivery_acknowledged",
        oldStatus: isHubRoute ? "at_hub" : "delivered",
        newStatus: finalStatus,
        notes: isHubRoute
          ? `Receipt acknowledged at the hub by ${ctx.user.name}.`
          : `Delivery acknowledged by ${ctx.user.name}.`,
        ...actor,
      });

      afterCommit(() => notifyBranchMarkedDelivered(input.shipmentId, branchName, null, ctx.user.id));
      return { success: true, completed: !isHubRoute, remaining: 0 };
      });
    }),

  // ── LIST SHIPMENTS ──
  list: kediQuery
    .input(z.object({
      page: z.number().default(1),
      limit: z.number().default(20),
      status: z.string().optional(),
      search: z.string().optional(),
      tplId: z.number().optional(),
      year: z.number().int().min(2000).max(2100).optional(),
      month: z.number().int().min(1).max(12).optional(),
    }).refine(hasCompleteShipmentMonth, { message: "Choose both a month and year, or leave both empty for all months" }).optional())
    .query(async ({ input, ctx }) => {
      const db = getDb();
      const page = input?.page ?? 1;
      const limit = input?.limit ?? 20;
      const offset = (page - 1) * limit;

      const conditions = [];
      // Support status groups (comma-separated for multiple statuses)
      if (input?.status) {
        const statuses = input.status.split(",").map(s => s.trim()).filter(Boolean);
        if (statuses.length === 1) {
          conditions.push(eq(shipments.status, statuses[0] as any));
        } else if (statuses.length > 1) {
          conditions.push(inArray(shipments.status, statuses as any));
        }
      }
      if (input?.search) {
        // Declared in the input schema but never actually applied to the
        // query -- the search box looked functional but silently did
        // nothing. Matches tracking ID (the field's own placeholder text)
        // or receiver name.
        const term = `%${input.search.trim()}%`;
        conditions.push(or(like(shipments.trackingId, term), like(shipments.receiverName, term)));
      }
      if (input?.tplId) conditions.push(eq(shipments.tplId, input.tplId));
      if (input?.year && input?.month) {
        const range = shipmentMonthRange(input.year, input.month);
        conditions.push(gte(shipments.createdAt, range.start));
        conditions.push(lt(shipments.createdAt, range.end));
      }

      if (ctx.user?.role === "driver") {
        conditions.push(eq(shipments.assignedDriverId, ctx.user.id));
      }
      // Branch managers see shipments to their branch or routed through it
      if (ctx.user?.role === "branch_manager") {
        conditions.push(ctx.user.branchId ? branchScope(ctx.user.branchId) : sql`1 = 0`);
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const results = await db.select({
        id: shipments.id,
        trackingId: shipments.trackingId,
        status: shipments.status,
        destBranchId: shipments.destBranchId,
        hubBranchId: shipments.hubBranchId,
        receiverName: shipments.receiverName,
        actualItemCount: shipments.actualItemCount,
        estimatedItemCount: shipments.estimatedItemCount,
        tplId: shipments.tplId,
        assignedDriverId: shipments.assignedDriverId,
        priority: shipments.priority,
        estimatedDeliveryDate: shipments.estimatedDeliveryDate,
        deliveredAt: shipments.deliveredAt,
        completedAt: shipments.completedAt,
        createdAt: shipments.createdAt,
        updatedAt: shipments.updatedAt,
      })
        .from(shipments)
        .where(where)
        .orderBy(desc(shipments.createdAt))
        .limit(limit)
        .offset(offset);

      const branchIds = [...new Set(results.flatMap(s => [s.destBranchId, s.hubBranchId]).filter(Boolean))];
      const branchList = branchIds.length > 0
        ? await db.select().from(branches).where(inArray(branches.id, branchIds as number[]))
        : [];

      const tplIds = [...new Set(results.map(s => s.tplId).filter(Boolean))];
      const tplList = tplIds.length > 0
        ? await db.select().from(thirdPartyLogistics).where(inArray(thirdPartyLogistics.id, tplIds as number[]))
        : [];

      const now = new Date();
      const todayMs = lagosCalendarDateMs(now);
      const enriched = results.map(s => {
        const eta = s.estimatedDeliveryDate ? new Date(s.estimatedDeliveryDate) : null;
        // The ETA is the 3PL's deadline, so it stops mattering once their leg is done.
        const isDone = s.status === "cancelled" || TPL_DONE_STATUSES.includes(s.status as (typeof TPL_DONE_STATUSES)[number]);
        const daysUntil = eta && !isDone ? Math.round((dateOnlyMs(eta) - todayMs) / ONE_DAY_MS) : null;
        let slaStatus: "no_eta" | "on_track" | "due_soon" | "overdue" = "no_eta";
        if (daysUntil !== null) {
          if (daysUntil < 0) slaStatus = "overdue";
          else if (daysUntil === 0) slaStatus = "due_soon";
          else slaStatus = "on_track";
        }
        return {
          ...s,
          destinationBranch: branchList.find(b => b.id === s.destBranchId)?.name || "Unknown",
          hubBranchName: s.hubBranchId ? (branchList.find(b => b.id === s.hubBranchId)?.name || null) : null,
          tplName: tplList.find(t => t.id === s.tplId)?.name || null,
          slaStatus,
          daysUntilEta: daysUntil,
          ...computeDeliveryOutcome(s.status, s.estimatedDeliveryDate, s.deliveredAt, s.completedAt),
        };
      });

      const countResult = await db.select({ count: sql<number>`count(*)` }).from(shipments).where(where);
      return { shipments: enriched, total: countResult[0]?.count ?? 0 };
    }),

  // ── LIST SHIPMENTS FOR 3PL (TPL users only) ──
  listForTpl: authedQuery
    .input(z.object({
      status: z.string().optional(),
      page: z.number().default(1),
      limit: z.number().default(50),
    }).optional())
    .query(async ({ input, ctx }) => {
      const db = getDb();
      const tplId = ctx.tplUser?.tplId;
      if (!tplId && ctx.user?.role !== "super_admin" && ctx.user?.role !== "admin" && ctx.user?.role !== "logistics_officer") {
        return { shipments: [], total: 0 };
      }

      const conditions = [];
      if (input?.status) {
        const statuses = input.status.split(",").map(s => s.trim()).filter(Boolean);
        // For a 3PL, reaching the hub IS delivery, so the "delivered" filter
        // must also find shipments that have moved on into the hub statuses.
        if (statuses.includes("delivered")) statuses.push(...ONWARD_STATUSES);
        if (statuses.length === 1) {
          conditions.push(eq(shipments.status, statuses[0] as any));
        } else if (statuses.length > 1) {
          conditions.push(inArray(shipments.status, statuses as any));
        }
      }

      // TPL users only see their own shipments
      if (ctx.tplUser) {
        conditions.push(eq(shipments.tplId, ctx.tplUser.tplId));
      } else if (input && "tplId" in input && (input as any).tplId) {
        conditions.push(eq(shipments.tplId, (input as any).tplId));
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      let results = await db.select({
        id: shipments.id,
        trackingId: shipments.trackingId,
        status: shipments.status,
        destBranchId: shipments.destBranchId,
        hubBranchId: shipments.hubBranchId,
        receiverName: shipments.receiverName,
        actualItemCount: shipments.actualItemCount,
        tplConfirmedQty: shipments.tplConfirmedQty,
        itemDetails: shipments.itemDetails,
        tplId: shipments.tplId,
        tplPickupType: shipments.tplPickupType,
        assignedDriverId: shipments.assignedDriverId,
        priority: shipments.priority,
        estimatedDeliveryDate: shipments.estimatedDeliveryDate,
        createdAt: shipments.createdAt,
        updatedAt: shipments.updatedAt,
        deliveredQty: shipments.deliveredQty,
        remainingQty: shipments.remainingQty,
        deliveryReportedBy: shipments.deliveryReportedBy,
      })
        .from(shipments)
        .where(where)
        .orderBy(desc(shipments.createdAt))
        .limit(input?.limit ?? 50)
        .offset(((input?.page ?? 1) - 1) * (input?.limit ?? 50));

      const branchIds = [...new Set(results.flatMap(s => [s.destBranchId, s.hubBranchId]).filter(Boolean))];
      const branchList = branchIds.length > 0
        ? await db.select().from(branches).where(inArray(branches.id, branchIds as number[]))
        : [];

      // Visible "needs your follow-up" signal -- a branch's acknowledgement
      // either came up short (still "partially_delivered", caught below via
      // status/deliveryReportedBy) or carried damage photos even on a full
      // count (caught here, since that doesn't change status at all).
      const shipmentIds = results.map(s => s.id);
      const ackEvents = shipmentIds.length > 0
        ? await db.select({ shipmentId: trackingEvents.shipmentId, photos: trackingEvents.photos })
            .from(trackingEvents)
            .where(and(
              inArray(trackingEvents.shipmentId, shipmentIds),
              inArray(trackingEvents.eventType, ["delivery_acknowledged", "hub_acknowledged"]),
            ))
        : [];
      const shipmentIdsWithPhotos = new Set(
        ackEvents.filter(e => parseEventPhotos(e.photos).length > 0).map(e => e.shipmentId)
      );

      const now = new Date();
      const todayMs = lagosCalendarDateMs(now);
      const enriched = results.map(s => {
        const eta = s.estimatedDeliveryDate ? new Date(s.estimatedDeliveryDate) : null;
        const isDone = s.status === "cancelled" || TPL_DONE_STATUSES.includes(s.status as (typeof TPL_DONE_STATUSES)[number]);
        const daysUntil = eta && !isDone ? Math.round((dateOnlyMs(eta) - todayMs) / ONE_DAY_MS) : null;
        let slaStatus: "no_eta" | "on_track" | "due_soon" | "overdue" = "no_eta";
        if (daysUntil !== null) {
          if (daysUntil < 0) slaStatus = "overdue";
          else if (daysUntil === 0) slaStatus = "due_soon";
          else slaStatus = "on_track";
        }
        // What the 3PL sees is THEIR job: deliver to the hub on a hub route
        // (that is where their agreement ends), and once they have, it is
        // simply "delivered". The onward leg is KEDI's own business.
        const deliverToBranchId = s.hubBranchId ?? s.destBranchId;
        const needsFollowUp = (s.status === "partially_delivered" && s.deliveryReportedBy === "branch") || shipmentIdsWithPhotos.has(s.id);
        return {
          ...s,
          status: (ONWARD_STATUSES as readonly string[]).includes(s.status) ? "delivered" : s.status,
          destinationBranch: branchList.find(b => b.id === deliverToBranchId)?.name || "Unknown",
          slaStatus,
          daysUntilEta: daysUntil,
          needsFollowUp,
        };
      });

      const countResult = await db.select({ count: sql<number>`count(*)` }).from(shipments).where(where);
      return { shipments: enriched, total: countResult[0]?.count ?? 0 };
    }),

  // ── GET SINGLE SHIPMENT + TRACKING HISTORY ──
  getById: authedQuery
    .input(z.object({ id: z.number() }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      const shipment = await db.select().from(shipments).where(eq(shipments.id, input.id)).limit(1);
      if (!shipment[0]) return null;
      assertShipmentReadAccess(ctx, shipment[0]);

      const branch = await db.select().from(branches).where(eq(branches.id, shipment[0].destBranchId)).limit(1);
      const originBranch = shipment[0].originBranchId
        ? await db.select().from(branches).where(eq(branches.id, shipment[0].originBranchId)).limit(1)
        : [];
      const hubBranch = shipment[0].hubBranchId
        ? await db.select().from(branches).where(eq(branches.id, shipment[0].hubBranchId)).limit(1)
        : [];
      const tpl = shipment[0].tplId
        ? await db.select().from(thirdPartyLogistics).where(eq(thirdPartyLogistics.id, shipment[0].tplId)).limit(1)
        : [];
      const driver = shipment[0].assignedDriverId
        ? await db.select({ name: users.name, phone: users.phone }).from(users).where(eq(users.id, shipment[0].assignedDriverId)).limit(1)
        : [];
      // Ordered by id, not createdAt: some legacy rows have a created_at that
      // doesn't reflect when they actually happened (see the id-based fix
      // in getTrackingHistory/recentActivity below for the full story) --
      // id is auto-increment and always reflects true insertion order.
      // Automatic reminder/escalation rows exist purely for the reminder
      // scheduler's own bookkeeping (so it doesn't resend every 30 min) --
      // they're noise in the human-facing timeline, so they stay in the
      // table but never render here.
      const rawEvents = (await db.select().from(trackingEvents).where(eq(trackingEvents.shipmentId, input.id)).orderBy(trackingEvents.id))
        .filter(e => e.eventType !== "tpl_update_reminder" && e.eventType !== "tpl_update_overdue");
      const events = fillEventTimestamps(ctx.tplUser ? tplVisibleHistory(rawEvents, shipment[0].hubBranchId) : rawEvents, shipment[0]);
      const creator = await db.select({ name: users.name }).from(users).where(eq(users.id, shipment[0].createdBy)).limit(1);

      // Enrich tracking events with actor names
      const { tplUsers } = await import("@db/schema");
      const enrichedEvents = await Promise.all(events.map(async (ev) => {
        let actorName = "System";
        if (ev.createdBy) {
          if (ev.actorType === "tpl_user") {
            const tplU = await db.select({ name: tplUsers.name }).from(tplUsers).where(eq(tplUsers.id, ev.createdBy)).limit(1);
            actorName = tplU[0]?.name ? `${tplU[0].name} (3PL)` : "3PL User";
          } else {
            const u = await db.select({ name: users.name }).from(users).where(eq(users.id, ev.createdBy)).limit(1);
            actorName = u[0]?.name || "Unknown";
          }
        }
        return { ...ev, actorName, photos: parseEventPhotos(ev.photos) };
      }));

      return {
        ...shipment[0],
        destinationBranch: branch[0]?.name || "Unknown",
        originBranch: originBranch[0]?.name || "Lagos HQ",
        hubBranchName: hubBranch[0]?.name || null,
        tplName: tpl[0]?.name || null,
        tplPickupType: shipment[0].tplPickupType,
        driverName: driver[0]?.name || null,
        driverPhone: driver[0]?.phone || null,
        creatorName: creator[0]?.name || "Unknown",
        trackingEvents: enrichedEvents,
        ...computeDeliveryOutcome(shipment[0].status, shipment[0].estimatedDeliveryDate, shipment[0].deliveredAt, shipment[0].completedAt),
      };
    }),

  // ── CANCEL ──
  cancel: adminQuery
    .input(z.object({ shipmentId: z.number(), reason: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const packagesReady=await departmentsReady();
      return withShipmentLock(getDb(), input.shipmentId, async (db, lockedShipment, afterCommit) => {
        if(packagesReady)await releaseDepartmentPackages(db,input.shipmentId,ctx.user.id,"Shipment cancelled: "+input.reason);
        assertStage(lockedShipment.status, ["created", "labeled", "assigned_to_3pl", "waiting_driver_pickup", "picked_up", "at_3pl", "waiting_3pl_pickup", "picked_up_by_3pl", "tpl_confirmed", "in_transit_with_3pl", "partially_delivered"]);
        await db.update(shipments).set({ status: "cancelled" }).where(eq(shipments.id, input.shipmentId));
        await db.insert(trackingEvents).values({
          shipmentId: input.shipmentId,
          eventType: "cancelled",
          oldStatus: "cancelled",
          notes: `Cancelled by ${ctx.user.name}. Reason: ${input.reason}`,
          createdBy: ctx.user.id,
          actorRole: ctx.user.role,
      });

      afterCommit(() => notifyShipmentCancelled(input.shipmentId, ctx.user.name, input.reason, ctx.user.id));
      return { success: true };
      });
    }),

  // ── SUPER ADMIN: PERMANENTLY DELETE A SHIPMENT ──
  // Unlike cancel (soft, just flips status), this removes the shipment and
  // its whole tracking history. Logged to activityLog since it's irreversible.
  deleteShipment: superAdminQuery
    .input(z.object({ shipmentId: z.number(), reason: z.string().min(3, "Please provide a reason") }))
    .mutation(async ({ input, ctx }) => {
      const filesReady = await operationsReady();
      const packagesReady = await departmentsReady();
      return withShipmentLock(getDb(), input.shipmentId, async (db, record) => {
        if(packagesReady)await releaseDepartmentPackages(db,input.shipmentId,ctx.user.id,"Shipment deleted: "+input.reason);

        await db.insert(activityLog).values({
          userId: ctx.user.id,
          action: "delete_shipment",
          entityType: "shipment",
          entityId: input.shipmentId,
          details: {
            trackingId: record.trackingId,
            reason: input.reason,
            deletedBy: ctx.user.name,
          },
      });

      if (filesReady) await db.update(operationFiles).set({ content: null, removedAt: new Date(), removedBy: ctx.user.id, removalReason: `Shipment deleted: ${input.reason}`.slice(0, 1000) }).where(and(eq(operationFiles.parentType, "shipment"), eq(operationFiles.parentId, input.shipmentId), sql`${operationFiles.removedAt} IS NULL`));
      await db.delete(trackingEvents).where(eq(trackingEvents.shipmentId, input.shipmentId));
      await db.delete(shipments).where(eq(shipments.id, input.shipmentId));

      return { success: true };
      });
    }),

  // ── SUPER ADMIN: PERMANENTLY DELETE A SINGLE TRACKING EVENT ──
  // Deleting the log entry is only half the story for an event that changed
  // the shipment's status: that status lives in a separate column, set by
  // the same mutation that inserted the event, and nothing reads the
  // event's oldStatus/newStatus back automatically. So: revert the status
  // too, but only when this event is still the current "tip" -- if
  // something later moved the shipment further, rolling back to this
  // event's oldStatus would contradict everything that happened since, so
  // in that case only the log entry comes out for ordinary events. Partial
  // deliveries also roll back their quantity delta; unsafe dependent receipt
  // evidence or later quantity corrections block deletion instead of guessing.
  deleteTrackingEvent: superAdminQuery
    .input(z.object({ eventId: z.number().int().positive() }))
    .mutation(({ input, ctx }) => {
      if (ctx.user.status !== "active") throw new TRPCError({ code: "FORBIDDEN", message: "An active Super Admin account is required." });
      return deleteShipmentEvent(getDb(), input.eventId, ctx.user, EVENT_TYPE_SHIPMENT_DATE_FIELD);
    }),

  correctPartialDeliveryTotal: superAdminQuery
    .input(z.object({
      shipmentId: z.number().int().positive(), expectedDeliveredQty: z.number().int().nullable(),
      expectedRemainingQty: z.number().int().nullable(), expectedStatus: z.string().min(1).max(40),
      expectedTotal: z.number().int().positive(), deliveredQty: z.number().int().min(0),
      reason: z.string().trim().min(10, "Explain the correction in at least 10 characters").max(1000),
    }))
    .mutation(({ input, ctx }) => {
      if (ctx.user.status !== "active") throw new TRPCError({ code: "FORBIDDEN", message: "An active Super Admin account is required." });
      return correctPartialTotal(getDb(), input, ctx.user);
    }),

  // ── STATS ──
  stats: kediQuery
    .input(z.object({ year: z.number().int().min(2000).max(2100).optional(), month: z.number().int().min(1).max(12).optional() }).refine(hasCompleteShipmentMonth, { message: "Choose both a month and year, or leave both empty for all months" }).optional())
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const conditions = [];
      if (input?.year && input?.month) {
        const range = shipmentMonthRange(input.year, input.month);
        conditions.push(gte(shipments.createdAt, range.start));
        conditions.push(lt(shipments.createdAt, range.end));
      }
      if (ctx.user?.role === "driver") {
        conditions.push(eq(shipments.assignedDriverId, ctx.user.id));
      } else if (ctx.user?.role === "branch_manager") {
        conditions.push(ctx.user.branchId ? branchScope(ctx.user.branchId) : sql`1 = 0`);
      }

      const filtered = await db.select().from(shipments).where(conditions.length > 0 ? and(...conditions) : undefined);
      return {
        total: filtered.length,
        created: filtered.filter(s => s.status === "created").length,
        labeled: filtered.filter(s => s.status === "labeled").length,
        active: filtered.filter(s => shipmentFilter("active").statuses.includes(s.status)).length,
        inTransit: filtered.filter(s => shipmentFilter("in_transit_with_3pl").statuses.includes(s.status)).length,
        delivered: filtered.filter(s => shipmentFilter("delivered_or_completed").statuses.includes(s.status)).length,
        cancelled: filtered.filter(s => s.status === "cancelled").length,
      };
    }),

  // ── ATTENTION STATS (overdue / due soon / awaiting acknowledgement) ──
  attentionStats: authedQuery.query(async ({ ctx }) => {
    const db = getDb();
    const todayMs = lagosCalendarDateMs(new Date());

    const conditions = [inArray(shipments.status, IN_TRANSIT_STATUSES as any), sql`${shipments.estimatedDeliveryDate} IS NOT NULL`];
    if (ctx.tplUser) conditions.push(eq(shipments.tplId, ctx.tplUser.tplId));
    if (ctx.user?.role === "driver") conditions.push(eq(shipments.assignedDriverId, ctx.user.id));
    if (ctx.user?.role === "branch_manager") conditions.push(ctx.user.branchId ? branchScope(ctx.user.branchId)! : sql`1 = 0`);
    const query = db.select().from(shipments).where(and(...conditions));

    const results = await query;
    let overdue = 0;
    let dueSoon = 0;
    let onTrack = 0;
    for (const s of results) {
      const daysUntil = Math.round((dateOnlyMs(new Date(s.estimatedDeliveryDate!)) - todayMs) / ONE_DAY_MS);
      if (daysUntil < 0) overdue++;
      else if (daysUntil === 0) dueSoon++;
      else onTrack++;
    }

    // Shipments waiting on THIS branch manager to act: delivered or on their
    // way to their branch (acknowledge), and shipments sitting at their hub
    // (acknowledge receipt, then dispatch onward). Kept separate from `total`
    // below on purpose -- total drives the Dashboard's red/amber "Attention
    // Required" banner, which is about overdue/due-soon shipments, not this
    // unrelated action.
    let awaitingAcknowledgement = 0;
    if (ctx.user?.role === "branch_manager" && ctx.user?.branchId) {
      const branchId = ctx.user.branchId;
      const waiting = await db.select({ id: shipments.id }).from(shipments).where(or(
        and(inArray(shipments.status, ["delivered", "onward_in_transit"]), eq(shipments.destBranchId, branchId)),
        and(eq(shipments.status, "at_hub"), eq(shipments.hubBranchId, branchId)),
      ));
      awaitingAcknowledgement = waiting.length;
    }

    return { overdue, dueSoon, onTrack, total: results.length, awaitingAcknowledgement };
  }),

  // ── FLAG OVERDUE SHIPMENTS ──
  // Auto-detects shipments past their ETA and flags them
  flagOverdue: logisticsQuery
    .input(z.object({ shipmentId: z.number(), notes: z.string().optional() }).optional())
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const todayMs = lagosCalendarDateMs(new Date());

      // If specific shipmentId provided, check just that one
      if (input?.shipmentId) {
        const shipment = await db.select().from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);
        if (!shipment[0] || !shipment[0].estimatedDeliveryDate) return { flagged: 0 };
        const eta = new Date(shipment[0].estimatedDeliveryDate);
        if (dateOnlyMs(eta) < todayMs && (IN_TRANSIT_STATUSES as readonly string[]).includes(shipment[0].status)) {
          await db.insert(trackingEvents).values({
            shipmentId: input.shipmentId,
            eventType: "delay_reported",
            oldStatus: shipment[0].status,
            newStatus: shipment[0].status,
            notes: `OVERDUE: Past estimated delivery date (${eta.toLocaleDateString("en-NG")}). ${input.notes || "Auto-flagged by system."}`,
            createdBy: ctx.user?.id ?? 0,
            actorRole: ctx.user?.role ?? "system",
          });
          return { flagged: 1 };
        }
        return { flagged: 0 };
      }

      // Otherwise scan all active shipments with ETA
      const results = await db.select().from(shipments).where(and(
        inArray(shipments.status, IN_TRANSIT_STATUSES as any),
        sql`${shipments.estimatedDeliveryDate} IS NOT NULL`
      ));

      let flagged = 0;
      for (const s of results) {
        const eta = new Date(s.estimatedDeliveryDate!);
        if (dateOnlyMs(eta) < todayMs) {
          await db.insert(trackingEvents).values({
            shipmentId: s.id,
            eventType: "delay_reported",
            oldStatus: s.status,
            newStatus: s.status,
            notes: `OVERDUE: Past estimated delivery date (${eta.toLocaleDateString("en-NG")}). Auto-flagged by system.`,
            createdBy: ctx.user?.id ?? 0,
            actorRole: ctx.user?.role ?? "system",
          });
          flagged++;
        }
      }
      return { flagged };
    }),

  // ── DRIVER DELIVERIES ──
  myDeliveries: driverQuery
    .input(z.object({ page: z.number().default(1), limit: z.number().default(20) }).optional())
    .query(async ({ input, ctx }) => {
      const db = getDb();
      const page = input?.page ?? 1;
      const limit = input?.limit ?? 20;
      const offset = (page - 1) * limit;
      return db.select().from(shipments)
        .where(eq(shipments.assignedDriverId, ctx.user.id))
        .orderBy(desc(shipments.createdAt))
        .limit(limit).offset(offset);
    }),

  // ── QR SCAN VALIDATE ──
  // Accepts both QR token (from camera scan) and tracking ID (from manual entry)
  qrValidate: authedQuery
    .input(z.object({ token: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      // First try QR token lookup
      let result = await db.select().from(shipments).where(eq(shipments.qrCodeToken, input.token)).limit(1);
      // Fall back to tracking ID lookup for manual entry
      if (!result[0]) {
        result = await db.select().from(shipments).where(eq(shipments.trackingId, input.token)).limit(1);
      }
      if (!result[0]) return null;
      assertShipmentReadAccess(ctx, result[0]);
      const branch = await db.select().from(branches).where(eq(branches.id, result[0].destBranchId)).limit(1);
      return { ...result[0], destinationBranch: branch[0]?.name || "Unknown" };
    }),

  // ── GET TRACKING EVENTS FOR A SHIPMENT ──
  getTrackingHistory: authedQuery
    .input(z.object({ shipmentId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const shipment = await db.select({
        createdAt: shipments.createdAt,
        labeledAt: shipments.labeledAt,
        assignedAt: shipments.assignedAt,
        deliveredAt: shipments.deliveredAt,
        completedAt: shipments.completedAt,
        tplId: shipments.tplId,
        assignedDriverId: shipments.assignedDriverId,
        destBranchId: shipments.destBranchId,
        hubBranchId: shipments.hubBranchId,
      }).from(shipments).where(eq(shipments.id, input.shipmentId)).limit(1);

      if (!shipment[0]) return [];
      assertShipmentReadAccess(ctx, shipment[0]);

      // Automatic reminder/escalation rows exist purely for the reminder
      // scheduler's own bookkeeping (so it doesn't resend every 30 min) --
      // they're noise in the human-facing timeline, so they stay in the
      // table but never render here.
      let rawEvents = (await db.select().from(trackingEvents)
        .where(eq(trackingEvents.shipmentId, input.shipmentId))
        .orderBy(trackingEvents.id))
        .filter(e => e.eventType !== "tpl_update_reminder" && e.eventType !== "tpl_update_overdue")
        .map(e => ({ ...e, photos: parseEventPhotos(e.photos) }));

      // 3PL only ever sees the shipment's story from the moment it was
      // assigned to their company onward -- what happened at KEDI's
      // warehouse before that isn't theirs to see. Uses the LATEST
      // assigned_to_3pl event so a reassignment to a different 3PL
      // correctly resets what the new company can see.
      if (ctx.tplUser) rawEvents = tplVisibleHistory(rawEvents, shipment[0].hubBranchId);

      return fillEventTimestamps(rawEvents, shipment[0] ?? null);
    }),

  // ── ANALYTICS / REPORTS ──
  // Ops-team only (super_admin/admin/logistics_officer/viewer) -- branch
  // managers and drivers no longer get this at all, and nobody gets a
  // narrowed view: everyone allowed here sees the full company picture.
  // No named middleware export for this on purpose (the role list is
  // specific to this one report, not a reusable group).
  //
  // Each metric is scoped to the selected window by its OWN natural date,
  // not one blanket filter: volume/trend by createdAt, performance (on-time,
  // transit time, the 3PL/priority tables) by when the shipment actually
  // finished, reminder/escalation/fallback counts by the event's own time,
  // hub dwell by when the onward dispatch happened. Previously `months` only
  // ever bucketed the trend chart -- every other number here was silently
  // all-time regardless of the selected period.
  analytics: authedQuery
    .input(z.object({ from: z.string(), to: z.string() }))
    .query(async ({ ctx, input }) => {
      if (!ctx.user || !["super_admin", "admin", "logistics_officer", "viewer"].includes(ctx.user.role)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Reports are only available to KEDI's ops team." });
      }
      const db = getDb();
      const since = new Date(input.from);
      const now = new Date(`${input.to}T23:59:59`);
      // The monthly trend chart buckets by calendar month -- cap at 12 bars
      // so a multi-year range still renders a readable chart (shows the
      // most recent 12 months within the selected range).
      const monthsSpan = (now.getFullYear() - since.getFullYear()) * 12 + (now.getMonth() - since.getMonth()) + 1;
      const monthsBack = Math.min(Math.max(monthsSpan, 1), 12);
      const inWindow = (d: unknown) => {
        if (!d) return false;
        const t = new Date(d as string).getTime();
        return !isNaN(t) && t >= since.getTime() && t <= now.getTime();
      };

      const allShipments = await db.select().from(shipments);
      const windowShipments = allShipments.filter(s => inWindow(s.createdAt));

      // A 3PL's job is done at the hub on a hub route, so its on-time result
      // and delivered counts are settled there, not at the final branch.
      const doneStatuses: readonly string[] = TPL_DONE_STATUSES;
      const finished = allShipments.filter(s => {
        const finishedAt = s.deliveredAt ?? s.completedAt;
        return doneStatuses.includes(s.status) && finishedAt && inWindow(finishedAt);
      });

      // Custody event per shipment: the moment the 3PL actually had it --
      // KEDI driver dropped it off, or the 3PL collected it directly. KEDI
      // batch-creates every branch's shipment in one go regardless of
      // whether the warehouse has supplied it yet, so createdAt (and even
      // assignedAt, the administrative "assigned to them" moment) can lag
      // real custody by a lot. Without this, "delivery time" blends KEDI's
      // own pre-handoff wait into what looks like 3PL performance.
      const finishedIds = finished.map(s => s.id);
      const custodyEvents = finishedIds.length > 0
        ? await db.select({ shipmentId: trackingEvents.shipmentId, createdAt: trackingEvents.createdAt })
            .from(trackingEvents)
            .where(and(
              inArray(trackingEvents.shipmentId, finishedIds),
              inArray(trackingEvents.eventType, ["driver_dropoff_at_3pl", "tpl_pickup_from_warehouse"]),
            ))
            .orderBy(trackingEvents.id)
        : [];
      const custodyAtByShipment = new Map<number, Date>();
      for (const e of custodyEvents) {
        if (!custodyAtByShipment.has(e.shipmentId) && isValidEventDate(e.createdAt)) {
          custodyAtByShipment.set(e.shipmentId, new Date(e.createdAt as unknown as string));
        }
      }

      let onTime = 0, late = 0, noEta = 0;
      let kediHoursTotal = 0, kediCount = 0, tplHoursTotal = 0, tplCount = 0;
      const lateShipmentRecords: { shipmentId: number; tplId: number | null; destBranchId: number | null; hubBranchId: number | null; trackingId: string; daysLate: number }[] = [];
      for (const s of finished) {
        const finishedAt = (s.deliveredAt ?? s.completedAt)!;
        if (s.estimatedDeliveryDate) {
          const daysLate = daysLateOf(finishedAt, s.estimatedDeliveryDate);
          if (daysLate === 0) {
            onTime++;
          } else {
            late++;
            lateShipmentRecords.push({
              shipmentId: s.id,
              tplId: s.tplId,
              destBranchId: s.destBranchId,
              hubBranchId: s.hubBranchId,
              trackingId: s.trackingId ?? `#${s.id}`,
              daysLate,
            });
          }
        } else {
          noEta++;
        }
        const custodyAt = custodyAtByShipment.get(s.id);
        if (custodyAt && s.createdAt) {
          const kediHours = (custodyAt.getTime() - new Date(s.createdAt).getTime()) / 3_600_000;
          const tplHours = (new Date(finishedAt).getTime() - custodyAt.getTime()) / 3_600_000;
          if (kediHours >= 0) { kediHoursTotal += kediHours; kediCount++; }
          if (tplHours >= 0) { tplHoursTotal += tplHours; tplCount++; }
        }
      }

      // Reminders/escalations/branch-fallbacks: counted by the event's own
      // time (did this happen during the period), not tied to where the
      // shipment ended up or its current status.
      const tplIdByShipment = new Map<number, number | null>();
      const destOrHubByShipment = new Map<number, number | null>();
      for (const s of allShipments) {
        tplIdByShipment.set(s.id, s.tplId);
        destOrHubByShipment.set(s.id, s.hubBranchId ?? s.destBranchId);
      }
      const signalEvents = await db.select({ shipmentId: trackingEvents.shipmentId, eventType: trackingEvents.eventType, createdAt: trackingEvents.createdAt })
        .from(trackingEvents)
        .where(inArray(trackingEvents.eventType, ["tpl_update_reminder", "tpl_update_overdue", "branch_marked_delivered"]));
      const remindersByTpl = new Map<number, number>();
      const escalationsByTpl = new Map<number, number>();
      const fallbacksByTpl = new Map<number, number>();
      const fallbacksByBranch = new Map<number, number>();
      for (const e of signalEvents) {
        if (!inWindow(e.createdAt)) continue;
        const tplId = tplIdByShipment.get(e.shipmentId);
        if (e.eventType === "tpl_update_reminder" && tplId) remindersByTpl.set(tplId, (remindersByTpl.get(tplId) ?? 0) + 1);
        if (e.eventType === "tpl_update_overdue" && tplId) escalationsByTpl.set(tplId, (escalationsByTpl.get(tplId) ?? 0) + 1);
        if (e.eventType === "branch_marked_delivered") {
          if (tplId) fallbacksByTpl.set(tplId, (fallbacksByTpl.get(tplId) ?? 0) + 1);
          const branchId = destOrHubByShipment.get(e.shipmentId);
          if (branchId) fallbacksByBranch.set(branchId, (fallbacksByBranch.get(branchId) ?? 0) + 1);
        }
      }

      // Detailed issue log per 3PL for the PDF report -- separate from the
      // counts above, which never retain the event's own notes/shipment.
      // delay_reported isn't part of signalEvents (it's not counted toward
      // any KPI), but it's still a real "something went wrong" moment worth
      // surfacing here. Capped to the 5 most recent per 3PL via the id-desc
      // order, so a chronically-escalating 3PL doesn't fill the page.
      const trackingIdByShipment = new Map<number, string>();
      for (const s of allShipments) {
        if (s.trackingId) trackingIdByShipment.set(s.id, s.trackingId);
      }
      const issueEvents = await db.select({ shipmentId: trackingEvents.shipmentId, eventType: trackingEvents.eventType, notes: trackingEvents.notes, createdAt: trackingEvents.createdAt })
        .from(trackingEvents)
        .where(inArray(trackingEvents.eventType, ["delay_reported", "tpl_update_overdue", "branch_marked_delivered"]))
        .orderBy(desc(trackingEvents.id));
      const issuesByTpl = new Map<number, { trackingId: string; eventType: string; notes: string | null; createdAt: unknown }[]>();
      for (const e of issueEvents) {
        if (!inWindow(e.createdAt)) continue;
        const tplId = tplIdByShipment.get(e.shipmentId);
        if (!tplId) continue;
        const list = issuesByTpl.get(tplId) ?? [];
        if (list.length < 5) {
          list.push({
            trackingId: trackingIdByShipment.get(e.shipmentId) ?? `#${e.shipmentId}`,
            eventType: e.eventType,
            notes: e.notes,
            createdAt: e.createdAt,
          });
        }
        issuesByTpl.set(tplId, list);
      }

      // Hub dwell: time between arrival at the hub and onward dispatch,
      // only meaningful for branches that are actually configured as a hub.
      const hubDwellByBranch = new Map<number, { totalHours: number; count: number }>();
      for (const s of allShipments) {
        if (s.hubBranchId && s.hubArrivedAt && s.onwardDispatchedAt && inWindow(s.onwardDispatchedAt)) {
          const hours = (new Date(s.onwardDispatchedAt).getTime() - new Date(s.hubArrivedAt).getTime()) / 3_600_000;
          if (hours >= 0) {
            const entry = hubDwellByBranch.get(s.hubBranchId) ?? { totalHours: 0, count: 0 };
            entry.totalHours += hours; entry.count++;
            hubDwellByBranch.set(s.hubBranchId, entry);
          }
        }
      }

      const branchList = await db.select().from(branches);
      const hubIds = new Set(branchList.map(b => b.hubBranchId).filter((id): id is number => !!id));
      const byBranch = branchList
        .map(b => {
          const items = windowShipments.filter(s => s.destBranchId === b.id);
          const dwell = hubDwellByBranch.get(b.id);
          return {
            branchId: b.id,
            branchName: b.name,
            total: items.length,
            delivered: items.filter(s => doneStatuses.includes(s.status)).length,
            active: items.filter(s => !doneStatuses.includes(s.status) && s.status !== "cancelled").length,
            branchFallbacks: fallbacksByBranch.get(b.id) ?? 0,
            hubDwellHours: hubIds.has(b.id) && dwell ? Math.round((dwell.totalHours / dwell.count) * 10) / 10 : null,
          };
        })
        .filter(b => b.total > 0 || b.branchFallbacks > 0)
        .sort((a, b) => b.total - a.total);

      const tplList = await db.select().from(thirdPartyLogistics);
      const byTpl = tplList
        .map(t => {
          const items = windowShipments.filter(s => s.tplId === t.id);
          const finishedItems = finished.filter(s => s.tplId === t.id);
          const withEta = finishedItems.filter(s => s.estimatedDeliveryDate);
          const tplOnTime = withEta.filter(s => daysLateOf((s.deliveredAt ?? s.completedAt)!, s.estimatedDeliveryDate!) === 0).length;
          let transitTotal = 0, transitCount = 0;
          for (const s of finishedItems) {
            const custodyAt = custodyAtByShipment.get(s.id);
            if (custodyAt) {
              const hours = (new Date((s.deliveredAt ?? s.completedAt)!).getTime() - custodyAt.getTime()) / 3_600_000;
              if (hours >= 0) { transitTotal += hours; transitCount++; }
            }
          }

          // Routes handled: which destinations (or hub, on a hub route) this
          // 3PL actually shipped to this period, and how often -- pure
          // in-memory grouping of data already fetched, no new query.
          const routeCounts = new Map<string, number>();
          for (const s of items) {
            const destId = s.hubBranchId ?? s.destBranchId;
            const destName = branchList.find(b => b.id === destId)?.name ?? "Unknown";
            routeCounts.set(destName, (routeCounts.get(destName) ?? 0) + 1);
          }
          const routes = [...routeCounts.entries()]
            .map(([branchName, count]) => ({ branchName, count }))
            .sort((a, b) => b.count - a.count);

          return {
            tplId: t.id,
            tplName: t.name,
            total: items.length,
            onTimeRate: withEta.length > 0 ? Math.round((tplOnTime / withEta.length) * 100) : null,
            avgTransitDays: transitCount > 0 ? Math.round((transitTotal / transitCount / 24) * 10) / 10 : null,
            reminders: remindersByTpl.get(t.id) ?? 0,
            escalations: escalationsByTpl.get(t.id) ?? 0,
            branchFallbacks: fallbacksByTpl.get(t.id) ?? 0,
            routes,
            issues: issuesByTpl.get(t.id) ?? [],
          };
        })
        .filter(t => t.total > 0 || t.reminders > 0 || t.escalations > 0)
        .sort((a, b) => b.total - a.total);

      const priorityBreakdown = (["urgent", "normal", "low"] as const)
        .map(priority => {
          const items = finished.filter(s => s.priority === priority);
          const withEta = items.filter(s => s.estimatedDeliveryDate);
          const pOnTime = withEta.filter(s => daysLateOf((s.deliveredAt ?? s.completedAt)!, s.estimatedDeliveryDate!) === 0).length;
          return {
            priority,
            total: items.length,
            onTimeRate: withEta.length > 0 ? Math.round((pOnTime / withEta.length) * 100) : null,
          };
        })
        .filter(p => p.total > 0);

      // Named, sorted (worst first) so the report can actually say which
      // shipments were late and by how many days -- `late` above is only
      // ever a count, never a list of which ones.
      const lateShipments = lateShipmentRecords
        .map(r => ({
          trackingId: r.trackingId,
          tplName: tplList.find(t => t.id === r.tplId)?.name ?? "Unassigned",
          destBranchName: branchList.find(b => b.id === (r.hubBranchId ?? r.destBranchId))?.name ?? "Unknown",
          daysLate: r.daysLate,
        }))
        .sort((a, b) => b.daysLate - a.daysLate);

      const statusBreakdown = SHIPMENT_STATUSES
        .map(status => ({
          status,
          label: STATUS_LABELS[status] || status,
          count: windowShipments.filter(s => s.status === status).length,
        }))
        .filter(s => s.count > 0);

      const monthly: { label: string; created: number; delivered: number }[] = [];
      for (let i = monthsBack - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const y = d.getFullYear(), m = d.getMonth();
        const created = allShipments.filter(s => s.createdAt && new Date(s.createdAt).getFullYear() === y && new Date(s.createdAt).getMonth() === m).length;
        const delivered = allShipments.filter(s => {
          const finishedAt = s.deliveredAt ?? s.completedAt;
          return finishedAt && new Date(finishedAt).getFullYear() === y && new Date(finishedAt).getMonth() === m;
        }).length;
        monthly.push({ label: d.toLocaleDateString("en-NG", { month: "short" }), created, delivered });
      }

      return {
        totalShipments: windowShipments.length,
        onTime, late, noEta,
        onTimeRate: (onTime + late) > 0 ? Math.round((onTime / (onTime + late)) * 100) : null,
        avgTplTransitDays: tplCount > 0 ? Math.round((tplHoursTotal / tplCount / 24) * 10) / 10 : null,
        avgKediProcessingDays: kediCount > 0 ? Math.round((kediHoursTotal / kediCount / 24) * 10) / 10 : null,
        byBranch, byTpl, monthly, statusBreakdown, priorityBreakdown, lateShipments,
      };
    }),

  // ── REPORTS: DRILL INTO ONE 3PL'S HISTORY ──
  // Tapping a row in the Reports 3PL table opens this -- always the trailing
  // 12 months regardless of whatever range is selected on the main report,
  // since the point of a trend view is the longer-term pattern (a narrow
  // main-report window could otherwise render a near-empty 1-bar chart).
  // Same ops-team gate as `analytics`; deliberately not sharing logic with
  // it -- each is small and self-contained, matching this file's style.
  tplTrend: authedQuery
    .input(z.object({ tplId: z.number() }))
    .query(async ({ ctx, input }) => {
      if (!ctx.user || !["super_admin", "admin", "logistics_officer", "viewer"].includes(ctx.user.role)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Reports are only available to KEDI's ops team." });
      }
      const db = getDb();
      const now = new Date();
      const since = new Date(now.getFullYear(), now.getMonth() - 11, 1);
      const doneStatuses: readonly string[] = TPL_DONE_STATUSES;

      const items = await db.select().from(shipments).where(eq(shipments.tplId, input.tplId));
      const finished = items.filter(s => {
        const finishedAt = s.deliveredAt ?? s.completedAt;
        if (!doneStatuses.includes(s.status) || !finishedAt) return false;
        const t = new Date(finishedAt).getTime();
        return t >= since.getTime() && t <= now.getTime();
      });

      const monthly: { label: string; total: number; onTimeRate: number | null }[] = [];
      for (let i = 11; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const y = d.getFullYear(), m = d.getMonth();
        const monthItems = finished.filter(s => {
          const finishedAt = (s.deliveredAt ?? s.completedAt)!;
          const fd = new Date(finishedAt);
          return fd.getFullYear() === y && fd.getMonth() === m;
        });
        const withEta = monthItems.filter(s => s.estimatedDeliveryDate);
        const onTime = withEta.filter(s => daysLateOf((s.deliveredAt ?? s.completedAt)!, s.estimatedDeliveryDate!) === 0).length;
        monthly.push({
          label: d.toLocaleDateString("en-NG", { month: "short" }),
          total: monthItems.length,
          onTimeRate: withEta.length > 0 ? Math.round((onTime / withEta.length) * 100) : null,
        });
      }

      const tpl = await db.select({ name: thirdPartyLogistics.name }).from(thirdPartyLogistics).where(eq(thirdPartyLogistics.id, input.tplId)).limit(1);
      return { tplName: tpl[0]?.name || "Unknown", monthly };
    }),

  // ── REPORTS: DRILL INTO ONE BRANCH'S HISTORY ──
  // Same trailing-12-months design as tplTrend, above.
  branchTrend: authedQuery
    .input(z.object({ branchId: z.number() }))
    .query(async ({ ctx, input }) => {
      if (!ctx.user || !["super_admin", "admin", "logistics_officer", "viewer"].includes(ctx.user.role)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Reports are only available to KEDI's ops team." });
      }
      const db = getDb();
      const now = new Date();
      const since = new Date(now.getFullYear(), now.getMonth() - 11, 1);
      const doneStatuses: readonly string[] = TPL_DONE_STATUSES;

      const allItems = await db.select().from(shipments).where(eq(shipments.destBranchId, input.branchId));
      const items = allItems.filter(s => s.createdAt && new Date(s.createdAt).getTime() >= since.getTime());
      const ids = items.map(s => s.id);
      const fallbackEvents = ids.length > 0
        ? await db.select({ shipmentId: trackingEvents.shipmentId, createdAt: trackingEvents.createdAt })
            .from(trackingEvents)
            .where(and(inArray(trackingEvents.shipmentId, ids), eq(trackingEvents.eventType, "branch_marked_delivered")))
        : [];

      const monthly: { label: string; total: number; delivered: number; branchFallbacks: number }[] = [];
      for (let i = 11; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const y = d.getFullYear(), m = d.getMonth();
        const monthItems = items.filter(s => s.createdAt && new Date(s.createdAt).getFullYear() === y && new Date(s.createdAt).getMonth() === m);
        const monthItemIds = new Set(monthItems.map(s => s.id));
        const fallbacks = fallbackEvents.filter(e => {
          if (!monthItemIds.has(e.shipmentId) || !e.createdAt) return false;
          const ed = new Date(e.createdAt);
          return ed.getFullYear() === y && ed.getMonth() === m;
        }).length;
        monthly.push({
          label: d.toLocaleDateString("en-NG", { month: "short" }),
          total: monthItems.length,
          delivered: monthItems.filter(s => doneStatuses.includes(s.status)).length,
          branchFallbacks: fallbacks,
        });
      }

      const branch = await db.select({ name: branches.name }).from(branches).where(eq(branches.id, input.branchId)).limit(1);
      return { branchName: branch[0]?.name || "Unknown", monthly };
    }),

  // ── RECENT ACTIVITY (for the in-app notification center) ──
  recentActivity: authedQuery
    .input(z.object({ limit: z.number().min(1).max(100).default(30) }).optional())
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const limit = input?.limit ?? 30;

      let shipmentIds: number[] | null = null;
      let tplHubShipmentIds: number[] = [];
      if (ctx.user?.role === "driver") {
        const rows = await db.select({ id: shipments.id }).from(shipments).where(eq(shipments.assignedDriverId, ctx.user.id));
        shipmentIds = rows.map(r => r.id);
      } else if (ctx.user?.role === "branch_manager") {
        const rows = await db.select({ id: shipments.id }).from(shipments).where(ctx.user.branchId ? branchScope(ctx.user.branchId) : sql`1 = 0`);
        shipmentIds = rows.map(r => r.id);
      } else if (ctx.tplUser) {
        // 3PL users only ever see activity for shipments assigned to their own company.
        const rows = await db.select({ id: shipments.id, hubBranchId: shipments.hubBranchId }).from(shipments).where(eq(shipments.tplId, ctx.tplUser.tplId));
        shipmentIds = rows.map(r => r.id);
        tplHubShipmentIds = rows.filter(r => r.hubBranchId).map(r => r.id);
      }
      if (shipmentIds && shipmentIds.length === 0) return { events: [] };

      let eventsCondition = shipmentIds ? inArray(trackingEvents.shipmentId, shipmentIds) : undefined;

      if (ctx.tplUser && shipmentIds && shipmentIds.length > 0) {
        // 3PL only ever sees activity from the moment each shipment was
        // assigned to their company onward -- what happened at KEDI's
        // warehouse before that isn't theirs to see. Pushed into the SQL
        // condition (not filtered after the fact) so `.limit(limit)` below
        // applies to the already-scoped set, same fix as the Dashboard
        // month-selector bug from earlier this session.
        const assignEvents = await db.select({ shipmentId: trackingEvents.shipmentId, id: trackingEvents.id })
          .from(trackingEvents)
          .where(and(inArray(trackingEvents.shipmentId, shipmentIds), eq(trackingEvents.eventType, "assigned_to_3pl")))
          .orderBy(trackingEvents.id);
        const cutoffByShipment = new Map<number, number>();
        for (const row of assignEvents) cutoffByShipment.set(row.shipmentId, row.id); // latest (highest id) wins

        // On a hub route their job ends at the hub: the first delivery event
        // (theirs, or the hub recording arrival) is the last one they see.
        const endByShipment = new Map<number, number>();
        if (tplHubShipmentIds.length > 0) {
          const deliveryEvents = await db.select({ shipmentId: trackingEvents.shipmentId, id: trackingEvents.id })
            .from(trackingEvents)
            .where(and(
              inArray(trackingEvents.shipmentId, tplHubShipmentIds),
              inArray(trackingEvents.eventType, ["tpl_full_delivery", "branch_marked_delivered"]),
            ))
            .orderBy(trackingEvents.id);
          for (const row of deliveryEvents) {
            const start = cutoffByShipment.get(row.shipmentId);
            if (start !== undefined && row.id >= start && !endByShipment.has(row.shipmentId)) endByShipment.set(row.shipmentId, row.id);
          }
        }

        const scopedIds = [...cutoffByShipment.keys()];
        eventsCondition = scopedIds.length > 0
          ? or(...scopedIds.map(id => and(
              eq(trackingEvents.shipmentId, id),
              gte(trackingEvents.id, cutoffByShipment.get(id)!),
              endByShipment.has(id) ? lte(trackingEvents.id, endByShipment.get(id)!) : undefined,
            )))
          : sql`1 = 0`; // no shipment has been assigned yet -- nothing to show
      }

      const events = await db.select().from(trackingEvents)
        // Historical corrections remain in tracking history, never in the bell
        // or unread count. Keep this exclusion after removing the temporary tool.
        .where(and(eventsCondition, sql`(${trackingEvents.actorRole} IS NULL OR ${trackingEvents.actorRole} <> 'system_backfill')`))
        .orderBy(desc(trackingEvents.id))
        .limit(limit);

      const ids = [...new Set(events.map(e => e.shipmentId))];
      const shipmentRows = ids.length > 0
        ? await db.select({
            id: shipments.id,
            trackingId: shipments.trackingId,
            createdAt: shipments.createdAt,
            labeledAt: shipments.labeledAt,
            assignedAt: shipments.assignedAt,
            deliveredAt: shipments.deliveredAt,
            completedAt: shipments.completedAt,
          }).from(shipments).where(inArray(shipments.id, ids))
        : [];

      return {
        events: events.map(e => {
          const shipmentRow = shipmentRows.find(s => s.id === e.shipmentId);
          const validTime = isValidEventDate(e.createdAt);
          const anchorField = EVENT_TYPE_SHIPMENT_DATE_FIELD[e.eventType];
          const anchorValue = anchorField && shipmentRow ? shipmentRow[anchorField] : null;
          const fallback = isValidEventDate(anchorValue) ? anchorValue : shipmentRow?.createdAt;
          return {
            ...e,
            createdAt: validTime ? e.createdAt : (fallback ?? e.createdAt),
            estimatedTime: !validTime,
            trackingId: shipmentRow?.trackingId || `#${e.shipmentId}`,
          };
        }),
      };
    }),

  // ── TEST: RUN THE 3PL REMINDER CHECK NOW ──
  // The real check runs on its own schedule (api/boot.ts, every 30 min) --
  // this just lets a super admin trigger one pass on demand to verify it's
  // working, rather than waiting for a real 6-hour gap.
  runTplReminderCheck: superAdminQuery
    .mutation(async () => {
      return checkTplUpdateReminders();
    }),
});
