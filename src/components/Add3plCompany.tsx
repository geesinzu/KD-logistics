import { useState } from "react";
import { Building2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
type Company = {
  id: number;
  name: string;
  contactPerson: string;
  phone: string;
};
export function Add3plCompany({
  onCreated,
}: {
  onCreated?: (company: Company) => void;
}) {
  const { isAdmin } = useAuth();
  const [open, setOpen] = useState(false);
  const utils = trpc.useUtils();
  const create = trpc.tpl.create.useMutation({
    retry: false,
    onSuccess: async company => {
      await utils.tpl.list.invalidate();
      onCreated?.(company);
      setOpen(false);
      toast.success("3PL company added. No staff login was created.");
    },
  });
  if (!isAdmin) return null;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          create.reset();
          setOpen(true);
        }}
      >
        <Building2 size={16} className="mr-2" />
        Add 3PL Company
      </Button>
      <Dialog
        open={open}
        onOpenChange={value => {
          if (!create.isPending) setOpen(value);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add 3PL Company</DialogTitle>
            <DialogDescription>
              Register a transport company for shipment assignment. This does
              not create an app login.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={e => {
              e.preventDefault();
              e.stopPropagation();
              if (create.isPending) return;
              const data = new FormData(e.currentTarget);
              const text = (key: string) => String(data.get(key) ?? "").trim();
              create.mutate({
                name: text("name"),
                code: text("code"),
                contactPerson: text("contactPerson") || undefined,
                phone: text("phone") || undefined,
                email: text("email") || undefined,
                address: text("address") || undefined,
                pickupOptions: text("pickupOptions") as
                  "both" | "pickup_only" | "dropoff_only",
              });
            }}
          >
            <div>
              <Label htmlFor="company-name">Company name *</Label>
              <Input
                id="company-name"
                name="name"
                minLength={2}
                maxLength={100}
                required
                placeholder="e.g. Makurdi Express Logistics"
              />
            </div>
            <div>
              <Label htmlFor="company-code">Company code *</Label>
              <Input
                id="company-code"
                name="code"
                minLength={2}
                maxLength={10}
                pattern="[A-Za-z0-9_-]+"
                required
                placeholder="e.g. MKEXP"
              />
              <p className="text-xs text-ink-soft mt-1">
                Unique short code, up to 10 letters or numbers. Hyphens and
                underscores are allowed.
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="company-contact">Contact person</Label>
                <Input
                  id="company-contact"
                  name="contactPerson"
                  maxLength={100}
                />
              </div>
              <div>
                <Label htmlFor="company-phone">Contact phone</Label>
                <Input
                  id="company-phone"
                  name="phone"
                  type="tel"
                  minLength={7}
                  maxLength={20}
                />
              </div>
            </div>
            <div>
              <Label htmlFor="company-email">Email</Label>
              <Input
                id="company-email"
                name="email"
                type="email"
                maxLength={100}
              />
            </div>
            <div>
              <Label htmlFor="company-address">Office / drop-off address</Label>
              <Textarea
                id="company-address"
                name="address"
                maxLength={1000}
                rows={2}
              />
            </div>
            <div>
              <Label htmlFor="company-pickup">Pickup arrangements</Label>
              <select
                id="company-pickup"
                className="ops-select w-full"
                name="pickupOptions"
                defaultValue="both"
              >
                <option value="both">Pickup and drop-off</option>
                <option value="pickup_only">
                  Company collects from warehouse
                </option>
                <option value="dropoff_only">
                  KEDI drops at company office
                </option>
              </select>
            </div>
            {create.error && (
              <p role="alert" className="text-sm text-red-700">
                {create.error.message}
              </p>
            )}
            <div className="flex flex-wrap gap-3">
              <Button
                type="button"
                variant="outline"
                disabled={create.isPending}
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
              <Button disabled={create.isPending}>
                {create.isPending ? "Saving…" : "Save company"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
