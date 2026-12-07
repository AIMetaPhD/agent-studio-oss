import type {
  AgentSpec,
  ArtifactType,
  Capability,
  Platform,
  SkillSpec,
  Spec,
  ToolGrant
} from "../../../shared/contracts.js";

export const GEMINI_TOOL_MAP: Record<string, string> = {
  Read: "read_file",
  Grep: "grep_search",
  Glob: "glob",
  List: "list_directory",
  Bash: "run_shell_command",
  Write: "write_file",
  Edit: "replace",
  WebFetch: "web_fetch",
  WebSearch: "google_web_search"
};

export const CLAUDE_KNOWN_TOOLS = new Set([
  "Read",
  "Grep",
  "Glob",
  "List",
  "Bash",
  "Write",
  "Edit",
  "WebFetch",
  "WebSearch",
  "Task"
]);

export function relativePathFor(platform: Platform, type: ArtifactType, name: string): string {
  if (type === "subagent") {
    if (platform === "claude") return `.claude/agents/${name}.md`;
    if (platform === "codex") return `.codex/agents/${name}.toml`;
    return `.gemini/agents/${name}.md`;
  }
  if (platform === "claude") return `.claude/skills/${name}/SKILL.md`;
  if (platform === "codex") return `.agents/skills/${name}/SKILL.md`;
  return `.gemini/skills/${name}/SKILL.md`;
}

