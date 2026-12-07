import { z } from "zod";

/* ------------------------------------------------------------------ *
 * Vocabulary
 * ------------------------------------------------------------------ */

export const PLATFORMS = ["claude", "codex", "gemini"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_LABELS: Record<Platform, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI"
};

export const ARTIFACT_TYPES = ["subagent", "skill"] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

export const ARTIFACT_LABELS: Record<ArtifactType, string> = {
  subagent: "Subagent",
  skill: "Skill"
};

export const TOOL_ACCESS = ["read", "write", "execute", "network", "delegate"] as const;
export type ToolAccess = (typeof TOOL_ACCESS)[number];

export const DEFINITION_STATUSES = [
  "draft",
  "ready",
  "deployed",
  "verified",
  "conflict"
] as const;
export type DefinitionStatus = (typeof DEFINITION_STATUSES)[number];

export const VERIFY_STATUSES = [
  "pass",
  "fail",
  "blocked",
  "not_run",
  "unsupported"
] as const;
export type VerifyStatus = (typeof VERIFY_STATUSES)[number];

export const VERIFY_TIERS = [
  "behavior",
  "invoked",
  "discovered",
  "generated",
  "blocked",
  "failed"
] as const;
export type VerifyTier = (typeof VERIFY_TIERS)[number];

export const ENFORCEMENT = [
  "platform",
  "inherited",
  "instruction",
  "unknown",
  "unsupported"
] as const;
export type Enforcement = (typeof ENFORCEMENT)[number];

export const NAME_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export const NameSchema = z
  .string()
  .regex(NAME_PATTERN, "名称需为 2–63 位小写字母、数字或连字符，且以字母开头")
  .refine((value) => !WINDOWS_RESERVED.test(value), {
    message: "名称不能是 Windows 保留设备名（con/prn/aux/nul/com1-9/lpt1-9）"
  });

/* ------------------------------------------------------------------ *
 * Canonical definition
 * ------------------------------------------------------------------ */

export const ToolGrantSchema = z.object({
  tool: z.string().min(1),
  access: z.enum(TOOL_ACCESS),
  reason: z.string().min(1)
});
export type ToolGrant = z.infer<typeof ToolGrantSchema>;

export const AgentSpecSchema = z.object({
  kind: z.literal("subagent"),
  name: NameSchema,
  title: z.string().min(2).max(80),
  description: z.string().min(12),
  responsibility: z.string().min(12),
  inputs: z.array(z.string().min(1)).min(1),
  outputs: z.array(z.string().min(1)).min(1),
  tone: z.object({
    voice: z.string().min(2),
    language: z.string().min(2),
    audience: z.string().min(2)
  }),
  boundaries: z.object({
    forbidden: z.array(z.string().min(1)).min(1),
    escalation: z.string().min(6)
  }),
  tools: z.array(ToolGrantSchema),
  model: z.string().nullable(),
  examples: z
    .array(
      z.object({
        kind: z.enum(["good", "bad"]),
        text: z.string().min(4)
      })
    )
    .min(1),
  acceptance: z.array(z.string().min(3)).min(1),
  assumptions: z.array(z.string()).default([]),
  unresolved: z.array(z.string()).default([])
});
export type AgentSpec = z.infer<typeof AgentSpecSchema>;

export const SkillStepSchema = z.object({
  title: z.string().min(2).max(100),
  detail: z.string().min(5),
  checkpoint: z.string().min(2).optional()
});
export type SkillStep = z.infer<typeof SkillStepSchema>;

export const SkillSpecSchema = z.object({
  kind: z.literal("skill"),
  name: NameSchema,
  title: z.string().min(2).max(80),
  description: z.string().min(12),
  whenToUse: z.array(z.string().min(3)).min(1),
  whenNotToUse: z.array(z.string()).default([]),
  prerequisites: z.array(z.string()).default([]),
  steps: z.array(SkillStepSchema).min(1),
  outputs: z.array(z.string().min(2)).min(1),
  failureHandling: z.array(z.string().min(3)).min(1),
  forbidden: z.array(z.string().min(3)).min(1),
  references: z
    .array(z.object({ title: z.string().min(1), path: z.string().min(1) }))
    .default([]),
  acceptance: z.array(z.string().min(3)).min(1),
  assumptions: z.array(z.string()).default([]),
  unresolved: z.array(z.string()).default([])
});
export type SkillSpec = z.infer<typeof SkillSpecSchema>;

export const SpecSchema = z.discriminatedUnion("kind", [AgentSpecSchema, SkillSpecSchema]);
export type Spec = z.infer<typeof SpecSchema>;
export type SpecOf<T extends ArtifactType> = T extends "subagent" ? AgentSpec : SkillSpec;

