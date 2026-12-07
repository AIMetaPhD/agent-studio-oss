import { describe, expect, it } from "vitest";
import { AgentSpecSchema, SpecSchema } from "../shared/contracts";
import { capabilitiesFor, relativePathFor, renderArtifact } from "../server/src/core/platforms";
import { agentSpec, skillSpec } from "./fixtures";

describe("canonical specs", () => {
  it("accepts a complete subagent definition", () => {
    expect(AgentSpecSchema.safeParse(agentSpec()).success).toBe(true);
  });

  it("rejects invalid names, Windows device names and invalid tool access", () => {
    expect(AgentSpecSchema.safeParse(agentSpec({ name: "Bad Name" })).success).toBe(false);
    expect(AgentSpecSchema.safeParse(agentSpec({ name: "con" })).success).toBe(false);
    expect(AgentSpecSchema.safeParse(agentSpec({ name: "LPT1" })).success).toBe(false);
    const bad = agentSpec();
    bad.tools = [{ tool: "Read", access: "只读" as never, reason: "x" }];
    expect(AgentSpecSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a spec whose kind does not match its fields", () => {
    expect(SpecSchema.safeParse({ ...skillSpec(), kind: "subagent" }).success).toBe(false);
  });
});

describe("platform serialization", () => {
  it("writes a Claude subagent with an explicit tool allowlist", () => {
    const rendered = renderArtifact("claude", "subagent", agentSpec());
    expect(rendered.relativePath).toBe(".claude/agents/evidence-reviewer.md");
    expect(rendered.content).toContain('name: "evidence-reviewer"');
    expect(rendered.content).toContain("tools: Read, Grep, Glob");
    expect(rendered.content).toContain("逐条核对声明与证据");
    expect(rendered.warnings).toEqual([]);
  });

  it("writes a Codex subagent as TOML with developer_instructions", () => {
    const rendered = renderArtifact("codex", "subagent", agentSpec());
    expect(rendered.relativePath).toBe(".codex/agents/evidence-reviewer.toml");
    expect(rendered.content).toContain('name = "evidence-reviewer"');
    expect(rendered.content).toContain("developer_instructions =");
    expect(rendered.content).toContain("Never:");
  });

  it("maps tools to Gemini names and declares limits", () => {
    const rendered = renderArtifact("gemini", "subagent", agentSpec());
    expect(rendered.relativePath).toBe(".gemini/agents/evidence-reviewer.md");
    expect(rendered.content).toContain("- read_file");
    expect(rendered.content).toContain("- grep_search");
    expect(rendered.content).toContain("- glob");
    expect(rendered.content).toContain("max_turns: 30");
  });

  it("keeps SKILL.md portable while changing only the directory", () => {
    const claude = renderArtifact("claude", "skill", skillSpec());
    const codex = renderArtifact("codex", "skill", skillSpec());
    const gemini = renderArtifact("gemini", "skill", skillSpec());
    expect(claude.relativePath).toBe(".claude/skills/handoff-evidence-check/SKILL.md");
    expect(codex.relativePath).toBe(".agents/skills/handoff-evidence-check/SKILL.md");
    expect(gemini.relativePath).toBe(".gemini/skills/handoff-evidence-check/SKILL.md");
    expect(codex.content).toBe(claude.content);
    expect(gemini.content).toBe(claude.content);
    expect(claude.content).toContain("## Procedure");
  });

  it("uses distinct shared paths for Codex and Gemini skills", () => {
    expect(relativePathFor("codex", "skill", "x")).not.toBe(relativePathFor("gemini", "skill", "x"));
  });

  it("declares permission enforcement honestly", () => {
    expect(capabilitiesFor("claude").find((item) => item.artifactType === "subagent")?.enforcement).toBe("platform");
    expect(capabilitiesFor("codex").find((item) => item.artifactType === "subagent")?.enforcement).toBe("inherited");
    // Gemini is documented-only on this machine: the account is blocked before execution.
    expect(capabilitiesFor("gemini").find((item) => item.artifactType === "subagent")?.enforcement).toBe("unknown");
    for (const platform of ["claude", "codex", "gemini"] as const) {
      expect(capabilitiesFor(platform).find((item) => item.artifactType === "skill")?.enforcement).toBe(
        "instruction"
      );
    }
  });
});
