import { createApp } from "./app.js";
import { DATA_DIR, HOST, PORT, ensureDirs } from "./config.js";
import { db } from "./db.js";
import { cleanStaleBackups, recoverJournals } from "./core/deploy.js";

ensureDirs();
db();

const recovered = await recoverJournals();
if (recovered.length) {
  console.log(`[agent-studio] recovered ${recovered.length} interrupted deployment journal(s)`);
}
await cleanStaleBackups();

const app = createApp();
const server = app.listen(PORT, HOST, () => {
  console.log(`[agent-studio] listening on http://${HOST}:${PORT}`);
  console.log(`[agent-studio] data directory: ${DATA_DIR}`);
});

function shutdown(signal: string): void {
  console.log(`[agent-studio] ${signal} received, closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
