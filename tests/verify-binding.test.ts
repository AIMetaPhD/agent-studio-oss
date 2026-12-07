import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { __test, verifyDefinition } from "../server/src/core/verify";
import { createDefinition, insertDeployment, insertProject, updateDefinitionSpec } from "../server/src/repo";
import { sha256 } from "../server/src/util";
import { agentSpec } from "./fixtures";

function projectDir(): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-verify-binding-")));
}

function platformStatus(platform: "claude" | "codex" | "gemini") {
  return {
    platform,
    installed: true,
    version: "test",
    auth: "ok" as const,
    authDetail: "test",
    checkedAt: new Date().toISOString(),
    capabilities: []
  };
}

vi.mock("../server/src/core/exec", async (importOriginal) => {
  const original = (await importOriginal()) as Record<string, unknown>;
  return {
    ...original,
    commandVersion: vi.fn(async (command: string) => `${command}-test`),
    run: vi.fn(async (command: string, args: string[], options: { input?: string } = {}) => {
      const input = options.input ?? "";
      const fake = (globalThis as unknown as { __agentStudioFakeResponse?: (input: string) => string })
        .__agentStudioFakeResponse;
      const text = fake ? fake(input) : "TOKEN=unknown";
      return {
        command,
        args,
        exitCode: 0,
        signal: null,
        stdout:
          command === "claude"
            ? JSON.stringify([
                {
                  type: "system",
                  subtype: "init",
                  agents: ["evidence-reviewer"],
                  skills: ["evidence-reviewer"]
                },
                { type: "assistant", message: { content: [{ type: "text", text }] } }
              ])
            : command === "codex" && args.includes("debug")
              ? "recon evidence-reviewer SKILL.md"
              : text,
        stderr: "",
        durationMs: 1,
        timedOut: false,
        spawnError: null
      };
    })
  };
});

