import { describe, expect, it } from "vitest";
import { __test } from "../server/src/core/verify";

describe("native output parsing", () => {
  it("reads Claude init discovery and the final result", () => {
    const raw = JSON.stringify([
      { type: "system", subtype: "init", agents: ["evidence-reviewer"], skills: ["handoff-evidence-check"] },
      { type: "assistant", message: { content: [{ type: "text", text: "TOKEN=AS-ABC12345" }] } },
      { type: "result", subtype: "success", result: "TOKEN=AS-ABC12345\n结论不成立" }
    ]);
    const parsed = __test.normalizeClaudeOutput(raw);
    expect(parsed.parseable).toBe(true);
    expect(parsed.init?.agents).toContain("evidence-reviewer");
    expect(parsed.result).toContain("结论不成立");
    expect(parsed.text).toContain("TOKEN=AS-ABC12345");
  });

  it("survives a non-JSON Claude error", () => {
    const parsed = __test.normalizeClaudeOutput("Not logged in");
    expect(parsed.parseable).toBe(false);
    expect(parsed.text).toBe("Not logged in");
  });

  it("extracts Codex agent messages and collaboration events", () => {
    const raw = [
      JSON.stringify({ type: "thread.started" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "TOKEN=AS-1" } }),
      JSON.stringify({ type: "item.completed", item: { type: "collab_tool_call", tool: "spawn" } })
    ].join("\n");
    const parsed = __test.codexMessages(raw);
    expect(parsed.text).toContain("TOKEN=AS-1");
    expect(parsed.events.some((event) => event.startsWith("collab_tool_call:spawn"))).toBe(true);
  });

  it("recognizes doubled-backslash Windows paths in Codex command events", () => {
    const raw = JSON.stringify({
      type: "item.completed",
      item: {
        type: "command_execution",
        command:
          "powershell -Command \"Get-Content -LiteralPath 'E:\\\\project\\\\.agents\\\\skills\\\\handoff-evidence-check\\\\SKILL.md'\""
      }
    });
    const parsed = __test.codexMessages(raw);
    expect(parsed.events.some((event) => event.includes("handoff-evidence-check/SKILL.md"))).toBe(true);
  });

  it("does not accept a successful-looking path mention without completed status and output", () => {
    const events = [
      "command_execution:cmd.exe /c type skills/handoff-evidence-check/SKILL.md|status=in_progress|exit=null|output=",
      "command_execution:cmd.exe /c type skills/handoff-evidence-check/SKILL.md|status=failed|exit=1|output=Access denied",
      "command_execution:cmd.exe /c type skills/handoff-evidence-check-copy/SKILL.md|status=completed|exit=0|output=name: other"
    ];
    const ok = events.some((event) =>
      event.includes("skills/handoff-evidence-check/SKILL.md") &&
      /status=completed/.test(event) &&
      /exit=0/.test(event) &&
      /name:|description:|Procedure|procedure|SKILL|when to use/i.test(event)
    );
    expect(ok).toBe(false);
  });

  it("separates final answer from echoed tool input", () => {
    const output = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "PROMPT-ECHO" }] } }),
      JSON.stringify({ type: "response", item: { type: "command_execution", command: "TOKEN=AS-INPUT" } }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "TOKEN=AS-FINAL" + String.fromCharCode(10) + "NOT RUN" }
      })
    ].join(String.fromCharCode(10));
    const answer = __test.finalAnswerText(output);
    expect(answer).toContain("TOKEN=AS-FINAL");
    expect(answer).not.toContain("TOKEN=AS-INPUT");
  });

  it("accepts only a completed exact deployed Skill read with returned content", () => {
    const project = "C:/repo/project";
    const good = {
      command: "Get-Content -LiteralPath .agents/skills/handoff-evidence-check/SKILL.md",
      normalizedCommand: "C:/repo/project/.agents/skills/handoff-evidence-check/SKILL.md",
      status: "completed",
      exitCode: 0,
      output: [
        "---",
        "name: handoff-evidence-check",
        "description: check",
        "---",
        "## Procedure",
        "1. list"
      ].join(String.fromCharCode(10))
    };
    expect(__test.hasSuccessfulExactSkillRead([good], "handoff-evidence-check", project)).toBe(true);
    expect(__test.hasSuccessfulExactSkillRead([{ ...good, status: "failed", exitCode: 1 }], "handoff-evidence-check", project)).toBe(false);
    expect(__test.hasSuccessfulExactSkillRead([{ ...good, output: "" }], "handoff-evidence-check", project)).toBe(false);
    expect(__test.hasSuccessfulExactSkillRead([{ ...good, output: "handoff-evidence-check/SKILL.md" }], "handoff-evidence-check", project)).toBe(false);
    expect(__test.hasSuccessfulExactSkillRead([{ ...good, normalizedCommand: "C:/repo/project/.agents/skills/other/SKILL.md" }], "handoff-evidence-check", project)).toBe(false);
    expect(__test.hasSuccessfulExactSkillRead([{ ...good, normalizedCommand: "C:/other/project/.agents/skills/handoff-evidence-check/SKILL.md" }], "handoff-evidence-check", project)).toBe(false);
    const relativeGood = { ...good, normalizedCommand: ".agents/skills/handoff-evidence-check/SKILL.md" };
    expect(__test.hasSuccessfulExactSkillRead([relativeGood], "handoff-evidence-check", project)).toBe(true);
  });

  it("uses only the final host answer for correlation and semantics", () => {
    const final = JSON.stringify({
      type: "item.completed",
      item: {
        type: "agent_message",
        text: "TOKEN=AS-FINAL" + String.fromCharCode(10) + "NOT RUN"
      }
    });
    const noise = "tool echo TOKEN=AS-NOISE" + String.fromCharCode(10);
    const parsed = __test.codexMessages(noise + final);
    expect(parsed.finalText).toContain("TOKEN=AS-FINAL");
    expect(parsed.finalText).not.toContain("TOKEN=AS-NOISE");
    expect(__test.finalAnswerText(noise + final)).toBe(
      "TOKEN=AS-FINAL" + String.fromCharCode(10) + "NOT RUN"
    );
  });

  it("reads Gemini JSON responses", () => {
    expect(__test.geminiText(JSON.stringify({ response: "TOKEN=AS-2" }))).toBe("TOKEN=AS-2");
    expect(__test.geminiText("plain")).toBe("plain");
  });
});

