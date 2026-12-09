# Makurdi delivery routes

When creating a shipment to Makurdi, choose **Direct to Makurdi** (the default) or **Via Abuja hub**. The same choice is available on Makurdi's review card during bulk creation.

Direct shipments follow normal destination receipt. Hub shipments go to Abuja first: Abuja's branch manager acknowledges receipt and records onward dispatch; Makurdi then confirms final receipt. Existing hub permissions, tracking and notifications apply to the saved route.

The route is saved on the new shipment. Existing shipments are never changed. Other destinations retain their configured routes, and older clients that omit the choice retain the branch default.

Abuja is resolved from the branch directory by its branch code `ABJ` (case-insensitive), not a hardcoded database ID. It must be a unique active office without its own upstream hub; otherwise creation via Abuja is rejected. No database migration or production setup script is required. The Abuja office may be named Kedi-Abuja or renamed without changing routing, provided its code remains `ABJ`. Changing Makurdi’s name or Abuja’s code requires updating the optional-route policy in `contracts/shipment-route.ts`.

## Existing shipments 780065 and 780068

A Super Admin can open either shipment and use **Correct route to Abuja hub**, verify the checkbox, then select **Use Abuja hub**. This deliberately applies only to these two requested shipment IDs and verifies the destination is Makurdi.

The server locks the shipment, checks its current stage and the active Abuja office, then saves only the hub ID with an audit record and tracking note. Quantities, tracking ID, company, driver and dates remain unchanged. No push notification is triggered. Repeat submissions do not create duplicate history.

Completed, cancelled, delivered, partially delivered or already routed shipments cannot be rerouted using this tool. Recorded receipt/hub dates, delivered quantities and delivery events also block it, even if the visible status was changed back. Such records require individual review rather than automatically reinterpreting an existing receipt as Abuja receipt.
