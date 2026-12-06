# 3PL companies that do not use the app

On **Assign to 3PL**, logistics can select **3PL does not use the app**. Choose an active company from the existing company directory (a company record does not require a portal login), enter its contact person and phone, an expected delivery date, and a waybill if available. The switch applies to that shipment only. Normal app-based assignments are unchanged.

- **KEDI driver drop-off:** the assigned driver follows the existing pickup/drop-off scan flow. Logistics can record company acceptance only after drop-off.
- **Company collects directly:** logistics arranges collection by phone, then records the company’s physical acceptance in the shipment.
- **Updates:** Admin, Super Admin and logistics officers can record company acceptance, departure, progress and delays. Each requires the reporter, information source (phone/WhatsApp/waybill/in person), occurrence time, location and note. Acceptance includes quantity/condition. The history names the KEDI recorder; supplied occurrence time is displayed in WAT separately from the event recording time. Updates never mark branch delivery complete. After partial branch receipt, logistics can still record progress/delay notes without changing the receipt quantities or status.
- **Receipt:** the destination branch (or current hub) uses **Record items received** and enters the cumulative quantity received so far. Short receipt stays open; a later cumulative total closes it. Optional damage photos (up to five) are retained in history. Hub onward handling remains the existing flow. Department packages are still acknowledged separately.
- **Contact/waybill:** logistics can update them on the shipment. If Super Admin corrects the assigned company before transport activity, the contact/waybill must be reviewed for that company before further transport updates.

No app notification or automated app-update reminder is sent to the external company. KEDI operational/branch notifications still follow the existing audience rules. Legacy 3PL mutation endpoints reject external assignments, including for staff, so manual updates cannot bypass the provenance fields.

Configuration snapshots and updates use the existing JSON audit store, committed with the shipment/history transaction. This adds no shipment columns, status values or production schema migration. Completed/cancelled/received records cannot be restarted by posting another transport update. Transport mode is selected at assignment; existing assigned shipments retain their current mode.

Company directory: Admin and Super Admin can use **Users → Add 3PL Company**, or **Add 3PL Company** on the assignment screen. Register the company name and unique short code, with optional contact, phone, email, address and pickup arrangements. Adding a company never creates a portal login. During assignment the new company is selected automatically. Use **Add 3PL Staff** separately only when that company needs app accounts.
