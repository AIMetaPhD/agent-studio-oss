import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDefinition,
  getInterview,
  getSettings,
  insertInterview,
  insertProject,
  listRevisions,
  restoreRevision,
  saveSettings,
  updateDefinitionSpec,
  updateInterview
} from "../server/src/repo";
import { agentSpec } from "./fixtures";

function projectDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-repo-")));
}

describe("definition repository", () => {
  it("keeps one identity across revisions and restores history", () => {
    const project = insertProject(projectDir(), "Repo QA");
    const definition = createDefinition(project.id, agentSpec());
    const updated = updateDefinitionSpec(definition.id, agentSpec({ title: "第二版" }), "修订");
    expect(updated.id).toBe(definition.id);
    expect(updated.revision).toBe(2);
    const revisions = listRevisions(definition.id);
    expect(revisions).toHaveLength(2);
    const restored = restoreRevision(definition.id, 1);
    expect(restored.revision).toBe(3);
    expect(restored.spec.title).toBe("证据审稿人");
  });

  it("persists settings without storing secrets", () => {
    const saved = saveSettings({
      modelBackend: "auto",
      httpBaseUrl: "",
      httpModel: "",
      httpApiKeyEnv: "AGENT_STUDIO_API_KEY",
      designerEffort: "low"
    });
    expect(saved.designerEffort).toBe("low");
    expect(getSettings().designerEffort).toBe("low");
  });

  it("stores interview messages and a draft", () => {
    const project = insertProject(projectDir(), "Interview QA");
    const interview = insertInterview(project.id, "测试采访");
    const updated = updateInterview(interview.id, {
      messages: [{ role: "user", content: "你好", at: new Date().toISOString() }],
      draft: agentSpec(),
      artifactType: "subagent",
      output: {
        reply: "ok",
        artifactType: "subagent",
        rationale: "test",
        questions: [],
        spec: agentSpec(),
        assumptions: [],
        unresolved: []
      },
      backend: "codex"
    });
    expect(updated.messages).toHaveLength(1);
    expect(updated.draft?.name).toBe("evidence-reviewer");
    expect(getInterview(interview.id)?.artifactType).toBe("subagent");
    expect(getInterview(interview.id)?.output?.reply).toBe("ok");
    expect(getInterview(interview.id)?.backend).toBe("codex");
  });
});
