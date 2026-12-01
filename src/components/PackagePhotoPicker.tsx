import { useId, useState } from "react";
import { Camera, X } from "lucide-react";
import { resizeImage } from "@/lib/resizeImage";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
export function PackagePhotoPicker({
  value,
  onChange,
  onBusyChange,
  purpose = "package",
}: {
  purpose?: "package" | "damage";
  value: string[];
  onChange: (photos: string[]) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-3">
      <label
        htmlFor={id}
        className="inline-flex items-center gap-2 rounded-lg border p-3"
      >
        <Camera size={20} aria-hidden="true" />
        {busy
          ? "Preparing photos…"
          : purpose === "damage"
            ? "Add damage photos"
            : "Add package photos"}
      </label>
      <input
        id={id}
        className="sr-only"
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        disabled={busy || value.length >= 5}
        onChange={async e => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (!files.length) return;
          if (files.length + value.length > 5) {
            toast.error("Add up to 5 photos.");
            return;
          }
          setBusy(true);
          onBusyChange(true);
          try {
            const next = await Promise.all(
              files.map(async f => {
                if (!["image/jpeg", "image/png", "image/webp"].includes(f.type))
                  throw Error("Choose JPG, PNG or WEBP photos.");
                const image = await resizeImage(f, 1000, 1000);
                if (image.length > 2 * 1024 * 1024)
                  throw Error("Choose a smaller photo.");
                return image;
              })
            );
            onChange([...value, ...next]);
          } catch (error) {
            toast.error((error as Error).message);
          } finally {
            setBusy(false);
            onBusyChange(false);
          }
        }}
      />
      <p className="text-sm text-ink-soft">
        {purpose === "damage"
          ? "Optional · up to 5 photos. Show any damaged items, bags or cartons."
          : "Optional · up to 5 photos. Photograph the sealed package, not confidential contents."}
      </p>
      <div className="flex flex-wrap gap-3">
        {value.map((photo, i) => (
          <div key={i} className="relative">
            <img
              className="h-24 w-24 rounded-lg object-cover"
              src={photo}
              alt={`Package photo ${i + 1}`}
            />
            <button
              type="button"
              className="absolute right-0 top-0 rounded-full bg-white p-1"
              aria-label={`Remove package photo ${i + 1}`}
              disabled={busy}
              onClick={() => onChange(value.filter((_, index) => index !== i))}
            >
              <X size={18} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
export function PackagePhotoGallery({ photos }: { photos: string[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  if (!photos.length) return null;
  return (
    <section className="ops-panel p-5 space-y-3">
      <h2 className="text-lg font-semibold">
        Package photos from the department
      </h2>
      <div className="flex flex-wrap gap-3">
        {photos.map((photo, i) => (
          <button
            key={i}
            type="button"
            onClick={() => setSelected(photo)}
            aria-label={`View package photo ${i + 1}`}
          >
            <img
              className="h-28 w-28 rounded-lg object-cover"
              src={photo}
              alt={`Department package ${i + 1}`}
            />
          </button>
        ))}
      </div>
      <Dialog open={!!selected} onOpenChange={() => setSelected(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Package photo</DialogTitle>
          </DialogHeader>
          {selected && (
            <img
              className="max-h-[70vh] w-full object-contain"
              src={selected}
              alt="Department package in full"
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
