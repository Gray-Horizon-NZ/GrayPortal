// Makes the connection code that lets Vigil read GrayPortal (Vigil source
// protocol v1). Prints the code once and never stores it: paste it into Vigil
// straight away. Making a new code revokes the old one at once, which is also
// how a key is rotated.
//
// Run in Git Bash or Cloud Shell, with the unpooled owner URL in .env.local
// (DATABASE_URL_UNPOOLED) and the encryption key from Secret Manager:
//   VIGIL_SOURCE_ENCRYPTION_KEY='<the secret>' node scripts/vigil-key.mjs
import { Client } from "@neondatabase/serverless";
import { randomBytes, randomUUID } from "node:crypto";
import dotenv from "dotenv";

dotenv.config({ path: ".env.local" });
const url = process.env.DATABASE_URL_UNPOOLED;
const encKey = process.env.VIGIL_SOURCE_ENCRYPTION_KEY;
if (!url) throw new Error("DATABASE_URL_UNPOOLED not set in .env.local");
if (!encKey) throw new Error("Set VIGIL_SOURCE_ENCRYPTION_KEY (the same value as the app's secret)");

const keyId = randomUUID();
const secret = randomBytes(32).toString("base64url");
const client = new Client(url);
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("UPDATE vigil_source_keys SET revoked_at = now() WHERE revoked_at IS NULL");
  await client.query("INSERT INTO vigil_source_keys (key_id, encrypted_secret) VALUES ($1, pgp_sym_encrypt($2, $3))", [keyId, secret, encKey]);
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  throw err;
} finally {
  await client.end();
}
console.log("\nConnection code (shown once, paste it into Vigil now):\n");
console.log(`vigil1.grayportal.${keyId}.${secret}\n`);
