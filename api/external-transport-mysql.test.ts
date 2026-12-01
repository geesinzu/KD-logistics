import { beforeAll, beforeEach, afterAll, describe, it, expect, vi } from "vitest";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import type { TrpcContext } from "./context";
import { shipmentRouter } from "./shipment-router";
import { externalTransportRouter } from "./external-transport-router";
vi.mock("./lib/push", async original => ({ ...(await original<object>()), notify3plAssigned: vi.fn(async () => {}), notifyDriverAssigned: vi.fn(async () => {}), notify3plStatusUpdate: vi.fn(async () => {}), notifyBranchMarkedDelivered: vi.fn(async () => {}), notifyShipmentCompleted: vi.fn(async () => {}), notifyDriverPickedUp: vi.fn(async () => {}), notifyDriverDroppedAtTpl: vi.fn(async () => {}) }));
const url = process.env.KEDI_EXTERNAL_TEST_URL;
const ctx = (role = "logistics_officer", id = 2, branchId: number | null = null) => ({ req: new Request("http://localhost"), resHeaders: new Headers(), user: { id, name: "Local actor", role, branchId, status: "active" } }) as TrpcContext;
const normal = (c = ctx()) => shipmentRouter.createCaller(c);
const ext = (c = ctx()) => externalTransportRouter.createCaller(c);
const config = { contactName: "Ada", contactPhone: "08000000000", waybill: "WB-1" };
const photo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR0cAAAAASUVORK5CYII=";
describe.skipIf(!url)("external transport on isolated MySQL", () => {
  let db: Connection;
  const rows = async (query: string) => (await db.query<RowDataPacket[]>(query))[0];
  beforeAll(async () => { const u = new URL(url!); if (!["localhost","127.0.0.1"].includes(u.hostname) || !u.pathname.endsWith("_test") || process.env.DATABASE_URL !== url) throw Error("Matching localhost _test URLs required"); db = await createConnection(url!); });
  afterAll(async () => { await db?.query("DROP TRIGGER IF EXISTS fail_external_event"); await db?.query("DELETE FROM activity_log WHERE action IN ('external_transport_configured','external_transport_update')"); await db?.end(); });
  beforeEach(async () => {
    await db.query("DROP TRIGGER IF EXISTS fail_external_event");
    for (const t of ["tracking_events","shipments","activity_log","users","branches","third_party_logistics"]) await db.query(`DELETE FROM ${t}`);
    await db.query("INSERT INTO branches(id,name,code,status) VALUES(2,'Makurdi','MKD','active'),(3,'Enugu','ENU','active'),(19,'Lagos HQ','LHQ','active')");
    await db.query("INSERT INTO users(id,name,phone,password_hash,role,status,branch_id) VALUES(1,'Super','08000000001','unused','super_admin','active',NULL),(2,'Logistics','08000000002','unused','logistics_officer','active',NULL),(3,'Creator','08000000003','unused','shipment_creator','active',NULL),(4,'Warehouse','08000000004','unused','warehouse_supply','active',NULL),(5,'Driver','08000000005','unused','driver','active',NULL),(6,'Makurdi','08000000006','unused','branch_manager','active',2),(7,'Enugu','08000000007','unused','branch_manager','active',3)");
    await db.query("INSERT INTO third_party_logistics(id,name,code,status,contact_person,phone) VALUES(10,'External Carrier','EXT','active','Ada','08000000000'),(11,'Other Carrier','OTH','active','Bola','08000000011')");
    await db.query("INSERT INTO shipments(id,tracking_id,created_by,dest_branch_id,actual_item_count,status) VALUES(100,'KEDI-MK-EXT',3,2,50,'labeled')");
  });
  const assign = (driver = false) => normal().assign3pl({ shipmentId: 100, tplId: 10, tplPickupType: driver ? "kedi_driver_drop" : "tpl_pickup_direct", assignedDriverId: driver ? 5 : undefined, estimatedDeliveryDate: "2027-01-10", externalTransport: config });
  const update = (action: "handover" | "departed" | "progress" | "delay", expectedStatus: string) => ({ shipmentId: 100, action, expectedStatus, source: "phone" as const, reportedBy: "Ada", occurredAt: new Date().toISOString(), location: "Lagos", note: "Company confirmed this by phone.", receivedQty: action === "handover" ? 50 : undefined });
  it("direct pickup → logistics acceptance/transit → branch partial/full receipt with photos", async () => {
    await assign(); expect(await ext().get({ shipmentId: 100 })).toMatchObject({ ...config, tplId: 10 });
    await ext().recordUpdate(update("handover", "waiting_3pl_pickup"));
    await ext().recordUpdate(update("departed", "tpl_confirmed"));
    expect((await rows("SELECT status,delivered_qty FROM shipments WHERE id=100"))[0]).toMatchObject({ status: "in_transit_with_3pl", delivered_qty: null });
    const event = (await rows("SELECT * FROM tracking_events WHERE event_type='tpl_location_update'"))[0];
    expect(event).toMatchObject({ created_by: 2, actor_role: "logistics_officer", actor_type: "kedi_user" }); expect(event.notes).toContain("on behalf of External Carrier"); expect(event.notes).toContain("reported by: Ada");
    await expect(ext(ctx("branch_manager", 6, 2)).recordUpdate(update("progress", "in_transit_with_3pl"))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await normal(ctx("branch_manager", 6, 2)).markReceivedByBranch({ shipmentId: 100, receivedAt: new Date().toISOString(), receivedQty: 38, photos: [photo], note: "12 missing; one bag torn" });
    expect((await rows("SELECT status,delivered_qty,remaining_qty FROM shipments WHERE id=100"))[0]).toMatchObject({ status: "partially_delivered", delivered_qty: 38, remaining_qty: 12 });
    const savedPhotos = (await rows("SELECT photos FROM tracking_events WHERE event_type='branch_marked_delivered' ORDER BY id DESC LIMIT 1"))[0].photos;
    expect(typeof savedPhotos === "string" ? JSON.parse(savedPhotos) : savedPhotos).toEqual([photo]);
    await expect(ext().recordUpdate(update("departed", "partially_delivered"))).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await ext().recordUpdate(update("progress", "partially_delivered"));
    expect((await rows("SELECT status,delivered_qty,remaining_qty FROM shipments WHERE id=100"))[0]).toMatchObject({ status: "partially_delivered", delivered_qty: 38, remaining_qty: 12 });
    await normal(ctx("branch_manager", 6, 2)).markReceivedByBranch({ shipmentId: 100, receivedAt: new Date().toISOString(), receivedQty: 50 });
    expect((await rows("SELECT status,remaining_qty FROM shipments WHERE id=100"))[0]).toMatchObject({ status: "completed", remaining_qty: 0 });
  });
  it("keeps the KEDI driver pickup/drop-off before logistics can accept", async () => {
    await assign(true);
    await expect(ext().recordUpdate(update("handover", "waiting_driver_pickup"))).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // Driver scans are covered by the existing security suite; replay their stages here.
    await db.query("UPDATE shipments SET status='picked_up' WHERE id=100");
    await normal(ctx("driver", 5)).driverDropAt3pl({ shipmentId: 100, tplRepName: "Ada" });
    expect((await rows("SELECT notes FROM tracking_events WHERE event_type='driver_dropoff_at_3pl'"))[0].notes).toContain("KEDI logistics records");
    await ext().recordUpdate(update("handover", "at_3pl"));
  });
  it("blocks old portal mutations, unrelated branch reads, stale and future updates", async () => {
    await assign();
    await expect(normal().tplPickupFromWarehouse({ shipmentId: 100, receivedQty: 50 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const partner = shipmentRouter.createCaller({ req: new Request("http://localhost"), resHeaders: new Headers(), tplUser: { id: 10, tplId: 10, role: "tpl_admin", status: "active" } } as TrpcContext);
    await expect(partner.tplPickupFromWarehouse({ shipmentId: 100, receivedQty: 50 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(ext(ctx("branch_manager", 7, 3)).get({ shipmentId: 100 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(ext().recordUpdate(update("handover", "at_3pl"))).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(ext().recordUpdate({ ...update("handover", "waiting_3pl_pickup"), occurredAt: "2099-01-01T00:00:00.000Z" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ext().recordUpdate({ ...update("handover", "waiting_3pl_pickup"), receivedQty: 51 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("requires reviewed contact after assignment correction and audits changes", async () => {
    await assign(); await db.query("UPDATE shipments SET tpl_id=11 WHERE id=100");
    expect((await ext().get({ shipmentId: 100 }))?.needsContactReview).toBe(true);
    await expect(ext().recordUpdate(update("handover", "waiting_3pl_pickup"))).rejects.toMatchObject({ code: "CONFLICT" });
    await ext().updateContact({ shipmentId: 100, expectedTplId: 11, contactName: "Bola", contactPhone: "08000000011", waybill: "WB-2" });
    await ext().recordUpdate(update("handover", "waiting_3pl_pickup"));
    expect((await rows("SELECT notes FROM tracking_events WHERE event_type='tpl_receipt_confirmed'"))[0].notes).toContain("Other Carrier");
  });
  it("rolls back state and history together and leaves normal app assignments alone", async () => {
    await assign(); await db.query("CREATE TRIGGER fail_external_event BEFORE INSERT ON tracking_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test rollback'");
    await expect(ext().recordUpdate(update("handover", "waiting_3pl_pickup"))).rejects.toBeTruthy();
    expect((await rows("SELECT status FROM shipments WHERE id=100"))[0].status).toBe("waiting_3pl_pickup");
    expect(await rows("SELECT id FROM activity_log WHERE action='external_transport_update'")).toHaveLength(0);
    await db.query("DROP TRIGGER fail_external_event");
    await db.query("INSERT INTO shipments(id,tracking_id,created_by,dest_branch_id,actual_item_count,status) VALUES(101,'KEDI-MK-NORMAL',3,2,50,'labeled')");
    await normal().assign3pl({ shipmentId: 101, tplId: 10, tplPickupType: "tpl_pickup_direct" });
    expect(await ext().get({ shipmentId: 101 })).toBe(null);
    await normal().tplPickupFromWarehouse({ shipmentId: 101, receivedQty: 50 });
  });
});
