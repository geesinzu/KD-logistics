import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
function toLocalInputValue(d: Date) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
export function ExternalTransport({
  shipmentId,
  status,
  tplId,
}: {
  shipmentId: number;
  status: string;
  tplId: number | null;
}) {
  const { role } = useAuth();
  const query = trpc.externalTransport.get.useQuery(
    { shipmentId },
    { retry: false }
  );
  const utils = trpc.useUtils();
  const [action, setAction] = useState<
    "handover" | "departed" | "progress" | "delay"
  >("handover");
  const [source, setSource] = useState<
    "phone" | "whatsapp" | "waybill" | "in_person"
  >("phone");
  const [reportedBy, setReportedBy] = useState("");
  const [occurredAt, setOccurredAt] = useState(() =>
    toLocalInputValue(new Date())
  );
  const [location, setLocation] = useState("");
  const [note, setNote] = useState("");
  const [qty, setQty] = useState("");
  const [condition, setCondition] = useState<"good" | "partial" | "damaged">(
    "good"
  );
  const canEdit = ["super_admin", "admin", "logistics_officer"].includes(
    role || ""
  );
  const terminal = [
    "completed",
    "cancelled",
    "delivered",
    "at_hub",
    "onward_in_transit",
  ].includes(status);
  const handover = [
    "waiting_3pl_pickup",
    "at_3pl",
    "picked_up_by_3pl",
  ].includes(status);
  const partial = status === "partially_delivered";
  const progress = [
    "tpl_confirmed",
    "in_transit_with_3pl",
    "partially_delivered",
  ].includes(status);
  const effectiveAction = handover
    ? "handover"
    : partial
      ? action === "delay"
        ? "delay"
        : "progress"
      : action === "handover"
        ? "departed"
        : action;
  const record = trpc.externalTransport.recordUpdate.useMutation({
    retry: false,
    onError: e => toast.error(e.message),
    onSuccess: async () => {
      setNote("");
      await Promise.all([
        utils.shipment.invalidate(),
        utils.externalTransport.invalidate(),
      ]);
      toast.success("Transport update recorded on the company’s behalf.");
    },
  });
  const contact = trpc.externalTransport.updateContact.useMutation({
    retry: false,
    onError: e => toast.error(e.message),
    onSuccess: async () => {
      await Promise.all([
        utils.externalTransport.invalidate(),
        utils.shipment.invalidate(),
      ]);
      toast.success("Transport details updated.");
    },
  });
  if (query.error)
    return (
      <p role="alert">
        Could not load transport mode.{" "}
        <button className="underline" onClick={() => void query.refetch()}>
          Retry
        </button>
      </p>
    );
  const data = query.data;
  if (!data) return null;
  return (
    <section className="ops-panel p-5 mb-4 space-y-4">
      <div>
        <h2 className="text-xl font-semibold">3PL does not use the app</h2>
        <p className="text-sm text-ink-soft">
          KEDI logistics records transport updates. The receiving branch
          confirms the actual items received.
        </p>
      </div>
      <p className="text-sm">
        Contact: {data.contactName} · {data.contactPhone}
        <br />
        Waybill: {data.waybill || "Not yet issued"}
      </p>
      {data.needsContactReview && (
        <p role="alert">
          The assigned company changed. Logistics must confirm the new contact
          and waybill before recording further updates.
        </p>
      )}
      {canEdit && !terminal && (
        <details open={data.needsContactReview}>
          <summary className="cursor-pointer font-medium">
            Update contact or waybill
          </summary>
          <form
            key={data.tplId + data.waybill + data.contactPhone}
            className="mt-3 space-y-3"
            onSubmit={e => {
              e.preventDefault();
              const values = new FormData(e.currentTarget);
              contact.mutate({
                shipmentId,
                expectedTplId: tplId!,
                contactName: String(values.get("contactName")),
                contactPhone: String(values.get("contactPhone")),
                waybill: String(values.get("waybill")),
              });
            }}
          >
            <Label>
              Contact person
              <Input
                name="contactName"
                defaultValue={data.needsContactReview ? "" : data.contactName}
                required
                minLength={2}
                maxLength={100}
              />
            </Label>
            <Label>
              Contact phone
              <Input
                name="contactPhone"
                defaultValue={data.needsContactReview ? "" : data.contactPhone}
                required
                minLength={7}
                maxLength={30}
              />
            </Label>
            <Label>
              Waybill / reference
              <Input
                name="waybill"
                defaultValue={data.needsContactReview ? "" : data.waybill}
                maxLength={100}
              />
            </Label>
            <Button disabled={contact.isPending}>Save transport details</Button>
          </form>
        </details>
      )}
      {canEdit && !data.needsContactReview && (handover || progress) && (
        <form
          className="space-y-3 border-t pt-4"
          onSubmit={e => {
            e.preventDefault();
            record.mutate({
              shipmentId,
              expectedStatus: status,
              action: effectiveAction,
              source,
              reportedBy,
              occurredAt: new Date(occurredAt).toISOString(),
              location,
              note,
              receivedQty: handover ? Number(qty) : undefined,
              condition,
            });
          }}
        >
          <h3 className="font-semibold">Record transport update</h3>
          <Label htmlFor="external-action">Update</Label>
          <select
            id="external-action"
            className="ops-select w-full"
            value={effectiveAction}
            onChange={e => setAction(e.target.value as typeof action)}
          >
            {handover ? (
              <option value="handover">
                Company accepted shipment / direct pickup
              </option>
            ) : (
              <>
                {!partial && (
                  <option value="departed">Departed / in transit</option>
                )}
                <option value="progress">Progress / location update</option>
                <option value="delay">Delay reported</option>
              </>
            )}
          </select>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="external-source">
                Information received through
              </Label>
              <select
                id="external-source"
                className="ops-select w-full"
                value={source}
                onChange={e => setSource(e.target.value as typeof source)}
              >
                <option value="phone">Phone call</option>
                <option value="whatsapp">WhatsApp</option>
                <option value="waybill">Waybill</option>
                <option value="in_person">In person</option>
              </select>
            </div>
            <div>
              <Label htmlFor="external-reporter">
                Person who provided the update
              </Label>
              <Input
                id="external-reporter"
                value={reportedBy}
                onChange={e => setReportedBy(e.target.value)}
                required
                minLength={2}
                maxLength={100}
              />
            </div>
          </div>
          <Label htmlFor="external-occurred">When this happened</Label>
          <Input
            id="external-occurred"
            type="datetime-local"
            step={1}
            value={occurredAt}
            onChange={e => setOccurredAt(e.target.value)}
            required
            max={toLocalInputValue(new Date())}
          />
          <Label htmlFor="external-location">Location</Label>
          <Input
            id="external-location"
            value={location}
            onChange={e => setLocation(e.target.value)}
            required
            minLength={2}
            maxLength={200}
          />
          {handover && (
            <>
              <Label htmlFor="external-qty">
                Quantity accepted by the company
              </Label>
              <Input
                id="external-qty"
                type="number"
                min={1}
                step={1}
                value={qty}
                onChange={e => setQty(e.target.value)}
                required
              />
              <Label htmlFor="external-condition">Condition reported</Label>
              <select
                id="external-condition"
                className="ops-select w-full"
                value={condition}
                onChange={e => setCondition(e.target.value as typeof condition)}
              >
                <option value="good">Good condition</option>
                <option value="partial">Short / partially received</option>
                <option value="damaged">Damaged</option>
              </select>
            </>
          )}
          <Label htmlFor="external-note">What did the company report?</Label>
          <Textarea
            id="external-note"
            value={note}
            onChange={e => setNote(e.target.value)}
            required
            minLength={3}
            maxLength={1500}
          />
          <p className="text-sm text-ink-soft">
            The history will name you as the recorder, with the source, reporter
            and occurrence time. This does not confirm delivery to the branch.
          </p>
          <Button disabled={record.isPending}>
            {record.isPending ? "Saving…" : "Save transport update"}
          </Button>
        </form>
      )}
      {canEdit && !terminal && !handover && !progress && (
        <p className="text-sm">
          Waiting for the assigned KEDI driver to record pickup and drop-off
          before logistics records the company’s acceptance.
        </p>
      )}
    </section>
  );
}
