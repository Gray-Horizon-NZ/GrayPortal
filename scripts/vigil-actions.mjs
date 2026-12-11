// The owner's switch: "Let Vigil make changes" (Vigil ADR-0019 point 4, ADR-0031).
// Off by default. While it is off GrayPortal publishes no action to Vigil at all.
//   node scripts/vigil-actions.mjs on     (or: off)
import { Client } from "@neondatabase/serverless";
import dotenv from "dotenv";

dotenv.config({ path: ".env.local" });
const url = process.env.DATABASE_URL_UNPOOLED;
if (!url) throw new Error("DATABASE_URL_UNPOOLED not set in .env.local");
const arg = process.argv[2];
if (arg !== "on" && arg !== "off") throw new Error("Say on or off.");

const client = new Client(url);
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.role', 'admin', true)");
  await client.query("UPDATE vigil_source_settings SET actions_on = $1, changed_at = now() WHERE only_row", [arg === "on"]);
  await client.query(
    "INSERT INTO audit_log (actor_type, entity_type, entity_id, action, field_changes) VALUES ('system', 'vigil_settings', 'actions_on', 'update', $1::jsonb)",
    [JSON.stringify({ actionsOn: { old: null, new: arg === "on" } })],
  );
  await client.query("COMMIT");
  console.log(`Vigil may ${arg === "on" ? "now" : "no longer"} make changes in GrayPortal.`);
} catch (err) {
  await client.query("ROLLBACK");
  throw err;
} finally {
  await client.end();
}
