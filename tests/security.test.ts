import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server/src/app";

const app = createApp();
let token = "";

beforeAll(async () => {
  const response = await request(app).get("/api/session");
  token = response.body.csrfToken;
});

describe("local API boundary", () => {
  it("serves health and session without a token", async () => {
    const health = await request(app).get("/api/health");
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);
    const session = await request(app).get("/api/session");
    expect(session.status).toBe(200);
    expect(session.body.csrfToken).toHaveLength(48);
  });

  it("rejects a mutation without the local token", async () => {
    const response = await request(app).post("/api/projects").send({ path: os.tmpdir() });
    expect(response.status).toBe(403);
  });

  it("rejects a cross-origin mutation even with a token", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-origin-"));
    const response = await request(app)
      .post("/api/projects")
      .set("origin", "http://evil.example")
      .set("x-agent-studio-token", token)
      .send({ path: dir });
    expect(response.status).toBe(403);
  });

  it("rejects a non-JSON mutation", async () => {
    const response = await request(app)
      .post("/api/projects")
      .set("x-agent-studio-token", token)
      .set("content-type", "text/plain")
      .send("path=x");
    expect(response.status).toBe(415);
  });

  it("accepts an authorized project registration", async () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-project-")));
    const response = await request(app)
      .post("/api/projects")
      .set("x-agent-studio-token", token)
      .send({ path: dir, name: "Security QA" });
    expect(response.status).toBe(201);
    expect(response.body.project.path).toBe(dir);
  });

  it("returns JSON for unknown API routes", async () => {
    const response = await request(app).get("/api/nope");
    expect(response.status).toBe(404);
    expect(response.body.error).toBeTruthy();
  });

  it("does not expose a traversal path through evidence URLs", async () => {
    const response = await request(app).get("/api/evidence/ver_missing/%2e%2e%2fsecret");
    expect([400, 404]).toContain(response.status);
  });
});
