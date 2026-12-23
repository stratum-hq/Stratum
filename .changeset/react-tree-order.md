---
"@stratum-hq/react": patch
---

The tenant trees and switchers show siblings in their saved order, and `DraggableTenantTree` with `rootId` moves a top-level tenant to the place where the user dropped it. Before, the saved order was not shown, and with `rootId` every such drag moved the tenant to the first position.
