import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyDeploymentPlan,
  buildDeploymentPlan,
  detectExternalChanges,
  recoverJournals,
  undoDeployment
} from "../server/src/core/deploy";
import { DATA_DIR } from "../server/src/config";
import {
  createDefinition,
  getDefinition,
  insertProject,
  updateDefinitionSpec
} from "../server/src/repo";
import { agentSpec, skillSpec } from "./fixtures";

function projectDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-deploy-"));
  return fs.realpathSync.native(dir);
}

describe("deployment lifecycle", () => {
  it("plans, writes, updates, detects external edits, refuses unsafe undo, then undoes", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Deploy QA");
    const definition = createDefinition(project.id, agentSpec());

    const plan = await buildDeploymentPlan(project, definition, ["claude"], []);
    const file = plan.platforms[0]!.files[0]!;
    expect(file.action).toBe("create");
    expect(file.relativePath).toBe(".claude/agents/evidence-reviewer.md");

    const first = await applyDeploymentPlan(project, definition, plan, ["claude"], []);
    expect(first.deployments).toHaveLength(1);
    const target = path.join(dir, file.relativePath);
    expect(fs.readFileSync(target, "utf8")).toContain("证据审稿人");
    expect(getDefinition(definition.id)?.status).toBe("deployed");

    const unchanged = await buildDeploymentPlan(project, definition, ["claude"], []);
    expect(unchanged.platforms[0]!.files[0]!.action).toBe("unchanged");

    const v2 = updateDefinitionSpec(
      definition.id,
      agentSpec({ title: "证据审稿人 v2" }),
      "test update"
    );
    const plan2 = await buildDeploymentPlan(project, v2, ["claude"], []);
    expect(plan2.platforms[0]!.files[0]!.action).toBe("update");
    expect(plan2.planHash).not.toBe(plan.planHash);
    expect(plan2.platforms[0]!.files[0]!.patch).toContain("+You are 证据审稿人 v2");

    const second = await applyDeploymentPlan(project, v2, plan2, ["claude"], []);
    expect(fs.readFileSync(target, "utf8")).toContain("v2");
    // The r1 deployment row is historical; it must not turn the r2 file into a false conflict.
    expect(await detectExternalChanges(v2, project)).toEqual([]);

    fs.appendFileSync(target, "\n<!-- external edit -->\n", "utf8");
    expect(await detectExternalChanges(v2, project)).toContain(file.relativePath);

    const conflicted = await buildDeploymentPlan(project, v2, ["claude"], []);
    expect(conflicted.platforms[0]!.files[0]!.action).toBe("conflict");
    await expect(applyDeploymentPlan(project, v2, conflicted, ["claude"], [])).rejects.toThrow();
    await expect(undoDeployment(second.deployments[0]!.id)).rejects.toThrow(/外部修改|撤销/);

    fs.writeFileSync(target, plan2.platforms[0]!.files[0]!.nextContent, "utf8");
    await undoDeployment(second.deployments[0]!.id);
    const restored = fs.readFileSync(target, "utf8");
    expect(restored).toContain("证据审稿人");
    expect(restored).not.toContain("v2");
  });

  it("refuses to overwrite an existing unmanaged file", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Conflict QA");
    const definition = createDefinition(project.id, agentSpec({ name: "manual-agent" }));
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "agents", "manual-agent.md"), "manual\n", "utf8");

    const plan = await buildDeploymentPlan(project, definition, ["claude"], []);
    expect(plan.platforms[0]!.files[0]!.action).toBe("conflict");
    await expect(applyDeploymentPlan(project, definition, plan, ["claude"], [])).rejects.toThrow(
      /冲突|已存在/
    );
    expect(fs.readFileSync(path.join(dir, ".claude", "agents", "manual-agent.md"), "utf8")).toBe(
      "manual\n"
    );
  });

  it("rejects a stale approval hash", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Stale QA");
    const definition = createDefinition(project.id, agentSpec({ name: "stale-agent" }));
    const plan = await buildDeploymentPlan(project, definition, ["claude"], []);
    const staleTarget = path.join(dir, ".claude", "agents", "stale-agent.md");
    fs.mkdirSync(path.dirname(staleTarget), { recursive: true });
    fs.writeFileSync(staleTarget, "changed after approval\n", "utf8");
    await expect(applyDeploymentPlan(project, definition, plan, ["claude"], [])).rejects.toThrow(
      /变化|重新|非法/
    );
  });

  it("recovers an interrupted write from its journal", async () => {
    const dir = projectDir();
    const target = path.join(dir, ".claude", "agents", "interrupted.md");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "half-written new content", "utf8");
    const id = `dep_journal_${Date.now()}`;
    const work = path.join(DATA_DIR, "work");
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(
      path.join(work, `${id}.journal.json`),
      JSON.stringify({
        id,
        projectPath: dir,
        definitionId: "def_unused",
        revision: 1,
        entries: [
          {
            platform: "claude",
            relativePath: ".claude/agents/interrupted.md",
            target,
            previousContent: "original content",
            written: true
          }
        ],
        status: "pending"
      }),
      "utf8"
    );

    const recovered = await recoverJournals();
    expect(recovered).toContain(`${id}.journal.json`);
    expect(fs.readFileSync(target, "utf8")).toBe("original content");
  });

  it("uses separate shared skill paths for Codex and Gemini", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Skill QA");
    const definition = createDefinition(project.id, skillSpec({ name: "portable-skill" }));
    const plan = await buildDeploymentPlan(project, definition, ["codex", "gemini"], []);
    const paths = plan.platforms.map((item) => item.files[0]!.relativePath);
    expect(paths).toEqual([
      ".agents/skills/portable-skill/SKILL.md",
      ".gemini/skills/portable-skill/SKILL.md"
    ]);
  });
});
