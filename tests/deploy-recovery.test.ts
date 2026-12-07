import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyDeploymentPlan,
  buildDeploymentPlan,
  detectExternalChanges,
  recoverJournals,
  undoDeployment
} from "../server/src/core/deploy";
import { DATA_DIR } from "../server/src/config";
import { createDefinition, insertProject, listDeployments } from "../server/src/repo";
import { agentSpec } from "./fixtures";

function projectDir(): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-recovery-")));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("multi-platform deployment recovery", () => {
  it("rolls back files and marks partial records when the second platform insert fails", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Recovery QA");
    const definition = createDefinition(project.id, agentSpec({ name: "recovery-agent" }));
    const plan = await buildDeploymentPlan(project, definition, ["claude", "codex"], []);
    expect(plan.platforms.map((item) => item.files[0]!.action)).toEqual(["create", "create"]);

    const repo = await import("../server/src/repo");
    const original = repo.insertDeployment;
    vi.spyOn(repo, "insertDeployment").mockImplementation((input) => {
      if (input.platform === "codex") throw new Error("simulated database failure");
      return original(input);
    });

    await expect(applyDeploymentPlan(project, definition, plan, ["claude", "codex"], [])).rejects.toThrow(
      /simulated database failure/
    );
    vi.restoreAllMocks();

    expect(fs.existsSync(path.join(dir, ".claude", "agents", "recovery-agent.md"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".codex", "agents", "recovery-agent.toml"))).toBe(false);
    const records = listDeployments(definition.id);
    expect(records.length).toBe(1);
    expect(records[0]!.status).toBe("partial");
    expect(await detectExternalChanges(definition, project)).toEqual([]);
    expect(fs.readdirSync(path.join(DATA_DIR, "work")).some((name) => name.endsWith(".journal.json"))).toBe(
      false
    );
  });

  it("recovers an interrupted journal and leaves no phantom conflict", async () => {
    const dir = projectDir();
    insertProject(dir, "Recovery Journal QA");
    const relative = ".claude/agents/journal-agent.md";
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "half-written", "utf8");
    const id = `dep_journal_${Date.now()}`;
    fs.mkdirSync(path.join(DATA_DIR, "work"), { recursive: true });
    fs.writeFileSync(
      path.join(DATA_DIR, "work", `${id}.journal.json`),
      JSON.stringify({
        id,
        projectPath: dir,
        definitionId: "def_unused",
        revision: 1,
        entries: [
          {
            platform: "claude",
            relativePath: relative,
            target,
            previousContent: "original content",
            deploymentId: null,
            written: true
          }
        ],
        status: "pending"
      }),
      "utf8"
    );
    expect(await recoverJournals()).toContain(`${id}.journal.json`);
    expect(fs.readFileSync(target, "utf8")).toBe("original content");
    expect(
      fs.readdirSync(path.join(DATA_DIR, "work")).some((name) => name === `${id}.journal.json`)
    ).toBe(false);
  });

  it("retry and undo work after a failed multi-platform write", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Recovery Retry QA");
    const definition = createDefinition(project.id, agentSpec({ name: "retry-agent" }));
    const plan1 = await buildDeploymentPlan(project, definition, ["claude", "codex"], []);
    const repo = await import("../server/src/repo");
    const original = repo.insertDeployment;
    vi.spyOn(repo, "insertDeployment").mockImplementation((input) => {
      if (input.platform === "codex") throw new Error("simulated database failure");
      return original(input);
    });
    await expect(applyDeploymentPlan(project, definition, plan1, ["claude", "codex"], [])).rejects.toThrow();
    vi.restoreAllMocks();

    const plan2 = await buildDeploymentPlan(project, definition, ["claude", "codex"], []);
    expect(plan2.platforms.map((item) => item.files[0]!.action)).toEqual(["create", "create"]);
    const result = await applyDeploymentPlan(project, definition, plan2, ["claude", "codex"], []);
    expect(result.deployments).toHaveLength(2);
    expect(listDeployments(definition.id).filter((item) => item.status === "deployed")).toHaveLength(2);

    for (const deployment of result.deployments) {
      const undone = await undoDeployment(deployment.id);
      expect(undone.status).toBe("undone");
    }
    expect(fs.existsSync(path.join(dir, ".claude", "agents", "retry-agent.md"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".codex", "agents", "retry-agent.toml"))).toBe(false);
  });
});