export function capabilitiesFor(platform: Platform): Capability[] {
  const subagent: Capability = (() => {
    if (platform === "claude") {
      return {
        platform,
        artifactType: "subagent",
        supported: true,
        enforcement: "platform",
        reason: "项目级 .claude/agents 定义；frontmatter 的 tools 列表由 Claude Code 运行时限制。",
        caveats: [
          "省略 tools 会继承全部子代理工具；本应用总是写入显式列表。",
          "本机只验证了 tools 列表被解析；未执行写操作被拒绝的行为测试。",
          "permissionMode 与 hooks 仍可能扩大权限，需人工审阅。"
        ]
      };
    }
    if (platform === "codex") {
      return {
        platform,
        artifactType: "subagent",
        supported: true,
        enforcement: "inherited",
        reason:
          "按官方文档生成 .codex/agents/<name>.toml。自定义 agent 继承父会话沙箱、审批、provider 与 MCP，不能伪造独立只读权限。",
        caveats: [
          "Codex 当前版本若未把 .codex/agents 载入模型可见上下文，验证会按实际 probe 标记 unsupported/generated-only；不预设版本结论。",
          "只有父会话的 sandbox/approval 能强制权限；developer_instructions 只是指令。"
        ]
      };
    }
    return {
      platform,
      artifactType: "subagent",
      supported: true,
      enforcement: "unknown",
      reason: "文档声明项目级 .gemini/agents 的 tools 列表限定工具；本机账号层级受阻，未执行验证。",
      caveats: [
        "省略 tools 会继承父会话全部工具；本应用总是写入显式列表。",
        "Gemini 的权限描述来自文档，不是本机实测；不要把“平台强制”当作已验证保证。",
        "Policy Engine 与 workspace trust 仍影响实际可用性。"
      ]
    };
  })();

  return [
    subagent,
    {
      platform,
      artifactType: "skill",
      supported: true,
      enforcement: "instruction",
      reason:
        "SKILL.md 是主 Agent 按需加载的工作方法。Skills 没有独立权限，也不会创建新的执行者。",
      caveats: [
        "自然语言限制不是沙箱；不能承诺约束主 Agent 的全部工具。",
        platform === "claude"
          ? "Claude Code 会扫描 .claude/skills；斜杠命令可显式激活。"
          : platform === "codex"
            ? "Codex 会加载 .agents/skills 的元数据到模型上下文；实测可用。"
            : "Gemini CLI 使用 .gemini/skills；.agents/skills 是共享别名。"
      ]
    }
  ];
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function agentPrompt(spec: AgentSpec): string {
  const tools = spec.tools.length
    ? spec.tools.map((tool) => `- \`${tool.tool}\` — ${tool.reason}`).join("\n")
    : "- 无工具授权。只依据对话中已提供的信息作答。";
  const examples = spec.examples
    .map((example) => `- ${example.kind === "good" ? "Good" : "Bad"}: ${example.text}`)
    .join("\n");
  return `You are ${spec.title}. ${spec.responsibility}

## Contract
Inputs:
${spec.inputs.map((item) => `- ${item}`).join("\n")}

Outputs:
${spec.outputs.map((item) => `- ${item}`).join("\n")}

## Voice
- Voice: ${spec.tone.voice}
- Language: ${spec.tone.language}
- Audience: ${spec.tone.audience}
Keep one consistent tone. Do not switch persona or inflate results.

## Boundaries
Never:
${spec.boundaries.forbidden.map((item) => `- ${item}`).join("\n")}

If a request crosses a boundary: ${spec.boundaries.escalation}

## Tools
${tools}

Use only the tools granted above. If the task needs another tool, stop and say what is missing instead of working around it.

## Worked examples
${examples}

## Acceptance
${spec.acceptance.map((item) => `- ${item}`).join("\n")}

${spec.assumptions.length ? `## Assumptions\n${spec.assumptions.map((item) => `- ${item}`).join("\n")}\n` : ""}${
    spec.unresolved.length ? `## Unresolved\n${spec.unresolved.map((item) => `- ${item}`).join("\n")}\n` : ""
  }`.trim();
}

function skillPrompt(spec: SkillSpec): string {
  const steps = spec.steps
    .map((step, index) => {
      const checkpoint = step.checkpoint ? `\n   - Checkpoint: ${step.checkpoint}` : "";
      return `${index + 1}. **${step.title}** — ${step.detail}${checkpoint}`;
    })
    .join("\n");
  return `# ${spec.title}

${spec.description}

## When to use
${spec.whenToUse.map((item) => `- ${item}`).join("\n")}

${
  spec.whenNotToUse.length
    ? `## When not to use\n${spec.whenNotToUse.map((item) => `- ${item}`).join("\n")}\n`
    : ""
}
${
  spec.prerequisites.length
    ? `## Before you start\n${spec.prerequisites.map((item) => `- ${item}`).join("\n")}\n`
    : ""
}
## Procedure
${steps}

## Output
${spec.outputs.map((item) => `- ${item}`).join("\n")}

## Failure handling
${spec.failureHandling.map((item) => `- ${item}`).join("\n")}

## Do not
${spec.forbidden.map((item) => `- ${item}`).join("\n")}

${
  spec.references.length
    ? `## References\n${spec.references.map((item) => `- ${item.title} — ${item.path}`).join("\n")}\n`
    : ""
}
## Acceptance
${spec.acceptance.map((item) => `- ${item}`).join("\n")}

${spec.assumptions.length ? `## Assumptions\n${spec.assumptions.map((item) => `- ${item}`).join("\n")}\n` : ""}${
    spec.unresolved.length ? `## Unresolved\n${spec.unresolved.map((item) => `- ${item}`).join("\n")}\n` : ""
  }`.trim();
}

function claudeTools(tools: ToolGrant[]): string {
  if (!tools.length) return "tools: []";
  const names = [...new Set(tools.map((tool) => tool.tool))];
  return `tools: ${names.join(", ")}`;
}

function geminiTools(tools: ToolGrant[], warnings: string[]): string {
  if (!tools.length) return "tools: []";
  const mapped: string[] = [];
  for (const tool of tools) {
    const name = GEMINI_TOOL_MAP[tool.tool];
    if (!name) {
      warnings.push(`Gemini 没有 ${tool.tool} 的等价工具，已从 tools 列表移除。`);
      continue;
    }
    if (!mapped.includes(name)) mapped.push(name);
  }
  if (!mapped.length) return "tools: []";
  return `tools:\n${mapped.map((name) => `  - ${name}`).join("\n")}`;
}

export type RenderedArtifact = {
  relativePath: string;
  content: string;
  warnings: string[];
};

export function renderArtifact(
  platform: Platform,
  type: ArtifactType,
  spec: Spec
): RenderedArtifact {
  if (spec.kind !== type) {
    throw new Error(`定义类型 ${spec.kind} 与请求类型 ${type} 不一致`);
  }
  const warnings: string[] = [];
  const relativePath = relativePathFor(platform, type, spec.name);

  if (type === "subagent") {
    const agent = spec as AgentSpec;
    const body = agentPrompt(agent);
    const unknown = agent.tools.filter((tool) => !CLAUDE_KNOWN_TOOLS.has(tool.tool));
    if (unknown.length) {
      warnings.push(
        `以下工具名不在 Claude Code 已知集合中，请人工确认：${unknown.map((t) => t.tool).join(", ")}`
      );
    }

    if (platform === "claude") {
      return {
        relativePath,
        warnings,
        content: `---
name: ${yamlString(agent.name)}
description: ${yamlString(agent.description)}
${claudeTools(agent.tools)}
${agent.model ? `model: ${yamlString(agent.model)}\n` : ""}---
<!-- Generated by Agent Studio. Canonical definition is the source of truth; edits here are detected. -->
${body}
`
      };
    }

    if (platform === "gemini") {
      return {
        relativePath,
        warnings,
        content: `---
name: ${yamlString(agent.name)}
description: ${yamlString(agent.description)}
${geminiTools(agent.tools, warnings)}
${agent.model ? `model: ${yamlString(agent.model)}\n` : ""}max_turns: 30
timeout_mins: 10
---
<!-- Generated by Agent Studio. Canonical definition is the source of truth; edits here are detected. -->
${body}
`
      };
    }

    return {
      relativePath,
      warnings,
      content: `# Generated by Agent Studio. Canonical definition is the source of truth.
name = ${yamlString(agent.name)}
description = ${yamlString(agent.description)}
developer_instructions = ${JSON.stringify(body)}
`
    };
  }

  const skill = spec as SkillSpec;
  const body = skillPrompt(skill);
  return {
    relativePath,
    warnings,
    content: `---
name: ${yamlString(skill.name)}
description: ${yamlString(skill.description)}
---
<!-- Generated by Agent Studio. Canonical definition is the source of truth; edits here are detected. -->
${body}
`
  };
}

export function platformPermissionSummary(platform: Platform, type: ArtifactType): string {
  if (type === "skill") return "指令约束（非沙箱）";
  if (platform === "claude") return "文档声明平台强制工具白名单；未测写拒绝";
  if (platform === "gemini") return "文档声明工具白名单；本机未验证";
  return "继承父会话权限（仅指令约束）";
}
