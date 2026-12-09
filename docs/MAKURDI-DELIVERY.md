# Makurdi delivery routes

When creating a shipment to Makurdi, choose **Direct to Makurdi** (the default) or **Via Abuja hub**. The same choice is available on Makurdi's review card during bulk creation.

Direct shipments follow normal destination receipt. Hub shipments go to Abuja first: Abuja's branch manager acknowledges receipt and records onward dispatch; Makurdi then confirms final receipt. Existing hub permissions, tracking and notifications apply to the saved route.

The route is saved on the new shipment. Existing shipments are never changed. Other destinations retain their configured routes, and older clients that omit the choice retain the branch default.

Abuja is resolved from the branch directory by its name (case-insensitive), not a hardcoded database ID. It must be a unique active office without its own upstream hub; otherwise creation via Abuja is rejected. No database migration or production setup script is required. Renaming Makurdi or Abuja requires updating the optional-route policy in `contracts/shipment-route.ts`.
