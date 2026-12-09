import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
export function CorrectMakurdiHub({
  shipmentId,
  status,
}: {
  shipmentId: number;
  status: string;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const utils = trpc.useUtils();
  const mutation = trpc.shipment.correctMakurdiHub.useMutation({
    retry: false,
    onSuccess: async () => {
      await utils.shipment.invalidate();
      toast.success("Route corrected: Abuja hub → Makurdi.");
    },
  });
  return (
    <section className="rounded-xl border bg-white p-4 mb-4 space-y-3">
      <h2 className="font-semibold">Correct route to Abuja hub</h2>
      <p className="text-sm">
        For shipment #{shipmentId}: Abuja receives and confirms this shipment,
        then sends it onward to Makurdi. Pickup history, company, quantities and
        dates are kept. No push notification is sent.
      </p>
      <label className="flex gap-2 text-sm">
        <input
          type="checkbox"
          checked={confirmed}
          disabled={mutation.isPending}
          onChange={e => setConfirmed(e.target.checked)}
        />
        {status === "delivered"
          ? "I verified the 3PL delivered these items to Abuja, not Makurdi, and neither branch has acknowledged receipt. The shipment will become At hub, awaiting Abuja confirmation."
          : "I verified that this shipment should go via Abuja and receipt has not yet been recorded."}
      </label>
      {mutation.error && (
        <p role="alert" className="text-sm text-red-700">
          {mutation.error.message}
        </p>
      )}
      <Button
        disabled={!confirmed || mutation.isPending}
        onClick={() =>
          mutation.mutate({
            shipmentId,
            expectedStatus: status,
            confirmed: true,
            carrierDeliveredToHub: status === "delivered",
          })
        }
      >
        {mutation.isPending ? "Saving…" : "Use Abuja hub"}
      </Button>
    </section>
  );
}