export const DefinitionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  status: z.enum(DEFINITION_STATUSES),
  revision: z.number().int().positive(),
  spec: SpecSchema,
  createdAt: z.string(),
  updatedAt: z.string()
});
export type Definition = z.infer<typeof DefinitionSchema>;

export const RevisionSchema = z.object({
  id: z.string(),
  definitionId: z.string(),
  revision: z.number().int().positive(),
  spec: SpecSchema,
  note: z.string(),
  createdAt: z.string()
});
export type Revision = z.infer<typeof RevisionSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  exists: z.boolean(),
  createdAt: z.string(),
  lastOpenedAt: z.string()
});
export type Project = z.infer<typeof ProjectSchema>;

/* ------------------------------------------------------------------ *
 * Platform capability + deployment
 * ------------------------------------------------------------------ */

export const CapabilitySchema = z.object({
  platform: z.enum(PLATFORMS),
  artifactType: z.enum(ARTIFACT_TYPES),
  supported: z.boolean(),
  enforcement: z.enum(ENFORCEMENT),
  reason: z.string(),
  caveats: z.array(z.string())
});
export type Capability = z.infer<typeof CapabilitySchema>;

export const FileActionSchema = z.enum(["create", "update", "unchanged", "conflict", "blocked"]);
export type FileAction = z.infer<typeof FileActionSchema>;

export const FilePlanSchema = z.object({
  platform: z.enum(PLATFORMS),
  artifactType: z.enum(ARTIFACT_TYPES),
  relativePath: z.string(),
  absolutePath: z.string(),
  action: z.enum(FileActionSchema.options),
  currentHash: z.string().nullable(),
  nextHash: z.string(),
  currentContent: z.string().nullable(),
  nextContent: z.string(),
  patch: z.string(),
  note: z.string().nullable()
});
export type FilePlan = z.infer<typeof FilePlanSchema>;

export const PlatformPlanSchema = z.object({
  platform: z.enum(PLATFORMS),
  status: z.enum(["ready", "needs_attention", "unsupported", "blocked"]),
  capability: CapabilitySchema,
  files: z.array(FilePlanSchema),
  notes: z.array(z.string())
});
export type PlatformPlan = z.infer<typeof PlatformPlanSchema>;

export const DeploymentPlanSchema = z.object({
  planHash: z.string(),
  definitionId: z.string(),
  projectId: z.string(),
  projectPath: z.string(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  platforms: z.array(PlatformPlanSchema),
  warnings: z.array(z.string())
});
export type DeploymentPlan = z.infer<typeof DeploymentPlanSchema>;

export const DeploymentSchema = z.object({
  id: z.string(),
  definitionId: z.string(),
  revision: z.number().int().positive(),
  platform: z.enum(PLATFORMS),
  artifactType: z.enum(ARTIFACT_TYPES),
  relativePath: z.string(),
  contentHash: z.string(),
  previousHash: z.string().nullable(),
  status: z.enum(["deployed", "undone", "partial", "conflict"]),
  createdAt: z.string(),
  undoneAt: z.string().nullable()
});
export type Deployment = z.infer<typeof DeploymentSchema>;

/* ------------------------------------------------------------------ *
 * Verification
 * ------------------------------------------------------------------ */

export const VerificationStepSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(VERIFY_STATUSES),
  detail: z.string(),
  evidencePath: z.string().nullable()
});
export type VerificationStep = z.infer<typeof VerificationStepSchema>;

export const VerificationExpectationSchema = z
  .object({
    requiredPhrases: z.array(z.string()).default([]),
    forbiddenPhrases: z.array(z.string()).default([]),
    requireMarker: z.boolean().default(false),
    minNotRun: z.number().int().nonnegative().default(0),
    humanReview: z
      .object({
        reviewer: z.string().min(1),
        note: z.string().min(1),
        accepted: z.boolean()
      })
      .nullable()
      .default(null)
  })
  .default({
    requiredPhrases: [],
    forbiddenPhrases: [],
    requireMarker: false,
    minNotRun: 0,
    humanReview: null
  });
export type VerificationExpectation = z.infer<typeof VerificationExpectationSchema>;

export const VerificationFileHashSchema = z.object({
  relativePath: z.string(),
  kind: z.enum(["material", "deployment", "inline"]),
  before: z.string().nullable(),
  after: z.string().nullable()
});
export type VerificationFileHash = z.infer<typeof VerificationFileHashSchema>;

