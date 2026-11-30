import { Package } from "lucide-react";
import { PACKAGE_READ_ROLES } from "@contracts/department-packages";
import { useAuth } from "@/hooks/useAuth";
import { trpc } from "@/providers/trpc";

function usePackageAttention() {
  const { user } = useAuth();
  const enabled = PACKAGE_READ_ROLES.some(role => role === user?.role);
  const status = trpc.department.status.useQuery(undefined, {
    enabled,
    staleTime: 60_000,
  });
  return trpc.department.attention.useQuery(undefined, {
    enabled: enabled && status.data?.ready === true,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function PackageAttentionBadge() {
  const { data, error } = usePackageAttention();
  if (error || !data?.total) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-navy px-2 py-0.5 text-xs font-semibold text-white"
      aria-label={`${data.total} department package requests awaiting completion`}
    >
      {data.total > 99 ? "99+" : data.total}
    </span>
  );
}

export function PackageAttentionCallout() {
  const { role } = useAuth();
  const { data, error, refetch } = usePackageAttention();
  if (error)
    return (
      <p role="alert">
        Package notice could not be loaded.{" "}
        <button className="underline" onClick={() => void refetch()}>
          Retry
        </button>
      </p>
    );
  if (!data?.total) return null;
  return (
    <section
      className="ops-panel border-l-4 border-l-navy p-5 space-y-3"
      aria-labelledby="package-attention-title"
    >
      <div className="flex items-center gap-2">
        <Package size={20} aria-hidden="true" />
        <h2 id="package-attention-title" className="text-lg font-semibold">
          {data.total} department package{" "}
          {data.total === 1 ? "request" : "requests"} awaiting completion
        </h2>
      </div>
      <p className="text-sm">
        {data.physicalPackages} physical{" "}
        {data.physicalPackages === 1 ? "package" : "packages"} still awaiting
        receipt across these requests.
      </p>
      <ul className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        {data.awaitingOffice > 0 && (
          <li>
            {data.awaitingOffice}{" "}
            {data.awaitingOffice === 1 ? "package" : "packages"} awaiting
            logistics-office receipt
          </li>
        )}
        {data.awaitingShipment > 0 && (
          <li>
            {data.awaitingShipment}{" "}
            {data.awaitingShipment === 1 ? "package" : "packages"} ready to
            include in a shipment
          </li>
        )}
        {data.awaitingBranch > 0 && (
          <li>
            {data.awaitingBranch}{" "}
            {data.awaitingBranch === 1 ? "package" : "packages"} included in
            shipments · awaiting branch confirmation
          </li>
        )}
      </ul>
      <p className="text-sm text-ink-soft">
        {role === "branch_manager"
          ? "Only packages for your branch are shown. Confirm each package after physically receiving it."
          : role === "department_staff"
            ? "Only your department’s packages are shown. Open a transaction below to follow its progress."
            : "Open a transaction below to view the next step. Packages remain here until the receiving branch confirms receipt."}{" "}
        Viewing a package does not confirm receipt.
      </p>
    </section>
  );
}
