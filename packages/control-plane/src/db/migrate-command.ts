import { migrate } from "./migrate.js";
import { closePool, MissingAdminUrlError } from "./connection.js";

// The command of `npm run migrate`. The server calls migrate() itself.
migrate()
  .then(closePool)
  .catch((err) => {
    if (err instanceof MissingAdminUrlError) console.error(err.message);
    else console.error("Failed to run migrations:", err);
    process.exit(1);
  });