export const VerificationSchema = z.object({
  id: z.string(),
  definitionId: z.string(),
  revision: z.number().int().nonnegative().default(0),
  revisionAtEnd: z.number().int().nonnegative().nullable().default(null),
  verifierVersion: z.number().int().nonnegative().default(0),
  commitSha: z.string().nullable().default(null),
  platform: z.enum(PLATFORMS),
  artifactType: z.enum(ARTIFACT_TYPES),
  status: z.enum(VERIFY_STATUSES),
  tier: z.enum(VERIFY_TIERS),
  cliVersion: z.string().nullable(),
  command: z.string(),
  deploymentIds: z.array(z.string()).default([]),
  deploymentHashes: z.record(z.string(), z.string()).default({}),
  deploymentRevision: z.number().int().nonnegative().nullable().default(null),
  token: z.string().nullable().default(null),
  marker: z.string().nullable().default(null),
  expectation: VerificationExpectationSchema.nullable().default(null),
  semanticSource: z.enum(["deterministic", "human", "not_run"]).default("not_run"),
  nativeEvents: z.array(z.string()).default([]),
  files: z.array(VerificationFileHashSchema).default([]),
  startedAt: z.string(),
  finishedAt: z.string(),
  steps: z.array(VerificationStepSchema),
  excerpt: z.string(),
  evidenceDir: z.string()
});
export type Verification = z.infer<typeof VerificationSchema>;

/* ------------------------------------------------------------------ *
 * Interview / designer
 * ------------------------------------------------------------------ */

export const ChatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  at: z.string()
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const DesignerQuestionSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(3),
  why: z.string().min(3)
});
export type DesignerQuestion = z.infer<typeof DesignerQuestionSchema>;

export const DesignerOutputSchema = z.object({
  reply: z.string().min(1),
  artifactType: z.enum(["subagent", "skill", "automation", "workflow", "unclear"]),
  rationale: z.string().min(1),
  questions: z.array(DesignerQuestionSchema).max(3).default([]),
  spec: SpecSchema.nullable(),
  assumptions: z.array(z.string()).default([]),
  unresolved: z.array(z.string()).default([])
});
export type DesignerOutput = z.infer<typeof DesignerOutputSchema>;

export const InterviewSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  definitionId: z.string().nullable(),
  messages: z.array(ChatMessageSchema),
  draft: SpecSchema.nullable(),
  artifactType: z.enum(["subagent", "skill", "automation", "workflow", "unclear"]).nullable(),
  output: DesignerOutputSchema.nullable().default(null),
  backend: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type Interview = z.infer<typeof InterviewSchema>;

/* ------------------------------------------------------------------ *
 * Platform status + settings
 * ------------------------------------------------------------------ */

export const PlatformStatusSchema = z.object({
  platform: z.enum(PLATFORMS),
  installed: z.boolean(),
  version: z.string().nullable(),
  auth: z.enum(["ok", "missing", "blocked", "unknown"]),
  authDetail: z.string(),
  checkedAt: z.string(),
  capabilities: z.array(CapabilitySchema)
});
export type PlatformStatus = z.infer<typeof PlatformStatusSchema>;

export const ModelBackendSchema = z.enum(["auto", "codex", "claude", "gemini", "http"]);
export type ModelBackend = z.infer<typeof ModelBackendSchema>;

export const SettingsSchema = z.object({
  modelBackend: z.enum(ModelBackendSchema.options),
  httpBaseUrl: z.string().default(""),
  httpModel: z.string().default(""),
  httpApiKeyEnv: z.string().default("AGENT_STUDIO_API_KEY"),
  designerEffort: z.enum(["low", "medium", "high"]).default("medium")
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  modelBackend: "auto",
  httpBaseUrl: "",
  httpModel: "",
  httpApiKeyEnv: "AGENT_STUDIO_API_KEY",
  designerEffort: "medium"
};

/* ------------------------------------------------------------------ *
 * API envelopes
 * ------------------------------------------------------------------ */

export const ApiErrorSchema = z.object({
  error: z.string(),
  detail: z.string().optional(),
  issues: z.array(z.string()).optional()
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const SessionSchema = z.object({
  csrfToken: z.string(),
  dataDir: z.string(),
  version: z.string()
});

export type VerificationRequest = {
  platform: Platform;
  task: string;
  material: string;
  marker?: string;
  expectation?: VerificationExpectation | null;
};

export type DeployRequest = {
  planHash: string;
  platforms: Platform[];
};

export type CreateProjectRequest = {
  path: string;
  name?: string;
};

export type InterviewRequest = {
  projectId: string;
  text: string;
};

export function isSpec(value: unknown): value is Spec {
  return SpecSchema.safeParse(value).success;
}

export function specName(spec: Spec | null | undefined): string {
  return spec?.name ?? "";
}
