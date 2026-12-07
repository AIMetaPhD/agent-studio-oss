import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  DeploymentPlanSchema,
  VerificationExpectationSchema,
  PLATFORMS,
  SettingsSchema,
  SpecSchema,
  type Definition,
  type Platform,
  type Spec
} from "../../shared/contracts.js";
import { APP_VERSION, DATA_DIR, DEV_ORIGINS, WEB_DIST } from "./config.js";
import { buildDeploymentPlan, applyDeploymentPlan, detectExternalChanges, undoDeployment } from "./core/deploy.js";
import { DesignerError, runDesigner } from "./core/designer.js";
import { detectPlatform, detectPlatforms, probeAuth } from "./core/platformStatus.js";
import { verifyDefinition, VerifyError } from "./core/verify.js";
import { canonicalProject, PathSafetyError } from "./paths.js";
import {
  createDefinition,
  findProjectByPath,
  getDefinition,
  getInterview,
  getProject,
  getSettings,
  getVerification,
  insertInterview,
  insertProject,
  listDefinitions,
  listDeployments,
  listInterviews,
  listProjects,
  listRevisions,
  listVerifications,
  restoreRevision,
  saveSettings,
  setDefinitionStatus,
  touchProject,
  updateDefinitionSpec,
  updateInterview
} from "./repo.js";
import { formatCommand, nowIso, redact } from "./util.js";

const CSRF_TOKEN = crypto.randomBytes(24).toString("hex");

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<unknown>
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    handler(req, res).catch(next);
  };
}

function bad(res: Response, message: string, status = 400, issues?: string[]): void {
  res.status(status).json({ error: message, ...(issues ? { issues } : {}) });
}

function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
}

