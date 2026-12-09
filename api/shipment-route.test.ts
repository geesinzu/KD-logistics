import { describe, expect, it } from "vitest";
import { resolveShipmentHub } from "../contracts/shipment-route";
const makurdi = { name: "MAKURDI", hubBranchId: null };
const abuja = { id: 123, name: "Abuja", status: "active", hubBranchId: null };
describe("Makurdi delivery route", () => {
  it("snapshots Abuja's actual directory ID for hub delivery", () => {
    expect(resolveShipmentHub(makurdi, "hub", [abuja])).toBe(123);
  });
  it("allows direct delivery even if the branch has a default hub", () => {
    expect(resolveShipmentHub({ ...makurdi, hubBranchId: 123 }, "direct", [abuja])).toBeNull();
  });
  it("preserves existing defaults for clients that omit the selection", () => {
    expect(resolveShipmentHub({ ...makurdi, hubBranchId: 123 }, undefined, [])).toBe(123);
    expect(resolveShipmentHub({name:"Uyo",hubBranchId:44}, undefined, [])).toBe(44);
  });
  it("does not allow overriding another destination's route", () => {
    expect(()=>resolveShipmentHub({name:"Uyo",hubBranchId:44}, "direct", [])).toThrow(/only available/);
  });
  it.each([
    [], [{...abuja,status:"inactive"}], [{...abuja,hubBranchId:4}],
    [abuja,{...abuja,id:124}], [{...abuja,name:"Abuja Annex"}],
  ])("rejects unavailable, nested or ambiguous Abuja hubs (%j)", (...args) => {
    // Each table row is one list of directory entries.
    expect(()=>resolveShipmentHub(makurdi,"hub",args as typeof abuja[])).toThrow(/unavailable/);
  });
});
