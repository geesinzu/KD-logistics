import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import {
  createConnection,
  type Connection,
  type RowDataPacket,
} from "mysql2/promise";
import { shipmentRouter } from "./shipment-router";
import type { TrpcContext } from "./context";
const { hubNotice, onwardNotice } = vi.hoisted(() => ({
  hubNotice: vi.fn(async () => {}),
  onwardNotice: vi.fn(async () => {}),
}));
vi.mock("./lib/push", async original => ({
  ...(await original<typeof import("./lib/push")>()),
  notifyHubAcknowledged: hubNotice,
  notifyOnwardDispatched: onwardNotice,
}));
const url = process.env.KEDI_SHIPMENT_TEST_URL;
const caller = (branchId?: number) =>
  shipmentRouter.createCaller({
    req: new Request("http://localhost"),
    resHeaders: new Headers(),
    user: {
      id: branchId ?? 1,
      name: "Local manager",
      role: branchId ? "branch_manager" : "super_admin",
      branchId,
      status: "active",
    },
  } as TrpcContext);
describe.skipIf(!url)("Abuja, PH and Kano hub workflow parity", () => {
  let db: Connection;
  const rows = async (q: string, params: unknown[] = []) =>
    (await db.query<RowDataPacket[]>(q, params))[0];
  beforeAll(async () => {
    const target = new URL(url!);
    if (
      !["localhost", "127.0.0.1"].includes(target.hostname) ||
      !target.pathname.endsWith("_test") ||
      process.env.DATABASE_URL !== url
    )
      throw Error("Matching isolated local test URLs required");
    db = await createConnection(url!);
    for (const table of [
      "tracking_events",
      "activity_log",
      "shipments",
      "branches",
      "users",
    ])
      await db.query(`DELETE FROM ${table}`);
    await db.query(
      "INSERT INTO branches(id,name,code,status,hub_branch_id) VALUES(2,'MAKURDI','MAK','active',NULL),(3,'Kedi-Abuja','ABJ','active',NULL),(4,'Uyo','UYO','active',5),(5,'PH','PH','active',NULL),(6,'Kano','KAN','active',NULL),(7,'Yola','YOL','active',6),(8,'Unrelated','OTH','active',NULL)"
    );
    await db.query(
      "INSERT INTO users(id,name,phone,password_hash,role,status,branch_id) VALUES(1,'Local super','90001','unused','super_admin','active',NULL),(2,'Makurdi','90002','unused','branch_manager','active',2),(3,'Abuja','90003','unused','branch_manager','active',3),(4,'Uyo','90004','unused','branch_manager','active',4),(5,'PH','90005','unused','branch_manager','active',5),(6,'Kano','90006','unused','branch_manager','active',6),(7,'Yola','90007','unused','branch_manager','active',7)"
    );
  });
  afterAll(async () => {
    await db?.end();
  });
  it.each([
    { name: "Abuja", hub: 3, dest: 2 },
    { name: "PH", hub: 5, dest: 4 },
    { name: "Kano", hub: 6, dest: 7 },
  ])(
    "uses the same receipt/onward/final workflow for $name",
    async ({ hub, dest }) => {
      const { shipmentId } = await caller().create({
        destBranchId: dest,
        ...(dest === 2 ? { deliveryRoute: "hub" as const } : {}),
      });
      await db.query(
        "UPDATE shipments SET status='tpl_confirmed',actual_item_count=50,tpl_id=10 WHERE id=?",
        [shipmentId]
      );
      await caller().tplUpdateLocation({
        shipmentId,
        location: "Hub receiving office",
        updateType: "full_delivery",
      });
      expect(
        (
          await rows("SELECT status,hub_branch_id FROM shipments WHERE id=?", [
            shipmentId,
          ])
        )[0]
      ).toMatchObject({ status: "at_hub", hub_branch_id: hub });
      expect((await caller(hub).getById({ id: shipmentId }))?.id).toBe(
        shipmentId
      );
      expect((await caller(dest).getById({ id: shipmentId }))?.id).toBe(
        shipmentId
      );
      await expect(caller(8).getById({ id: shipmentId })).rejects.toMatchObject(
        { code: "FORBIDDEN" }
      );
      await expect(
        caller(dest).acknowledgeAtHub({ shipmentId, receivedQty: 50 })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller(hub).dispatchOnward({
          shipmentId,
          vehicle: "Local test transport",
        })
      ).rejects.toThrow(/Acknowledge receipt/);
      await caller(hub).acknowledgeAtHub({ shipmentId, receivedQty: 50 });
      expect(hubNotice).toHaveBeenCalledWith(shipmentId, hub);
      await expect(
        caller(dest).dispatchOnward({
          shipmentId,
          vehicle: "Local test transport",
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await caller(hub).dispatchOnward({
        shipmentId,
        vehicle: "Local test transport",
        waybill: "LOCAL-1",
        expectedDate: "2026-12-10",
      });
      expect(onwardNotice).toHaveBeenCalledWith(shipmentId, "2026-12-10", hub);
      expect(
        (await rows("SELECT status FROM shipments WHERE id=?", [shipmentId]))[0]
          .status
      ).toBe("onward_in_transit");
      await caller(dest).acknowledgeDelivery({ shipmentId, receivedQty: 38 });
      expect(
        (
          await rows(
            "SELECT status,delivered_qty,remaining_qty FROM shipments WHERE id=?",
            [shipmentId]
          )
        )[0]
      ).toMatchObject({
        status: "partially_delivered",
        delivered_qty: 38,
        remaining_qty: 12,
      });
      await caller(dest).acknowledgeDelivery({ shipmentId, receivedQty: 50 });
      expect(
        (
          await rows(
            "SELECT status,delivered_qty,remaining_qty FROM shipments WHERE id=?",
            [shipmentId]
          )
        )[0]
      ).toMatchObject({
        status: "completed",
        delivered_qty: 50,
        remaining_qty: 0,
      });
      const events = await rows(
        "SELECT event_type FROM tracking_events WHERE shipment_id=? ORDER BY id",
        [shipmentId]
      );
      expect(events.map(e => e.event_type)).toEqual([
        "created",
        "tpl_full_delivery",
        "hub_acknowledged",
        "onward_dispatched",
        "delivery_acknowledged",
        "delivery_acknowledged",
      ]);
    }
  );
  it("corrects carrier-delivered Abuja arrival, preserving dates, then enables normal hub actions", async () => {
    await db.query(
      "INSERT INTO shipments(id,created_by,dest_branch_id,status,actual_item_count,delivered_qty,remaining_qty,delivered_at,delivery_reported_by) VALUES(780068,1,2,'delivered',50,50,0,'2026-12-01 10:00:00','tpl')"
    );
    await db.query(
      "INSERT INTO tracking_events(shipment_id,event_type) VALUES(780068,'tpl_full_delivery')"
    );
    const input = {
      shipmentId: 780068,
      expectedStatus: "delivered",
      confirmed: true as const,
    };
    await expect(caller().correctMakurdiHub(input)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await caller().correctMakurdiHub({ ...input, carrierDeliveredToHub: true });
    const [s] = await rows(
      "SELECT status,hub_branch_id,delivered_at,hub_arrived_at FROM shipments WHERE id=780068"
    );
    expect(s).toMatchObject({ status: "at_hub", hub_branch_id: 3 });
    expect(s.hub_arrived_at).toEqual(s.delivered_at);
    await caller(3).acknowledgeAtHub({ shipmentId: 780068, receivedQty: 50 });
    await caller(3).dispatchOnward({
      shipmentId: 780068,
      vehicle: "Local test transport",
    });
    await caller(2).acknowledgeDelivery({
      shipmentId: 780068,
      receivedQty: 50,
    });
    expect(
      (await rows("SELECT status FROM shipments WHERE id=780068"))[0].status
    ).toBe("completed");
  });
  it.each(["branch_marked_delivered", "delivery_acknowledged"])(
    "does not reinterpret a recorded %s as carrier-only receipt",
    async event => {
      await db.query("DELETE FROM shipments WHERE id=780065");
      await db.query("DELETE FROM tracking_events WHERE shipment_id=780065");
      await db.query(
        "INSERT INTO shipments(id,created_by,dest_branch_id,status,actual_item_count,delivered_qty,remaining_qty,delivered_at,delivery_reported_by) VALUES(780065,1,2,'delivered',50,50,0,'2026-12-01 10:00:00','tpl')"
      );
      await db.query(
        "INSERT INTO tracking_events(shipment_id,event_type) VALUES(780065,?)",
        [event]
      );
      await expect(
        caller().correctMakurdiHub({
          shipmentId: 780065,
          expectedStatus: "delivered",
          confirmed: true,
          carrierDeliveredToHub: true,
        })
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    }
  );
});