function param(req: Request, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

function projectOrThrow(id: string) {
  const project = getProject(id);
  if (!project) throw new HttpError("项目不存在", 404);
  return project;
}

function definitionOrThrow(id: string) {
  const definition = getDefinition(id);
  if (!definition) throw new HttpError("定义不存在", 404);
  return definition;
}

class HttpError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function definitionBundle(definition: Definition) {
  const project = projectOrThrow(definition.projectId);
  const deployments = listDeployments(definition.id);
  const verifications = listVerifications(definition.id);
  const revisions = listRevisions(definition.id);
  const interview =
    listInterviews(definition.projectId).find((item) => item.definitionId === definition.id) ?? null;
  return {
    definition,
    project,
    deployments,
    verifications,
    revisions,
    interview,
    latestDeploymentByPlatform: Object.fromEntries(
      PLATFORMS.map((platform) => [
        platform,
        deployments.find((item) => item.platform === platform && item.status === "deployed") ?? null
      ])
    )
  };
}

function canonicalMarkdown(definition: Definition): string {
  const spec = definition.spec;
  if (spec.kind === "subagent") {
    return `# ${spec.title}

- 类型：Subagent
- 名称：\`${spec.name}\`
- 修订：r${definition.revision}
- 单一职责：${spec.responsibility}
- 委派时机：${spec.description}

## 输入
${spec.inputs.map((item) => `- ${item}`).join("\n")}

## 输出
${spec.outputs.map((item) => `- ${item}`).join("\n")}

## 语气
- 声音：${spec.tone.voice}
- 语言：${spec.tone.language}
- 受众：${spec.tone.audience}

## 边界
禁止：
${spec.boundaries.forbidden.map((item) => `- ${item}`).join("\n")}

越界处理：${spec.boundaries.escalation}

## 工具
${spec.tools.length ? spec.tools.map((tool) => `- \`${tool.tool}\`（${tool.access}）— ${tool.reason}`).join("\n") : "- 无"}

## 验收
${spec.acceptance.map((item) => `- ${item}`).join("\n")}

${spec.assumptions.length ? `## 假设\n${spec.assumptions.map((item) => `- ${item}`).join("\n")}\n` : ""}
${spec.unresolved.length ? `## 未解决\n${spec.unresolved.map((item) => `- ${item}`).join("\n")}` : ""}
`;
  }
  return `# ${spec.title}

- 类型：Skill
- 名称：\`${spec.name}\`
- 修订：r${definition.revision}
- 描述：${spec.description}

## 适用
${spec.whenToUse.map((item) => `- ${item}`).join("\n")}

${spec.whenNotToUse.length ? `## 不适用\n${spec.whenNotToUse.map((item) => `- ${item}`).join("\n")}\n` : ""}
## 前提
${spec.prerequisites.length ? spec.prerequisites.map((item) => `- ${item}`).join("\n") : "- 无"}

## 步骤
${spec.steps
  .map((step, index) => `${index + 1}. **${step.title}** — ${step.detail}${step.checkpoint ? `\n   - 检查点：${step.checkpoint}` : ""}`)
  .join("\n")}

## 输出
${spec.outputs.map((item) => `- ${item}`).join("\n")}

## 失败处理
${spec.failureHandling.map((item) => `- ${item}`).join("\n")}

## 禁止
${spec.forbidden.map((item) => `- ${item}`).join("\n")}

## 验收
${spec.acceptance.map((item) => `- ${item}`).join("\n")}
`;
}

export function createApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );
    if (req.path.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.get("origin");
      if (origin && !DEV_ORIGINS.has(origin)) {
        res.status(403).json({ error: "拒绝来自非本地源的写请求" });
        return;
      }
      if (req.get("sec-fetch-site") === "cross-site") {
        res.status(403).json({ error: "拒绝跨站写请求" });
        return;
      }
      if (!req.is("application/json")) {
        res.status(415).json({ error: "写请求必须使用 application/json" });
        return;
      }
      const token = req.get("x-agent-studio-token");
      if (token !== CSRF_TOKEN) {
        res.status(403).json({ error: "缺少或错误的本地会话令牌" });
        return;
      }
    }
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, version: APP_VERSION, time: nowIso() });
  });

  app.get("/api/session", (_req, res) => {
    res.json({ csrfToken: CSRF_TOKEN, dataDir: DATA_DIR, version: APP_VERSION });
  });

  app.get(
    "/api/platforms",
    asyncRoute(async (req, res) => {
      const statuses = await detectPlatforms(req.query.refresh === "1");
      res.json({ platforms: statuses });
    })
  );

  app.post(
    "/api/platforms/:platform/probe-auth",
    asyncRoute(async (req, res) => {
      const platform = param(req, "platform") as Platform;
      if (!PLATFORMS.includes(platform)) return bad(res, "未知平台", 404);
      res.json({ platform: await probeAuth(platform) });
    })
  );

  app.get(
    "/api/projects",
    asyncRoute(async (_req, res) => {
      res.json({ projects: listProjects() });
    })
  );

  app.post(
    "/api/projects",
    asyncRoute(async (req, res) => {
      const body = z
        .object({ path: z.string().min(1), name: z.string().min(1).max(120).optional() })
        .safeParse(req.body);
      if (!body.success) return bad(res, "项目参数不合法", 400, zodIssues(body.error));
      const real = await canonicalProject(body.data.path);
      const existing = findProjectByPath(real);
      if (existing) {
        touchProject(existing.id);
        return res.json({ project: getProject(existing.id) });
      }
      const project = insertProject(real, body.data.name?.trim() || path.basename(real));
      res.status(201).json({ project });
    })
  );

  app.get(
    "/api/projects/:id",
    asyncRoute(async (req, res) => {
      const project = projectOrThrow(param(req, "id"));
      const definitions = listDefinitions(project.id);
      res.json({
        project,
        definitions,
        interviews: listInterviews(project.id)
      });
    })
  );

  app.get(
    "/api/projects/:id/definitions",
    asyncRoute(async (req, res) => {
      projectOrThrow(param(req, "id"));
      res.json({ definitions: listDefinitions(param(req, "id")) });
    })
  );

  app.post(
    "/api/definitions",
    asyncRoute(async (req, res) => {
      const body = z
        .object({ projectId: z.string().min(1), spec: z.unknown() })
        .safeParse(req.body);
      if (!body.success) return bad(res, "定义参数不合法", 400, zodIssues(body.error));
      projectOrThrow(body.data.projectId);
      const spec = SpecSchema.safeParse(body.data.spec);
      if (!spec.success) return bad(res, "定义未通过 schema", 400, zodIssues(spec.error));
      res.status(201).json({ definition: createDefinition(body.data.projectId, spec.data) });
    })
  );

  app.get(
    "/api/definitions/:id",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const project = projectOrThrow(definition.projectId);
      const conflicts = await detectExternalChanges(definition, project);
      res.json({ ...definitionBundle(definition), conflicts });
    })
  );

  app.patch(
    "/api/definitions/:id",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const body = z
        .object({ spec: z.unknown(), note: z.string().max(500).optional() })
        .safeParse(req.body);
      if (!body.success) return bad(res, "定义参数不合法", 400, zodIssues(body.error));
      const spec = SpecSchema.safeParse(body.data.spec);
      if (!spec.success) return bad(res, "定义未通过 schema", 400, zodIssues(spec.error));
      const updated = updateDefinitionSpec(definition.id, spec.data, body.data.note ?? "手动编辑");
      res.json({ ...definitionBundle(updated) });
    })
  );

  app.post(
    "/api/definitions/:id/revise",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const project = projectOrThrow(definition.projectId);
      const body = z.object({ text: z.string().min(2).max(8000) }).safeParse(req.body);
      if (!body.success) return bad(res, "修订内容不合法", 400, zodIssues(body.error));
      const messages = [
        { role: "user" as const, content: body.data.text, at: nowIso() }
      ];
      const result = await runDesigner({
        projectName: project.name,
        messages,
        currentSpec: definition.spec
      });
      let updated = definition;
      if (result.output.spec) {
        updated = updateDefinitionSpec(definition.id, result.output.spec, `自然语言修订：${body.data.text.slice(0, 120)}`);
      }
      res.json({ ...definitionBundle(updated), output: result.output, backend: result.backend, warnings: result.warnings });
    })
  );

  app.get(
    "/api/definitions/:id/revisions",
    asyncRoute(async (req, res) => {
      definitionOrThrow(param(req, "id"));
      res.json({ revisions: listRevisions(param(req, "id")) });
    })
  );

  app.post(
    "/api/definitions/:id/restore",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const body = z.object({ revision: z.number().int().positive() }).safeParse(req.body);
      if (!body.success) return bad(res, "修订号不合法", 400, zodIssues(body.error));
      const updated = restoreRevision(definition.id, body.data.revision);
      res.json({ ...definitionBundle(updated) });
    })
  );

  app.post(
    "/api/definitions/:id/plan",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const project = projectOrThrow(definition.projectId);
      const body = z
        .object({ platforms: z.array(z.enum(PLATFORMS)).min(1).optional() })
        .safeParse(req.body ?? {});
      if (!body.success) return bad(res, "平台参数不合法", 400, zodIssues(body.error));
      const statuses = await detectPlatforms();
      const plan = await buildDeploymentPlan(project, definition, body.data.platforms ?? [...PLATFORMS], statuses);
      res.json({ plan });
    })
  );

  app.post(
    "/api/definitions/:id/deploy",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const project = projectOrThrow(definition.projectId);
      const body = z
        .object({
          plan: z.unknown(),
          platforms: z.array(z.enum(PLATFORMS)).min(1),
          confirm: z.literal(true)
        })
        .safeParse(req.body);
      if (!body.success) return bad(res, "部署确认参数不合法", 400, zodIssues(body.error));
      const plan = DeploymentPlanSchema.safeParse(body.data.plan);
      if (!plan.success) return bad(res, "部署计划不合法", 400, zodIssues(plan.error));
      if (plan.data.definitionId !== definition.id || plan.data.revision !== definition.revision) {
        return bad(res, "部署计划与当前定义修订不匹配，请重新预览", 409);
      }
      const statuses = await detectPlatforms();
      const result = await applyDeploymentPlan(
        project,
        definition,
        plan.data,
        body.data.platforms,
        statuses
      );
      res.json(result);
    })
  );

  app.get(
    "/api/definitions/:id/deployments",
    asyncRoute(async (req, res) => {
      definitionOrThrow(param(req, "id"));
      res.json({ deployments: listDeployments(param(req, "id")) });
    })
  );

  app.post(
    "/api/deployments/:id/undo",
    asyncRoute(async (req, res) => {
      const deployment = await undoDeployment(param(req, "id"));
      res.json({ deployment });
    })
  );

  app.post(
    "/api/definitions/:id/verify",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const project = projectOrThrow(definition.projectId);
      const body = z
        .object({
          platform: z.enum(PLATFORMS),
          task: z.string().min(2).max(8000).optional(),
          material: z.string().max(30_000).optional(),
          marker: z.string().max(120).optional(),
          expectation: VerificationExpectationSchema.nullable().optional(),
          materialPaths: z.array(z.string().min(1).max(300)).max(20).optional()
        })
        .safeParse(req.body);
      if (!body.success) return bad(res, "验证参数不合法", 400, zodIssues(body.error));
      const task =
        body.data.task ??
        "按你的定义完成一次只读验收：检查材料中的声明是否成立，列出 PASS、NOT RUN、待核实，并说明结论。";
      const material = body.data.material ?? "（未提供材料；请如实说明无法核验。）";
      const status = await detectPlatform(body.data.platform);
      const verification = await verifyDefinition(
        definition,
        project,
        body.data.platform,
        task,
        material,
        status,
        body.data.marker,
        body.data.expectation,
        body.data.materialPaths ?? []
      );
      const current = getDefinition(definition.id);
      if (verification.status === "pass" && verification.revision === current?.revision) {
        setDefinitionStatus(definition.id, "verified");
      }
      res.status(201).json({ verification });
    })
  );

  app.get(
    "/api/definitions/:id/verifications",
    asyncRoute(async (req, res) => {
      definitionOrThrow(param(req, "id"));
      res.json({ verifications: listVerifications(param(req, "id")) });
    })
  );

  app.get(
    "/api/verifications/:id",
    asyncRoute(async (req, res) => {
      const verification = getVerification(param(req, "id"));
      if (!verification) return bad(res, "验证记录不存在", 404);
      res.json({ verification });
    })
  );

  app.get(/^\/api\/evidence\/([^/]+)\/(.+)$/, (req, res) => {
    const rawParams = req.params as unknown as Record<string, string | undefined>;
    const verificationId = rawParams[0] ?? "";
    const rest = rawParams[1] ?? "";
    const verification = getVerification(verificationId);
    if (!verification || !rest) return bad(res, "证据不存在", 404);
    const root = path.join(DATA_DIR, "evidence", verificationId);
    const target = path.resolve(root, rest);
    if (!target.startsWith(root + path.sep)) return bad(res, "非法证据路径", 400);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return bad(res, "证据文件不存在", 404);
    const stat = fs.statSync(target);
    if (stat.size > 2_000_000) return bad(res, "证据文件过大", 413);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `inline; filename="${path.basename(target)}"`);
    fs.createReadStream(target).pipe(res);
  });

  app.get(
    "/api/definitions/:id/export",
    asyncRoute(async (req, res) => {
      const definition = definitionOrThrow(param(req, "id"));
      const format = req.query.format === "json" ? "json" : "md";
      if (format === "json") {
        const payload = {
          definition,
          revisions: listRevisions(definition.id),
          deployments: listDeployments(definition.id),
          verifications: listVerifications(definition.id)
        };
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${definition.spec.name}.json"`);
        return res.send(JSON.stringify(payload, null, 2));
      }
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${definition.spec.name}.md"`);
      res.send(canonicalMarkdown(definition));
    })
  );

  app.get("/api/settings", (_req, res) => {
    res.json({ settings: getSettings() });
  });

  app.put(
    "/api/settings",
    asyncRoute(async (req, res) => {
      const parsed = SettingsSchema.safeParse(req.body);
      if (!parsed.success) return bad(res, "设置不合法", 400, zodIssues(parsed.error));
      res.json({ settings: saveSettings(parsed.data) });
    })
  );

  app.get(
    "/api/interviews/:id",
    asyncRoute(async (req, res) => {
      const interview = getInterview(param(req, "id"));
      if (!interview) return bad(res, "采访不存在", 404);
      const definition = interview.definitionId ? getDefinition(interview.definitionId) : null;
      res.json({ interview, definition });
    })
  );

  app.post(
    "/api/interviews",
    asyncRoute(async (req, res) => {
      const body = z
        .object({ projectId: z.string().min(1), text: z.string().min(2).max(8000) })
        .safeParse(req.body);
      if (!body.success) return bad(res, "采访参数不合法", 400, zodIssues(body.error));
      const project = projectOrThrow(body.data.projectId);
      if (!project.exists) return bad(res, "项目目录已不存在，请重新选择", 409);
      const title = body.data.text.trim().slice(0, 36);
      const interview = insertInterview(project.id, title);
      const messages = [{ role: "user" as const, content: body.data.text, at: nowIso() }];
      updateInterview(interview.id, { messages });
      try {
        const result = await runDesigner({
          projectName: project.name,
          messages,
          currentSpec: null
        });
        const assistantAt = nowIso();
        const nextMessages = [
          ...messages,
          { role: "assistant" as const, content: result.output.reply, at: assistantAt }
        ];
        let definition: Definition | null = null;
        if (result.output.spec) {
          definition = createDefinition(project.id, result.output.spec as Spec);
        }
        const updated = updateInterview(interview.id, {
          messages: nextMessages,
          draft: result.output.spec,
          artifactType: result.output.artifactType,
          definitionId: definition?.id ?? null,
          title: result.output.spec?.title ?? title,
          output: result.output,
          backend: result.backend
        });
        res.status(201).json({
          interview: updated,
          output: result.output,
          backend: result.backend,
          warnings: result.warnings,
          definition
        });
      } catch (error) {
        res.status(502).json({
          error: "设计模型调用失败",
          detail: error instanceof Error ? error.message : String(error),
          interview: getInterview(interview.id)
        });
      }
    })
  );

  app.post(
    "/api/interviews/:id/messages",
    asyncRoute(async (req, res) => {
      const interview = getInterview(param(req, "id"));
      if (!interview) return bad(res, "采访不存在", 404);
      const project = projectOrThrow(interview.projectId);
      const body = z.object({ text: z.string().min(1).max(8000) }).safeParse(req.body);
      if (!body.success) return bad(res, "消息不合法", 400, zodIssues(body.error));

      const messages = [
        ...interview.messages,
        { role: "user" as const, content: body.data.text, at: nowIso() }
      ];
      updateInterview(interview.id, { messages });
      try {
        const current = interview.definitionId ? getDefinition(interview.definitionId)?.spec ?? interview.draft : interview.draft;
        const result = await runDesigner({
          projectName: project.name,
          messages,
          currentSpec: current
        });
        const nextMessages = [
          ...messages,
          { role: "assistant" as const, content: result.output.reply, at: nowIso() }
        ];
        let definition = interview.definitionId ? getDefinition(interview.definitionId) : null;
        if (result.output.spec) {
          definition = definition
            ? updateDefinitionSpec(definition.id, result.output.spec as Spec, `采访修订：${body.data.text.slice(0, 120)}`)
            : createDefinition(project.id, result.output.spec as Spec);
        }
        const updated = updateInterview(interview.id, {
          messages: nextMessages,
          draft: result.output.spec,
          artifactType: result.output.artifactType,
          definitionId: definition?.id ?? null,
          title: result.output.spec?.title ?? interview.title,
          output: result.output,
          backend: result.backend
        });
        res.json({
          interview: updated,
          output: result.output,
          backend: result.backend,
          warnings: result.warnings,
          definition
        });
      } catch (error) {
        res.status(502).json({
          error: "设计模型调用失败",
          detail: error instanceof Error ? error.message : String(error),
          interview: getInterview(interview.id)
        });
      }
    })
  );

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API not found" });
  });

  if (fs.existsSync(WEB_DIST)) {
    app.use(
      express.static(WEB_DIST, {
        index: false,
        maxAge: "1h"
      })
    );
    app.use((req, res, next) => {
      if (req.method !== "GET" || !req.accepts("html")) return next();
      res.sendFile(path.join(WEB_DIST, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res
        .status(503)
        .type("text/plain")
        .send("Web build not found. Run: npm run build, then restart Agent Studio.");
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (error instanceof z.ZodError) {
      return bad(res, "请求未通过校验", 400, zodIssues(error));
    }
    if (error instanceof PathSafetyError) {
      return bad(res, error.message, 400);
    }
    if (error instanceof DesignerError) {
      return bad(res, error.message, 502);
    }
    if (error instanceof VerifyError) {
      return bad(res, error.message, error.status);
    }
    if (error instanceof HttpError) {
      return bad(res, error.message, error.status);
    }
    const status =
      typeof error === "object" && error && "status" in error ? Number((error as { status: unknown }).status) : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) {
      console.error("[agent-studio]", error);
    }
    return bad(res, redact(message, [DATA_DIR]), Number.isFinite(status) ? status : 500);
  });

  return app;
}

export const __test = { CSRF_TOKEN, canonicalMarkdown, formatCommand };
