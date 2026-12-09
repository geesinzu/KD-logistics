// Optional routes are a KEDI business policy; office IDs are resolved from the
// branch directory, never assumed from seed/production IDs.
export type DeliveryRoute = "direct" | "hub";
export const hasDeliveryRouteChoice = (name: string) => name.trim().toLowerCase() === "makurdi";
export function resolveShipmentHub(
  destination: { name: string; hubBranchId: number | null },
  route: DeliveryRoute | undefined,
  offices: { id: number; name: string; code: string; status: string; hubBranchId: number | null }[],
): number | null {
  if (!hasDeliveryRouteChoice(destination.name)) {
    if (route !== undefined) throw new Error("Delivery route selection is only available for Makurdi.");
    return destination.hubBranchId;
  }
  // Older clients keep their existing branch default. New forms default direct.
  if (route === undefined) return destination.hubBranchId;
  if (route === "direct") return null;
  const hubs = offices.filter(b => b.code.trim().toUpperCase() === "ABJ" && b.status === "active" && !b.hubBranchId);
  if (hubs.length !== 1) throw new Error("An active Abuja hub is unavailable. Contact an administrator before choosing hub delivery.");
  return hubs[0].id;
}