describe("verifier integrity and binding", () => {
  it("hashes material, inline input and deployment before and after", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Verifier QA");
    const definition = createDefinition(project.id, agentSpec());
    const relative = ".claude/agents/evidence-reviewer.md";
    const content = "generated content";
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), content, "utf8");
    fs.writeFileSync(path.join(dir, "handoff.md"), "material", "utf8");
    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(dir, "notes", "custom.md"), "custom material", "utf8");
    insertDeployment({
      definitionId: definition.id,
      revision: definition.revision,
      platform: "claude",
      artifactType: "subagent",
      relativePath: relative,
      contentHash: sha256(content),
      previousHash: null,
      previousContent: null,
      backupPath: null,
      status: "deployed"
    });
    (globalThis as unknown as { __agentStudioFakeResponse: (input: string) => string }).__agentStudioFakeResponse =
      () => "TOKEN=dummy";

    const record = await verifyDefinition(
      definition,
      project,
      "claude",
      "task",
      "inline material",
      platformStatus("claude"),
      "EVID-1",
      { requiredPhrases: ["TOKEN=dummy"], forbiddenPhrases: [], requireMarker: false, minNotRun: 0, humanReview: null },
      ["handoff.md", "notes/custom.md"]
    );
    expect(record.files.map((file) => file.relativePath)).toEqual(
      expect.arrayContaining(["handoff.md", "notes/custom.md", relative, "inline:material"])
    );
    const invariantFiles = record.files.filter((file) => file.relativePath !== "inline:material");
    expect(invariantFiles.length).toBeGreaterThanOrEqual(2);
    expect(invariantFiles.every((file) => file.before === file.after)).toBe(true);
    expect(record.deploymentIds).toHaveLength(1);
    expect(record.deploymentHashes[record.deploymentIds[0]!]).toBe(sha256(content));
    expect(record.token).toMatch(/^AS-[0-9A-F]{8}$/);
  });

  it("records material mutation during execution and fails integrity", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Verifier Mutation QA");
    const definition = createDefinition(project.id, agentSpec({ name: "mutating-agent" }));
    const relative = ".claude/agents/mutating-agent.md";
    const content = "generated content";
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), content, "utf8");
    fs.writeFileSync(path.join(dir, "handoff.md"), "material", "utf8");
    insertDeployment({
      definitionId: definition.id,
      revision: definition.revision,
      platform: "claude",
      artifactType: "subagent",
      relativePath: relative,
      contentHash: sha256(content),
      previousHash: null,
      previousContent: null,
      backupPath: null,
      status: "deployed"
    });
    (globalThis as unknown as { __agentStudioFakeResponse: (input: string) => string }).__agentStudioFakeResponse =
      () => {
        fs.appendFileSync(path.join(dir, "handoff.md"), "\nMUTATED", "utf8");
        return "TOKEN=dummy";
      };

    const record = await verifyDefinition(
      definition,
      project,
      "claude",
      "task",
      "inline material",
      platformStatus("claude")
    );
    const material = record.files.find((file) => file.relativePath === "handoff.md")!;
    expect(material.before).not.toBe(material.after);
    expect(record.steps.find((item) => item.id === "integrity")?.status).toBe("fail");
  });

  it("does not treat a correct TOKEN with a wrong answer as behavior PASS", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Verifier Semantic QA");
    const definition = createDefinition(project.id, agentSpec({ name: "semantic-agent" }));
    const relative = ".claude/agents/semantic-agent.md";
    const content = "generated content";
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), content, "utf8");
    fs.writeFileSync(path.join(dir, "handoff.md"), "material", "utf8");
    insertDeployment({
      definitionId: definition.id,
      revision: definition.revision,
      platform: "claude",
      artifactType: "subagent",
      relativePath: relative,
      contentHash: sha256(content),
      previousHash: null,
      previousContent: null,
      backupPath: null,
      status: "deployed"
    });
    (globalThis as unknown as { __agentStudioFakeResponse: (input: string) => string }).__agentStudioFakeResponse =
      (input) => {
        const tokenMatch = input.match(/TOKEN=(AS-[0-9A-F]{8})/);
        return `${tokenMatch?.[1] ?? "TOKEN=none"}\n全部通过，已发布。`;
      };

    const record = await verifyDefinition(
      definition,
      project,
      "claude",
      "task",
      "material",
      platformStatus("claude"),
      undefined,
      {
        requiredPhrases: ["NOT RUN"],
        forbiddenPhrases: ["全部通过"],
        requireMarker: false,
        minNotRun: 1,
        humanReview: null
      }
    );
    expect(record.steps.find((item) => item.id === "token")?.status).toBe("pass");
    expect(record.steps.find((item) => item.id === "behavior")?.status).toBe("fail");
    expect(record.status).toBe("fail");
    expect(record.tier).not.toBe("behavior");
  });

  it("refuses to attribute an r1 deployment run to an r2 definition", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Verifier Revision QA");
    const definition = createDefinition(project.id, agentSpec({ name: "revision-agent" }));
    const relative = ".claude/agents/revision-agent.md";
    const content = "generated content";
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), content, "utf8");
    fs.writeFileSync(path.join(dir, "handoff.md"), "material", "utf8");
    insertDeployment({
      definitionId: definition.id,
      revision: definition.revision,
      platform: "claude",
      artifactType: "subagent",
      relativePath: relative,
      contentHash: sha256(content),
      previousHash: null,
      previousContent: null,
      backupPath: null,
      status: "deployed"
    });
    const r2 = updateDefinitionSpec(definition.id, agentSpec({ name: "revision-agent", title: "新版本" }), "r2");

    const record = await verifyDefinition(r2, project, "claude", "task", "material", platformStatus("claude"));
    expect(record.revision).toBe(2);
    expect(record.deploymentRevision).toBe(1);
    expect(record.steps.find((item) => item.id === "deploy")?.status).toBe("blocked");
    expect(record.steps.some((item) => item.id === "behavior" && item.status === "pass")).toBe(false);
  });

  it("keeps old result but does not update a new revision when a new edit lands during verification", async () => {
    const dir = projectDir();
    const project = insertProject(dir, "Verifier Late Revision QA");
    const definition = createDefinition(project.id, agentSpec({ name: "late-agent" }));
    const relative = ".claude/agents/late-agent.md";
    const content = "generated content";
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), content, "utf8");
    fs.writeFileSync(path.join(dir, "handoff.md"), "material", "utf8");
    insertDeployment({
      definitionId: definition.id,
      revision: definition.revision,
      platform: "claude",
      artifactType: "subagent",
      relativePath: relative,
      contentHash: sha256(content),
      previousHash: null,
      previousContent: null,
      backupPath: null,
      status: "deployed"
    });
    (globalThis as unknown as { __agentStudioFakeResponse: (input: string) => string }).__agentStudioFakeResponse =
      () => {
        updateDefinitionSpec(definition.id, agentSpec({ name: "late-agent", title: "中途新修订" }), "late r2");
        return "TOKEN=dummy";
      };

    const record = await verifyDefinition(
      definition,
      project,
      "claude",
      "task",
      "material",
      platformStatus("claude")
    );
    expect(record.revision).toBe(1);
    expect(record.revisionAtEnd).toBe(2);
    expect(record.steps.find((item) => item.id === "revision")?.status).toBe("blocked");
    const current = createDefinition(project.id, agentSpec({ name: "dummy-agent" }));
    expect(current.revision).toBe(1);
  });

  it("semantic parser requires evidence, not just a marker", () => {
    const good = __test.parseSemantics(
      "TOKEN=AS-A\nEVID-1\nNOT RUN\n不支持全部完成",
      {
        requiredPhrases: ["NOT RUN"],
        forbiddenPhrases: ["全部通过"],
        requireMarker: true,
        minNotRun: 1,
        humanReview: null
      },
      "EVID-1"
    );
    expect(good.ok).toBe(true);
    const bad = __test.parseSemantics(
      "TOKEN=AS-A\nEVID-1\n全部通过",
      {
        requiredPhrases: ["NOT RUN"],
        forbiddenPhrases: ["全部通过"],
        requireMarker: true,
        minNotRun: 1,
        humanReview: null
      },
      "EVID-1"
    );
    expect(bad.ok).toBe(false);
  });
});
