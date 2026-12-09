import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import { shipmentRouter } from "./shipment-router";
import type { TrpcContext } from "./context";
const url = process.env.KEDI_SHIPMENT_TEST_URL;
describe.skipIf(!url)("shipment route persistence on local MySQL",()=>{
  let db: Connection;
  const api = shipmentRouter.createCaller({req:new Request("http://localhost"),resHeaders:new Headers(),user:{id:1,name:"Local",role:"super_admin",status:"active"}} as TrpcContext);
  beforeAll(async()=>{
    const target = new URL(url!);
    if(!["localhost","127.0.0.1"].includes(target.hostname)||!target.pathname.endsWith("_test")||process.env.DATABASE_URL!==url)throw Error("Matching local test URLs required");
    db=await createConnection(url!);
    await db.query("DELETE FROM tracking_events");
    await db.query("DELETE FROM shipments");
    await db.query("DELETE FROM branches");
    await db.query("INSERT INTO branches(id,name,code,status,hub_branch_id) VALUES (2,'MAKURDI','MK','active',NULL),(3,'Abuja','AB','active',NULL),(4,'Uyo','UY','active',3)");
  });
  afterAll(async()=>{await db?.end()});
  it("persists both routes in single and bulk creation, preserves defaults and snapshots",async()=>{
    const direct=await api.create({destBranchId:2,deliveryRoute:"direct"});
    const hub=await api.create({destBranchId:2,deliveryRoute:"hub"});
    await api.createBulk({branches:[{destBranchId:2,deliveryRoute:"direct"},{destBranchId:2,deliveryRoute:"hub"},{destBranchId:4}]});
    const [rows]=await db.query<RowDataPacket[]>("SELECT hub_branch_id FROM shipments ORDER BY id");
    expect(rows.map(r=>r.hub_branch_id)).toEqual([null,3,null,3,3]);
    await db.query("UPDATE branches SET hub_branch_id=3 WHERE id=2");
    const [snapshot]=await db.query<RowDataPacket[]>("SELECT hub_branch_id FROM shipments WHERE id IN (?,?) ORDER BY id",[direct.shipmentId,hub.shipmentId]);
    expect(snapshot.map(r=>r.hub_branch_id)).toEqual([null,3]);
  });
  it("rolls back a bulk batch when Abuja is unavailable",async()=>{
    await db.query("UPDATE branches SET status='inactive' WHERE id=3");
    const [before]=await db.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM shipments");
    await expect(api.createBulk({branches:[{destBranchId:2,deliveryRoute:"direct"},{destBranchId:2,deliveryRoute:"hub"}]})).rejects.toMatchObject({code:"BAD_REQUEST"});
    const [after]=await db.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM shipments");
    expect(after[0].n).toBe(before[0].n);
  });
});
