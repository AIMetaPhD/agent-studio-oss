import type { AgentSpec, SkillSpec } from "../shared/contracts";

export function agentSpec(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    kind: "subagent",
    name: "evidence-reviewer",
    title: "证据审稿人",
    description: "当需要只读核对交接材料与验收证据时委派。",
    responsibility: "逐条核对声明与证据，输出 PASS / NOT RUN / 待核实，不修改文件。",
    inputs: ["一份交接材料"],
    outputs: ["逐条结论表"],
    tone: { voice: "简洁直接", language: "中文", audience: "项目负责人" },
    boundaries: {
      forbidden: ["修改文件", "伪造 PASS"],
      escalation: "缺少证据时标记待核实并停止。"
    },
    tools: [
      { tool: "Read", access: "read", reason: "读取材料" },
      { tool: "Grep", access: "read", reason: "定位证据" },
      { tool: "Glob", access: "read", reason: "查找文件" }
    ],
    model: null,
    examples: [
      { kind: "good", text: "两项 NOT RUN，结论不成立。" },
      { kind: "bad", text: "全部通过。" }
    ],
    acceptance: ["引用独立标记", "不修改源文件"],
    assumptions: [],
    unresolved: [],
    ...overrides
  };
}

export function skillSpec(overrides: Partial<SkillSpec> = {}): SkillSpec {
  return {
    kind: "skill",
    name: "handoff-evidence-check",
    title: "交接材料证据核验",
    description: "把交接材料中的声明分成 PASS / NOT RUN / 待核实。",
    whenToUse: ["核对交接材料"],
    whenNotToUse: ["需要执行测试时"],
    prerequisites: ["材料可读"],
    steps: [
      { title: "列声明", detail: "摘出完成声明。", checkpoint: "有原文" },
      { title: "找证据", detail: "定位日志或 PR。", checkpoint: "路径可查" }
    ],
    outputs: ["三字段表"],
    failureHandling: ["缺证据标待核实"],
    forbidden: ["修改源文件"],
    references: [],
    acceptance: ["至少识别两项 NOT RUN"],
    assumptions: [],
    unresolved: [],
    ...overrides
  };
}
