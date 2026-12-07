import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-test-"));
process.env.AGENT_STUDIO_DATA_DIR = dir;
process.env.AGENT_STUDIO_PORT = "4399";
