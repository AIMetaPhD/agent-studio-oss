import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
process.env.AGENT_STUDIO_DATA_DIR ??= path.join(root, ".data");
process.env.AGENT_STUDIO_PORT ??= "4317";

await import(pathToFileURL(path.join(root, "server", "dist", "index.js")).href);
