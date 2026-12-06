import { Add3plCompany } from "@/components/Add3plCompany";
import { useState } from "react";
import { useParams, useNavigate } from "react-router";
import { trpc } from "@/providers/trpc";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ArrowLeft, Truck, AlertCircle } from "lucide-react";
import { Input } from "@/components/ui/input";

export default function Assign3pl() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [external, setExternal] = useState(false);
  const [contactName, setContactName] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [waybill, setWaybill] = useState("");
  const [tplId, setTplId] = useState("");
  const [pickupType, setPickupType] = useState("");
  const [driverId, setDriverId] = useState("");
  const [deliveryDate, setDeliveryDate] = useState("");
  const [instructions, setInstructions] = useState("");
  const [error, setError] = useState("");

  const utils = trpc.useUtils();
  const { data: shipment } = trpc.shipment.getById.useQuery({ id: Number(id) });
  const { data: tpls } = trpc.tpl.list.useQuery();
  const { data: drivers } = trpc.user.list.useQuery({ role: "driver", status: "active" });
  const driverList = drivers?.users?.filter(u => u.role === "driver" && u.status === "active") ?? [];

  const assignMutation = trpc.shipment.assign3pl.useMutation({
    onSuccess: () => {
      utils.shipment.list.invalidate();
      utils.shipment.getById.invalidate({ id: Number(id) });
      utils.shipment.recentActivity.invalidate();
      navigate("/shipments");
    },
    onError: (err) => setError(err.message),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!tplId) { setError("Select a 3PL"); return; }
    if (!pickupType) { setError("Select pickup type"); return; }
    if (pickupType === "kedi_driver_drop" && !driverId) { setError("Select a driver for drop-off"); return; }
    assignMutation.mutate({
      shipmentId: Number(id),
      tplId: Number(tplId),
      tplPickupType: pickupType as "kedi_driver_drop" | "tpl_pickup_direct",
      assignedDriverId: pickupType === "kedi_driver_drop" ? Number(driverId) : undefined,
      estimatedDeliveryDate: deliveryDate || undefined,
      specialInstructions: instructions || undefined,
      externalTransport: external ? { contactName, contactPhone, waybill } : undefined,
    });
  };

  if (!shipment) return <div className="p-4 text-center">Loading...</div>;

  return (
    <div className="workflow-page">
      <div className="workflow-header">
        <button onClick={() => navigate(-1)} className="workflow-back" aria-label="Go back"><ArrowLeft size={20} /></button>
        <h1 className="workflow-title">Assign to 3PL</h1>
      </div>
      <div className="p-4">
        <Card className="border-0 shadow-sm mb-4 bg-indigo-50">
          <CardContent className="p-3 text-xs text-indigo-800">
            <strong>{shipment.trackingId}</strong> - {shipment.actualItemCount} items to {shipment.destinationBranch}
          </CardContent>
        </Card>
        <form onSubmit={handleSubmit} className="workflow-form space-y-5">
          <label className="flex items-start gap-3 rounded-xl border p-4"><input type="checkbox" checked={external} onChange={e => setExternal(e.target.checked)} className="mt-1" /><span><strong>3PL does not use the app</strong><span className="block text-sm text-ink-soft">Logistics records updates received by phone, WhatsApp or waybill. The receiving branch confirms delivery.</span></span></label>
          <div>
            <Label htmlFor="tpl">Select 3PL *</Label>
            <Select value={tplId} onValueChange={value => { if (!value) return; setTplId(value); const partner = tpls?.find(t => t.id === Number(value)); setContactName(partner?.contactPerson || ""); setContactPhone(partner?.phone || ""); }}>
              <SelectTrigger id="tpl"><SelectValue placeholder="Choose 3PL partner" /></SelectTrigger>
              <SelectContent>
                {tpls?.map(t => (
                  <SelectItem key={t.id} value={String(t.id)}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Add3plCompany onCreated={company => { setTplId(String(company.id)); setContactName(company.contactPerson); setContactPhone(company.phone); }} />
          {external && <div className="space-y-3"><div><Label htmlFor="external-contact-name">Transport contact person *</Label><Input id="external-contact-name" value={contactName} onChange={e => setContactName(e.target.value)} required minLength={2} maxLength={100} /></div><div><Label htmlFor="external-contact-phone">Transport contact phone *</Label><Input id="external-contact-phone" value={contactPhone} onChange={e => setContactPhone(e.target.value)} required minLength={7} maxLength={30} /></div><div><Label htmlFor="external-waybill">Waybill / reference (if already issued)</Label><Input id="external-waybill" value={waybill} onChange={e => setWaybill(e.target.value)} maxLength={100} /></div><p className="text-sm text-ink-soft">Select the company from the directory. No company account or login is needed. You can add the waybill after handover.</p></div>}
          <div>
            <Label htmlFor="pickup">Pickup Type *</Label>
            <Select value={pickupType} onValueChange={setPickupType}>
              <SelectTrigger id="pickup"><SelectValue placeholder="How will 3PL receive the shipment?" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="kedi_driver_drop">KEDI Driver will drop at 3PL office</SelectItem>
                <SelectItem value="tpl_pickup_direct">3PL will pick up directly from warehouse</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {pickupType === "kedi_driver_drop" && (
            <div>
              <Label htmlFor="driver">Select KEDI Driver *</Label>
              <Select value={driverId} onValueChange={setDriverId}>
                <SelectTrigger id="driver"><SelectValue placeholder="Choose driver" /></SelectTrigger>
                <SelectContent>
                  {driverList.map(d => <SelectItem key={d.id} value={String(d.id)}>{d.name} - {d.phone}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          {pickupType === "tpl_pickup_direct" && (
            <Card className="border-0 shadow-sm bg-blue-50">
              <CardContent className="p-3 flex items-start gap-2 text-xs text-blue-700">
                <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
                <p>{external ? "Arrange pickup directly with the transport company. Record acceptance after the items have physically been collected. No app notification is sent to the company." : "The 3PL will be notified to come pick up directly from the warehouse. No KEDI driver needed."}</p>
              </CardContent>
            </Card>
          )}
          <div><Label htmlFor="eta">Estimated Delivery Date</Label><Input id="eta" type="date" required={external} value={deliveryDate} onChange={e => setDeliveryDate(e.target.value)} /></div>
          <div><Label htmlFor="instructions">Special Instructions</Label><Textarea id="instructions" value={instructions} onChange={e => setInstructions(e.target.value)} placeholder="Any special handling notes..." /></div>
          {error && <p className="text-sm text-red-600 bg-red-50 p-2 rounded">{error}</p>}
          <Button type="submit" className="w-full bg-indigo-600 hover:bg-indigo-700 h-12" disabled={assignMutation.isPending}>
            <Truck size={16} className="mr-2" /> {assignMutation.isPending ? "Assigning..." : "Assign to 3PL"}
          </Button>
        </form>
      </div>
    </div>
  );
}