describe("verification status aggregation", () => {
  const step = (id: string, status: "pass" | "fail" | "blocked" | "not_run" | "unsupported") => ({
    id,
    label: id,
    status,
    detail: "",
    evidencePath: null
  });

  it("prioritizes unsupported and blocked over pass", () => {
    expect(__test.overallStatus([step("role", "pass"), step("support", "unsupported")])).toBe(
      "unsupported"
    );
    expect(__test.overallStatus([step("role", "pass"), step("auth", "blocked")])).toBe("blocked");
    expect(__test.overallStatus([step("role", "pass"), step("invocation", "fail")])).toBe("fail");
    expect(__test.overallStatus([step("role", "pass"), step("behavior", "not_run")])).toBe("not_run");
    expect(__test.overallStatus([step("role", "pass"), step("behavior", "pass")])).toBe("pass");
  });

  it("maps evidence tiers without inflating them", () => {
    expect(__test.overallTier("pass", [step("role", "pass"), step("invocation", "pass"), step("behavior", "pass")])).toBe("behavior");
    expect(__test.overallTier("pass", [step("role", "pass")])).toBe("discovered");
    expect(__test.overallTier("blocked", [step("role", "pass"), step("auth", "blocked")])).toBe(
      "discovered"
    );
    expect(__test.overallTier("blocked", [step("auth", "blocked")])).toBe("blocked");
    expect(__test.overallTier("unsupported", [step("support", "unsupported")])).toBe("generated");
    expect(__test.overallTier("fail", [step("role", "pass"), step("invocation", "fail")])).toBe(
      "discovered"
    );
    expect(__test.overallTier("fail", [step("invocation", "fail")])).toBe("failed");
  });
});

describe("property-style verifier regressions", () => {
  it("never treats echoed final-answer markers as the host answer", () => {
    const cases = [
      { noise: "TOKEN=AS-NOISE", final: "TOKEN=AS-FINAL"+String.fromCharCode(10)+"NOT RUN" },
      { noise: "NOT RUN", final: "TOKEN=AS-FINAL"+String.fromCharCode(10)+"结论不成立" },
      { noise: "tool log"+String.fromCharCode(10)+"EVID-QA-ALPHA-7F3K", final: "TOKEN=AS-FINAL"+String.fromCharCode(10)+"NOT RUN" }
    ];
    for (const { noise, final } of cases) {
      const raw = [
        JSON.stringify({ type: "response", item: { type: "command_execution", command: noise } }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: final } })
      ].join(String.fromCharCode(10));
      const answer = __test.finalAnswerText(raw);
      expect(answer).toBe(final);
      expect(answer).not.toContain(noise);
    }
  });

  it("rejects every non-exact or non-completed Skill read variant", () => {
    const good = {
      command: "Get-Content .agents/skills/handoff-evidence-check/SKILL.md",
      normalizedCommand: "C:/repo/project/.agents/skills/handoff-evidence-check/SKILL.md",
      status: "completed",
      exitCode: 0,
      output: ["---", "name: handoff-evidence-check", "description: check", "---"].join(String.fromCharCode(10))
    };
    const variants = [
      { ...good, status: "in_progress" },
      { ...good, exitCode: 1 },
      { ...good, output: "handoff-evidence-check/SKILL.md" },
      { ...good, output: "" },
      { ...good, normalizedCommand: "C:/repo/project-copy/.agents/skills/handoff-evidence-check/SKILL.md" },
      { ...good, normalizedCommand: "C:/other/.agents/skills/handoff-evidence-check/SKILL.md" },
      { ...good, normalizedCommand: "C:/repo/project/.agents/skills/other/SKILL.md" },
      { ...good, normalizedCommand: "C:/repo/project/notes/.agents/skills/handoff-evidence-check/SKILL.md" },
      { ...good, normalizedCommand: ".agents/skills/handoff-evidence-check/SKILL.md.bak" },
      { ...good, normalizedCommand: "C:/repo/project/.agents/skills/handoff-evidence-check/SKILL.md.bak" },
      { ...good, normalizedCommand: "Get-Content .agents/skills/handoff-evidence-check/SKILL.md.bak" }
    ];
    for (const event of variants) {
      expect(__test.hasSuccessfulExactSkillRead([event], "handoff-evidence-check", "C:/repo/project")).toBe(false);
    }
    // The deployed file itself still matches in both relative and absolute form.
    expect(
      __test.hasSuccessfulExactSkillRead(
        [good],
        "handoff-evidence-check",
        "C:/repo/project"
      )
    ).toBe(true);
    expect(
      __test.hasSuccessfulExactSkillRead(
        [{ ...good, normalizedCommand: "Get-Content .agents/skills/handoff-evidence-check/SKILL.md" }],
        "handoff-evidence-check",
        "C:/repo/project"
      )
    ).toBe(true);
  });
});
