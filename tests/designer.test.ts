import { describe, expect, it } from "vitest";
import { __test, runDesigner } from "../server/src/core/designer";
import { DEFAULT_SETTINGS } from "../shared/contracts";

describe("designer output normalization", () => {
  it("maps localized enums, slugs names and clears inherited models", () => {
    const normalized = __test.normalizeDesignerOutput({
      reply: "ok",
      artifactType: "agent",
      rationale: "role",
      questions: [],
      assumptions: [],
      unresolved: [],
      spec: {
        kind: "subagent",
        name: "Experiment Audit",
        title: "实验审计",
        description: "d",
        responsibility: "r",
        inputs: ["i"],
        outputs: ["o"],
        tone: { voice: "v", language: "zh", audience: "me" },
        boundaries: { forbidden: ["x"], escalation: "stop" },
        tools: [{ tool: "Read", access: "只读", reason: "read" }],
        model: "inherit",
        examples: [{ kind: "good", text: "g" }],
        acceptance: ["a"],
        assumptions: [],
        unresolved: []
      }
    }) as Record<string, unknown>;
    expect(normalized.artifactType).toBe("subagent");
    const spec = normalized.spec as Record<string, unknown>;
    expect(spec.name).toBe("experiment-audit");
    expect(spec.model).toBeNull();
    expect((spec.tools as Array<Record<string, unknown>>)[0]!.access).toBe("read");
  });

  it("prefixes Windows device names in slugs", () => {
    const normalized = __test.normalizeDesignerOutput({
      reply: "ok",
      artifactType: "skill",
      rationale: "r",
      questions: [],
      spec: {
        kind: "skill",
        name: "con",
        title: "t",
        description: "d",
        whenToUse: ["u"],
        whenNotToUse: [],
        prerequisites: [],
        steps: [{ title: "s", detail: "detail" }],
        outputs: ["o"],
        failureHandling: ["f"],
        forbidden: ["x"],
        references: [],
        acceptance: ["a"],
        assumptions: [],
        unresolved: []
      }
    }) as Record<string, unknown>;
    expect((normalized.spec as Record<string, unknown>).name).toBe("cap-con");
  });

  it("puts the full design contract and user context in the Codex prompt", () => {
    const prompt = __test.buildCodexPrompt(
      __test.conversationText("demo", [{ role: "user", content: "设计一个只读审稿 Skill", at: new Date().toISOString() }], null)
    );
    for (const phrase of ["单一职责", "统一语气", "不做什么", "最少工具", "对象类型", "设计一个只读审稿 Skill"]) {
      expect(prompt).toContain(phrase);
    }
  });

  it("extracts JSON from a fenced response", () => {
    expect(__test.extractJson('```json\n{"reply":"ok"}\n```')).toEqual({ reply: "ok" });
  });

  it("throws on a non-JSON response", () => {
    expect(() => __test.extractJson("not json")).toThrow();
  });

  it("fails closed when the configured HTTP model is incomplete", async () => {
    await expect(
      runDesigner({
        projectName: "test",
        messages: [{ role: "user", content: "design a skill", at: new Date().toISOString() }],
        currentSpec: null,
        settings: { ...DEFAULT_SETTINGS, modelBackend: "http", httpBaseUrl: "", httpModel: "" }
      })
    ).rejects.toThrow(/没有可用的设计模型/);
  });
});
