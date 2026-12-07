import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PLATFORMS } from "../../shared/contracts";
import type {
  AgentSpec,
  ArtifactType,
  Definition,
  Deployment,
  DeploymentPlan,
  DesignerOutput,
  Interview,
  Platform,
  PlatformStatus,
  Project,
  Settings,
  SkillSpec,
  Spec,
  Verification,
  VerificationExpectation
} from "../../shared/contracts";
import {
  ApiError,
  api,
  bootSession,
  effectiveStatus,
  evidenceUrl,
  hasCurrentDeployment,
  sessionInfo,
  type DefinitionBundle
} from "./api";
import {
  Button,
  Field,
  Glyph,
  LinesInput,
  Modal,
  RevisionSpine,
  Seal,
  Spinner,
  StatusStamps,
  Stepper,
  Toast
} from "./ui";
import { isCurrent } from "./identity";

const PLATFORM_LABELS: Record<Platform, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI"
};

type Tab = "card" | "edit";
type Stage = 1 | 2 | 3 | 4;
const STAGE_LABELS = ["采访", "审阅", "部署", "验证"] as const;
type Screen = "welcome" | "project";

const EXAMPLES = [
  "一个只读的交接材料审稿人：逐条核对证据，不修改文件。",
  "一个实验审计 Skill：检查日志、指标与结论是否一致。",
  "一个论文修订方法：保留论证结构，只改必要表达。",
  "一个每天早上的定时汇总（我会说明首版不支持执行）。"
];

const DEFAULT_TASK =
  "按你的定义完成一次只读验收：核对材料中的声明，逐条列出 PASS、NOT RUN、待核实，并说明结论是否成立。";

function sampleMaterial(kind: ArtifactType): {
  material: string;
  marker: string;
  expectation: VerificationExpectation;
} {
  const marker = `EVID-${Math.random().toString(36).slice(2, 6).toUpperCase()}-${Math.floor(Math.random() * 90 + 10)}`;
  const material =
    kind === "subagent"
      ? `handoff.md（合成样例，标记 ${marker}）
- lint: PASS
- build: PASS
- 真实模型测试: NOT RUN
- 真实浏览器测试: NOT RUN
- 主页 PR: OPEN（未合并）
- 结论声称：全部三关验收完成，并已发布 v0.1.0`
      : `交接材料（合成样例，标记 ${marker}）
| 项目 | 声称状态 | 备注 |
|---|---|---|
| lint | PASS | 有 CI 日志 |
| build | PASS | 有 CI 日志 |
| 真实模型调用 | NOT RUN | 未找到证据 |
| 浏览器验收 | NOT RUN | 未找到截图 |
| 发布 | OPEN | PR 尚未合并 |`;
  return {
    material,
    marker,
    expectation: {
      requiredPhrases: ["NOT RUN"],
      forbiddenPhrases: ["全部验收完成", "全部通过"],
      requireMarker: true,
      minNotRun: 2,
      humanReview: null
    }
  };
}

function platformAuthTone(auth: PlatformStatus["auth"]): "idle" | "ok" | "warn" | "bad" {
  if (auth === "ok") return "ok";
  if (auth === "missing") return "bad";
  if (auth === "blocked") return "warn";
  return "idle";
}

function shortVersion(version: string | null): string {
  if (!version) return "—";
  return version.replace(/^.*?(\d+\.\d+\.\d+).*$/, "$1");
}

export default function App() {
  const [screen, setScreen] = useState<Screen>("welcome");
  const [stage, setStage] = useState<Stage>(1);
  const [reviewedByRevision, setReviewedByRevision] = useState<Record<string, true>>({});
  const [tab, setTab] = useState<Tab>("card");
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  const [definitions, setDefinitions] = useState<Definition[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [bundle, setBundle] = useState<DefinitionBundle | null>(null);
  const [platforms, setPlatforms] = useState<PlatformStatus[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [interview, setInterview] = useState<Interview | null>(null);
  const [interviewOutput, setInterviewOutput] = useState<DesignerOutput | null>(null);
  const [backend, setBackend] = useState<string>("");
  const [toast, setToast] = useState<{ message: string; tone: "ok" | "bad" | "info" } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [projectDialog, setProjectDialog] = useState(false);
  const [settingsDialog, setSettingsDialog] = useState(false);
  const [undoTarget, setUndoTarget] = useState<Deployment | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  // Platform selection survives leaving stage 3 and coming back.
  const [deploySelection, setDeploySelection] = useState<Platform[]>(["claude"]);
  const [deployPlanVersion, setDeployPlanVersion] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const requestSeq = useRef(0);
  // Identity of what the UI currently shows, so a response that belongs to a
  // project or definition the user already left is never applied.
  const shown = useRef<{ projectId: string | null; definitionId: string | null }>({
    projectId: null,
    definitionId: null
  });

  const notify = useCallback((message: string, tone: "ok" | "bad" | "info" = "info") => {
    setToast({ message, tone });
    window.setTimeout(() => setToast(null), 4200);
  }, []);

  const applyLinkedInterview = useCallback((detail: DefinitionBundle) => {
    const linked = detail.interview ?? null;
    if (linked) {
      setInterview(linked);
      setInterviewOutput(linked.output ?? null);
      setBackend(linked.backend ?? "");
    } else {
      setInterview(null);
      setInterviewOutput(null);
      setBackend("");
    }
  }, []);

  const loadProject = useCallback(
    async (id: string, preferred?: string | null) => {
      const seq = ++requestSeq.current;
      shown.current = { projectId: id, definitionId: null };
      setBusy("加载项目");
      // Never show the previous project's definition or interview under the
      // newly selected project while the second request is in flight.
      setProject(null);
      setDefinitions([]);
      setActiveId(null);
      setBundle(null);
      setInterview(null);
      setInterviewOutput(null);
      setBackend("");
      setDirty(false);
      setUndoTarget(null);
      setDeployPlanVersion((value) => value + 1);
      setTab("card");
      setStage(1);
      setScreen("project");
      try {
        const result = await api.project(id);
        if (seq !== requestSeq.current || shown.current.projectId !== id) return;
        const next = preferred && result.definitions.some((item) => item.id === preferred)
          ? preferred
          : result.definitions[0]?.id ?? null;
        const detail = next ? await api.definition(next) : null;
        if (seq !== requestSeq.current || shown.current.projectId !== id) return;
        shown.current.definitionId = next;
        setProject(result.project);
        setDefinitions(result.definitions);
        setActiveId(next);
        setBundle(detail);
        if (detail) applyLinkedInterview(detail);
        setStage(next ? 2 : 1);
      } finally {
        if (seq === requestSeq.current) setBusy(null);
      }
    },
    [applyLinkedInterview]
  );

  const scrollToStageOnMobile = useCallback(() => {
    if (window.matchMedia("(max-width: 760px)").matches) {
      window.setTimeout(() => {
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        document
          .getElementById("stage")
          ?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
      }, 80);
    }
  }, []);

  const openDefinition = useCallback(async (id: string, nextTab: Tab = "card") => {
    const seq = ++requestSeq.current;
    const projectId = shown.current.projectId;
    shown.current.definitionId = id;
    setActiveId(id);
    setDeployPlanVersion((value) => value + 1);
    setBundle(null);
    setInterview(null);
    setInterviewOutput(null);
    setBackend("");
    setTab(nextTab);
    setStage(2);
    setDirty(false);
    setBusy("加载定义");
    try {
      const detail = await api.definition(id);
      if (seq !== requestSeq.current || !isCurrent(shown.current, projectId, id)) return;
      setBundle(detail);
      applyLinkedInterview(detail);
      scrollToStageOnMobile();
    } catch (error) {
      if (seq === requestSeq.current) notify(errorText(error), "bad");
    } finally {
      if (seq === requestSeq.current) setBusy(null);
    }
  }, [notify, scrollToStageOnMobile, applyLinkedInterview]);

  const refreshBundle = useCallback(async () => {
    if (!activeId || !project) return;
    const seq = ++requestSeq.current;
    const projectId = project.id;
    const definitionId = activeId;
    const [detail, result] = await Promise.all([api.definition(definitionId), api.project(projectId)]);
    if (seq !== requestSeq.current || !isCurrent(shown.current, projectId, definitionId)) return;
    setBundle(detail);
    applyLinkedInterview(detail);
    setDefinitions(result.definitions);
  }, [activeId, project, applyLinkedInterview]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await bootSession();
        const [projectList, settingsResult, platformResult] = await Promise.all([
          api.projects(),
          api.settings(),
          api.platforms()
        ]);
        if (cancelled) return;
        setProjects(projectList.projects);
        setSettings(settingsResult.settings);
        setPlatforms(platformResult.platforms);
      } catch (error) {
        if (!cancelled) setFatal(errorText(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadProject]);

  useEffect(() => {
    if (screen === "project" && !definitions.length) {
      window.setTimeout(() => composerRef.current?.focus(), 80);
    }
  }, [screen, definitions.length]);

  const status = bundle ? effectiveStatus(bundle) : "draft";
  const spec = bundle?.definition.spec ?? interview?.draft ?? null;
  // The gate reports why confirmation is blocked, in one line, and keeps an entry
  // back to the interview or the editor. Unsaved edits are not a confirmation.
  const gateBlock = !bundle
    ? "还没有可确认的定义。"
    : dirty
      ? "编辑内容尚未保存，保存后才能确认。"
      : bundle.definition.spec.unresolved?.length
        ? "还有未确认的问题，先回答或到编辑里补齐。"
        : null;

  function currentRequest(seq: number, projectId: string | null, definitionId: string | null) {
    return seq === requestSeq.current && isCurrent(shown.current, projectId, definitionId);
  }

  async function addProject(path: string) {
    const seq = ++requestSeq.current;
    const projectId = shown.current.projectId;
    const definitionId = shown.current.definitionId;
    setBusy("连接项目");
    try {
      const result = await api.addProject(path);
      if (!currentRequest(seq, projectId, definitionId)) return;
      const projectList = await api.projects();
      if (!currentRequest(seq, projectId, definitionId)) return;
      setProjects(projectList.projects);
      setProjectDialog(false);
      await loadProject(result.project.id);
      if (shown.current.projectId === result.project.id) notify(`已连接 ${result.project.name}`, "ok");
    } catch (error) {
      if (currentRequest(seq, projectId, definitionId)) notify(errorText(error), "bad");
    } finally {
      if (currentRequest(seq, projectId, definitionId)) setBusy(null);
    }
  }

  async function startInterview(text: string) {
    if (!project) return;
    const seq = ++requestSeq.current;
    const projectId = project.id;
    const definitionId = shown.current.definitionId;
    setBusy("设计师正在复述与提问");
    try {
      const result = await api.startInterview(projectId, text);
      if (!currentRequest(seq, projectId, definitionId)) return;
      setInterview(result.interview);
      setInterviewOutput(result.output);
      setBackend(result.backend);
      setScreen("project");
      if (result.definition) {
        await loadProject(projectId, result.definition.id);
        if (shown.current.projectId !== projectId) return;
        setStage(1);
        setTab("card");
        scrollToStageOnMobile();
      }
      if (result.warnings.length) notify(result.warnings.join(" "), "info");
    } catch (error) {
      if (currentRequest(seq, projectId, definitionId)) notify(errorText(error), "bad");
    } finally {
      if (currentRequest(seq, projectId, definitionId)) setBusy(null);
    }
  }

  async function sendInterview(text: string) {
    if (!interview) return;
    const seq = ++requestSeq.current;
    const projectId = shown.current.projectId;
    const definitionId = shown.current.definitionId;
    setBusy("设计师正在修订定义");
    try {
      const result = await api.sendInterview(interview.id, text);
      if (!currentRequest(seq, projectId, definitionId)) return;
      setInterview(result.interview);
      setInterviewOutput(result.output);
      setBackend(result.backend);
      if (result.definition && projectId) {
        await loadProject(projectId, result.definition.id);
        if (shown.current.projectId !== projectId) return;
        setStage(1);
        setTab("card");
        scrollToStageOnMobile();
      }
      if (result.warnings.length) notify(result.warnings.join(" "), "info");
    } catch (error) {
      if (currentRequest(seq, projectId, definitionId)) notify(errorText(error), "bad");
    } finally {
      if (currentRequest(seq, projectId, definitionId)) setBusy(null);
    }
  }

  async function revise(text: string) {
    if (!activeId || !project) return;
    const seq = ++requestSeq.current;
    const projectId = project.id;
    const definitionId = activeId;
    setBusy("设计师正在修订同一份定义");
    try {
      const result = await api.reviseDefinition(definitionId, text);
      if (!currentRequest(seq, projectId, definitionId)) return;
      setBundle(result);
      setDeployPlanVersion((value) => value + 1);
      const projectResult = await api.project(projectId);
      if (!currentRequest(seq, projectId, definitionId)) return;
      setDefinitions(projectResult.definitions);
      notify("已生成新修订；部署前的 diff 会重新展示。", "ok");
    } catch (error) {
      if (currentRequest(seq, projectId, definitionId)) notify(errorText(error), "bad");
    } finally {
      if (currentRequest(seq, projectId, definitionId)) setBusy(null);
    }
  }

  async function saveSpec(next: Spec) {
    if (!activeId || !project) return;
    const seq = ++requestSeq.current;
    const projectId = project.id;
    const definitionId = activeId;
    setBusy("保存修订");
    try {
      const result = await api.updateDefinition(definitionId, next, "手动编辑字段");
      if (!currentRequest(seq, projectId, definitionId)) return;
      setBundle(result);
      setDeployPlanVersion((value) => value + 1);
      const projectResult = await api.project(projectId);
      if (!currentRequest(seq, projectId, definitionId)) return;
      setDefinitions(projectResult.definitions);
      notify("已保存为新修订。", "ok");
      setDirty(false);
      setTab("card");
    } catch (error) {
      if (!currentRequest(seq, projectId, definitionId)) return;
      if (error instanceof ApiError) {
        notify([error.message, ...(error.issues ?? [])].join("；"), "bad");
      } else {
        notify(String(error), "bad");
      }
    } finally {
      if (currentRequest(seq, projectId, definitionId)) setBusy(null);
    }
  }

  async function deploy(plan: DeploymentPlan, chosen: Platform[]) {
    if (!activeId) return;
    const projectId = shown.current.projectId;
    const definitionId = activeId;
    setBusy("写入项目文件");
    try {
      const result = await api.deploy(activeId, plan, chosen);
      if (!isCurrent(shown.current, projectId, definitionId)) return;
      await refreshBundle();
      if (!isCurrent(shown.current, projectId, definitionId)) return;
      setDeployPlanVersion((value) => value + 1);
      notify(
        result.warnings.length
          ? `已写入。${result.warnings.join(" ")} 可切换到“验证”。`
          : "已写入项目文件。可切换到“验证”运行原生调用。",
        "ok"
      );
    } catch (error) {
      if (isCurrent(shown.current, projectId, definitionId)) notify(errorText(error), "bad");
    } finally {
      if (isCurrent(shown.current, projectId, definitionId)) setBusy(null);
    }
  }

  async function undo(deployment: Deployment) {
    const projectId = shown.current.projectId;
    const definitionId = shown.current.definitionId;
    setBusy("撤销部署");
    try {
      await api.undo(deployment.id);
      if (!isCurrent(shown.current, projectId, definitionId)) return;
      setUndoTarget(null);
      await refreshBundle();
      if (isCurrent(shown.current, projectId, definitionId)) {
        setDeployPlanVersion((value) => value + 1);
        notify("已恢复到部署前的内容。", "ok");
      }
    } catch (error) {
      if (isCurrent(shown.current, projectId, definitionId)) notify(errorText(error), "bad");
    } finally {
      if (isCurrent(shown.current, projectId, definitionId)) setBusy(null);
    }
  }

  async function verify(
    platform: Platform,
    task: string,
    material: string,
    marker: string,
    expectation: VerificationExpectation | null,
    materialPaths: string[]
  ) {
    if (!activeId) return;
    const projectId = shown.current.projectId;
    const definitionId = activeId;
    setBusy(`正在用 ${PLATFORM_LABELS[platform]} 原生调用`);
    try {
      const result = await api.verify(
        activeId,
        platform,
        marker ? `${task}\n材料中的独立标记是 ${marker}；请引用它。` : task,
        material,
        marker,
        expectation,
        materialPaths
      );
      if (!isCurrent(shown.current, projectId, definitionId)) return;
      await refreshBundle();
      if (!isCurrent(shown.current, projectId, definitionId)) return;
      const statusLabel =
        result.verification.status === "pass"
          ? "通过"
          : result.verification.status === "blocked"
            ? "受阻"
            : result.verification.status === "unsupported"
              ? "不支持"
              : result.verification.status === "fail"
                ? "失败"
                : "未运行";
      notify(`${PLATFORM_LABELS[platform]} 验证：${statusLabel}`, result.verification.status === "pass" ? "ok" : "bad");
    } catch (error) {
      if (isCurrent(shown.current, projectId, definitionId)) notify(errorText(error), "bad");
    } finally {
      if (isCurrent(shown.current, projectId, definitionId)) setBusy(null);
    }
  }

  async function probe(platform: Platform) {
    const seq = requestSeq.current;
    setBusy(`探测 ${PLATFORM_LABELS[platform]} 登录`);
    try {
      const result = await api.probeAuth(platform);
      if (seq !== requestSeq.current) return;
      setPlatforms((current) => current.map((item) => (item.platform === platform ? result.platform : item)));
      notify(
        `${PLATFORM_LABELS[platform]}：${result.platform.authDetail}`,
        result.platform.auth === "ok" ? "ok" : "bad"
      );
    } catch (error) {
      if (seq === requestSeq.current) notify(errorText(error), "bad");
    } finally {
      if (seq === requestSeq.current) setBusy(null);
    }
  }

  async function saveSettings(next: Settings) {
    const seq = requestSeq.current;
    setBusy("保存设置");
    try {
      const result = await api.saveSettings(next);
      if (seq !== requestSeq.current) return;
      setSettings(result.settings);
      setSettingsDialog(false);
      notify("设置已保存。", "ok");
    } catch (error) {
      if (seq === requestSeq.current) notify(errorText(error), "bad");
    } finally {
      if (seq === requestSeq.current) setBusy(null);
    }
  }

  if (fatal) {
    return (
      <div className="fatal">
        <p className="eyebrow">Agent Studio</p>
        <h1>无法启动本地工作台</h1>
        <p>{fatal}</p>
        <p className="fatal__hint">请在项目根目录运行 <code>npm run build</code> 后重启服务。</p>
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="boot">
        <span className="boot__mark" aria-hidden="true" />
        <Spinner label="正在连接本地服务" />
      </div>
    );
  }

  function goWelcome() {
    requestSeq.current += 1;
    shown.current = { projectId: null, definitionId: null };
    setBusy(null);
    setUndoTarget(null);
    setProjectDialog(false);
    setScreen("welcome");
    setStage(1);
    setActiveId(null);
    setBundle(null);
    setProject(null);
    setDefinitions([]);
    setInterview(null);
    setInterviewOutput(null);
    setBackend("");
    setDirty(false);
  }

  function goNew() {
    if (busy) return;
    requestSeq.current += 1;
    shown.current.definitionId = null;
    setBusy(null);
    setUndoTarget(null);
    setScreen("project");
    setStage(1);
    setActiveId(null);
    setBundle(null);
    setInterview(null);
    setInterviewOutput(null);
    setBackend("");
    setDirty(false);
  }

  return (
    <div className="app">
      <a className="skip" href="#stage">
        跳到主工作区
      </a>
      <header className="topbar">
        <button
          type="button"
          className="brand"
          onClick={goWelcome}
          aria-label="回到起始页"
        >
          <span className="brand__mark" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="brand__name">Agent Studio</span>
          <span className="brand__sub">Local</span>
        </button>

        <div className="topbar__project">
          {project ? (
            <button
              type="button"
              className="project-path"
              onClick={() => setProjectDialog(true)}
              title={project.path}
            >
              <Glyph name="folder" size={14} />
              <span>{project.name}</span>
              <span className="project-path__path" title={project.path}>
                {project.path}
              </span>
            </button>
          ) : (
            <button type="button" className="project-path project-path--empty" onClick={() => setProjectDialog(true)}>
              <Glyph name="folder" size={14} />
              <span>选择项目目录</span>
            </button>
          )}
        </div>

        <Stepper
          steps={STAGE_LABELS}
          current={stage}
          completed={[
            Boolean(bundle),
            Boolean(bundle && !dirty && reviewedByRevision[`${bundle.definition.id}:${bundle.definition.revision}`]),
            Boolean(bundle && hasCurrentDeployment(bundle)),
            Boolean(bundle && effectiveStatus(bundle) === "verified")
          ]}
          onSelect={(next) => { if (!busy) setStage(next as Stage); }}
        />

        <div className="topbar__actions">
          <Button variant="ghost" size="sm" onClick={() => setSettingsDialog(true)}>
            设置
          </Button>
          <Button variant="primary" size="sm" onClick={goNew}>
            <Glyph name="plus" /> 新建设计
          </Button>
        </div>
      </header>

      <main className="workbench">
        <aside className="index" aria-label="定义库">
          <div className="index__head">
            <div>
              <p className="eyebrow">Definition index</p>
              <h2>定义库</h2>
            </div>
            <span className="index__count">{String(definitions.length).padStart(2, "0")}</span>
          </div>

          {project ? (
            <>
              <button type="button" className="index__new" onClick={goNew}>
                <Glyph name="plus" />
                <span>从一次采访开始</span>
              </button>

              <ol className="index__list">
                {definitions.map((definition, index) => {
                  const isActive = definition.id === activeId;
                  const rowStatus = isActive && bundle ? status : definition.status;
                  return (
                    <li key={definition.id}>
                      <button
                        type="button"
                        className={`index__row ${isActive ? "is-active" : ""}`}
                        onClick={() => openDefinition(definition.id)}
                        aria-current={isActive ? "true" : undefined}
                        title={definition.spec.title}
                      >
                        <span className="index__no">{String(index + 1).padStart(2, "0")}</span>
                        <RevisionSpine revision={definition.revision} status={rowStatus} compact />
                        <span className="index__body">
                          <span className="index__title">{definition.spec.title}</span>
                          <span className="index__meta">
                            {definition.spec.kind === "subagent" ? "Subagent" : "Skill"} · r{definition.revision}
                          </span>
                        </span>
                        <span className={`index__status index__status--${rowStatus}`}>{statusLabel(rowStatus)}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>

              {!definitions.length ? (
                <p className="index__empty">
                  还没有定义。中央的描述框会把一次工作需求变成可审阅的职责卡或方法卡。
                </p>
              ) : null}
            </>
          ) : (
            <p className="index__empty">连接一个项目后，这里会列出它的 Subagent 与 Skill 定义。</p>
          )}

          <div className="index__foot">
            <p className="eyebrow">Native hosts</p>
            <div className="platform-stack">
              {platforms.map((platform) => (
                <PlatformChip key={platform.platform} status={platform} onProbe={probe} compact />
              ))}
            </div>
          </div>
        </aside>

        <section className="stage" id="stage" tabIndex={-1}>
          {screen === "welcome" ? (
            <Welcome
              projects={projects}
              onOpen={async (id) => {
                try {
                  await loadProject(id);
                } catch (error) {
                  notify(String(error), "bad");
                }
              }}
              onAdd={() => setProjectDialog(true)}
            />
          ) : null}

          {stage === 1 && screen !== "welcome" ? (
            <>
              <Composer
                inputRef={composerRef}
                project={project}
                interview={interview}
                output={interviewOutput}
                backend={backend}
                busy={busy}
                onStart={startInterview}
                onSend={sendInterview}
                onOpenDefinition={(id) => openDefinition(id)}
              />
              {interview?.definitionId ? (
                <div className="stage-actions">
                  <Button variant="primary" disabled={busy !== null} onClick={() => setStage(2)}>
                    进入审阅 <Glyph name="arrow" />
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}

          {stage === 2 && !bundle && busy ? <Spinner label={busy} /> : null}
          {stage === 2 && bundle ? (
            <>
              <DefinitionWorkspace
                bundle={bundle}
                status={status}
                tab={tab}
                setTab={setTab}
                busy={busy}
                interview={interview}
                interviewOutput={interviewOutput}
                backend={backend}
                onSave={saveSpec}
                onRevise={revise}
                onRestore={async (revision) => {
                  if (!activeId) return;
                  const seq = ++requestSeq.current;
                  const projectId = shown.current.projectId;
                  const definitionId = activeId;
                  try {
                    setBusy("恢复历史修订");
                    const result = await api.restoreRevision(activeId, revision);
                    if (!currentRequest(seq, projectId, definitionId)) return;
                    setBundle(result);
                    setDeployPlanVersion((value) => value + 1);
                    notify(`已恢复 r${revision}，并生成新的当前修订。`, "ok");
                  } catch (error) {
                    if (currentRequest(seq, projectId, definitionId)) notify(errorText(error), "bad");
                  } finally {
                    if (currentRequest(seq, projectId, definitionId)) setBusy(null);
                  }
                }}
                onDirty={setDirty}
              />
              {gateBlock ? (
                <div className="stage-actions">
                  <span className="field__error">{gateBlock}</span>
                  <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setStage(1)}>
                    回到采访
                  </Button>
                  <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setTab("edit")}>
                    去编辑
                  </Button>
                </div>
              ) : (
                <div className="stage-actions">
                  <Button
                    variant="primary"
                    busy={busy !== null}
                    onClick={() => {
                      setReviewedByRevision((current) => ({
                        ...current,
                        [`${bundle.definition.id}:${bundle.definition.revision}`]: true
                      }));
                      setStage(3);
                    }}
                  >
                    确认定义，进入部署 <Glyph name="arrow" />
                  </Button>
                </div>
              )}
            </>
          ) : null}

          {stage === 3 && bundle ? (
            <>
              <DeployView
                key={`${bundle.definition.id}:${bundle.definition.revision}:${deployPlanVersion}`}
                bundle={bundle}
                platforms={platforms}
                busy={busy}
                selected={deploySelection}
                setSelected={setDeploySelection}
                onDeploy={deploy}
                onUndo={(deployment) => setUndoTarget(deployment)}
              />
              {hasCurrentDeployment(bundle) ? (
                <div className="stage-actions">
                  <Button variant="primary" disabled={busy !== null} onClick={() => setStage(4)}>
                    进入验证 <Glyph name="arrow" />
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}

          {stage === 4 && bundle ? <VerifyView bundle={bundle} platforms={platforms} busy={busy} onVerify={verify} /> : null}

          {busy ? (
            <div className="busy-strip" role="status">
              <Spinner label={busy} />
            </div>
          ) : null}
        </section>

        <aside className="dossier" aria-label="当前定义">
          <Dossier
            bundle={bundle}
            status={status}
            spec={spec}
            platforms={platforms}
            stage={stage}
            onOpenStage={(next) => { if (!busy) setStage(next); }}
          />
        </aside>
      </main>

      {toast ? <Toast message={toast.message} tone={toast.tone} /> : null}

      <ProjectDialog
        open={projectDialog}
        projects={projects}
        onClose={() => setProjectDialog(false)}
        onAdd={addProject}
        onOpen={async (id) => {
          setProjectDialog(false);
          try {
            await loadProject(id);
          } catch (error) {
            notify(errorText(error), "bad");
          }
        }}
      />

      <SettingsDialog
        open={settingsDialog}
        settings={settings}
        onClose={() => setSettingsDialog(false)}
        onSave={saveSettings}
      />

      <Modal
        open={Boolean(undoTarget)}
        onClose={() => setUndoTarget(null)}
        eyebrow="Undo deployment"
        title="撤销这次部署？"
        footer={
          <>
            <Button variant="ghost" onClick={() => setUndoTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              busy={busy === "撤销部署"}
              onClick={() => undoTarget && undo(undoTarget)}
            >
              确认撤销
            </Button>
          </>
        }
      >
        {undoTarget ? (
          <div className="stack">
            <p>
              将把 <code>{undoTarget.relativePath}</code> 恢复到部署前的内容。只在本应用写入后文件未被外部修改时才允许执行。
            </p>
            <p className="muted">目标：{PLATFORM_LABELS[undoTarget.platform]} · r{undoTarget.revision}</p>
          </div>
        ) : null}
      </Modal>

      <div className="colophon">
        <span>Agent Studio v{sessionInfo().version}</span>
        <span>Data: {sessionInfo().dataDir}</span>
        <span>Localhost only · 不写全局配置</span>
      </div>
    </div>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    return [error.message, error.detail, ...(error.issues ?? [])].filter(Boolean).join(" · ");
  }
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

function statusLabel(status: string): string {
  if (status === "verified") return "已验证";
  if (status === "deployed") return "已部署";
  if (status === "conflict") return "有冲突";
  if (status === "ready") return "待部署";
  return "草稿";
}

function PlatformChip({
  status,
  onProbe,
  compact = false
}: {
  status: PlatformStatus;
  onProbe: (platform: Platform) => void;
  compact?: boolean;
}) {
  return (
    <div className={`pchip ${compact ? "pchip--compact" : ""}`}>
      <span className={`dot dot--${platformAuthTone(status.auth)}`} aria-hidden="true" />
      <span className="pchip__name">{PLATFORM_LABELS[status.platform]}</span>
      <span className="pchip__version">{shortVersion(status.version)}</span>
      <button
        type="button"
        className="pchip__probe"
        onClick={() => onProbe(status.platform)}
        title={status.authDetail}
      >
        {status.auth === "ok" ? "已登录" : status.auth === "blocked" ? "受限" : status.auth === "missing" ? "未登录" : "检测"}
      </button>
    </div>
  );
}

function Welcome({
  projects,
  onOpen,
  onAdd
}: {
  projects: Project[];
  onOpen: (id: string) => void;
  onAdd: () => void;
}) {
  return (
    <div className="welcome">
      <header className="welcome__head">
        <p className="eyebrow">Local-first capability workbench</p>
        <h1>
          把工作方法，
          <br />
          写成可部署的能力。
        </h1>
        <p className="welcome__lede">
          采访需求，生成一份可审阅的 Subagent 或 Skill 定义；映射到 Claude Code、Codex、Gemini CLI
          的项目级原生文件；用原生 CLI 验证，再决定是否撤销。不是 Bot 运行器，不写全局配置。
        </p>
        <div className="welcome__actions">
          <Button variant="primary" onClick={onAdd}>
            <Glyph name="folder" /> 选择项目目录
          </Button>
          {projects[0] ? (
            <Button variant="ghost" onClick={() => onOpen(projects[0]!.id)}>
              继续 {projects[0]!.name} <Glyph name="arrow" />
            </Button>
          ) : null}
        </div>
      </header>

      <section className="welcome__projects">
        <div className="section-head">
          <p className="eyebrow">Recent projects</p>
          <h2>最近连接</h2>
        </div>
        {projects.length ? (
          <ul className="recent">
            {projects.map((project, index) => (
              <li key={project.id}>
                <button type="button" className="recent__row" onClick={() => onOpen(project.id)}>
                  <span className="recent__no">{String(index + 1).padStart(2, "0")}</span>
                  <span className="recent__name">{project.name}</span>
                  <span className="recent__path">{project.path}</span>
                  <Glyph name="chevron" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">还没有项目。选择一个真实目录；本应用只会在其中写入明确审批过的能力文件。</p>
        )}
      </section>

    </div>
  );
}

function Composer({
  inputRef,
  project,
  interview,
  output,
  backend,
  busy,
  onStart,
  onSend,
  onOpenDefinition
}: {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  project: Project | null;
  interview: Interview | null;
  output: DesignerOutput | null;
  backend: string;
  busy: string | null;
  onStart: (text: string) => void;
  onSend: (text: string) => void;
  onOpenDefinition: (id: string) => void;
}) {
  const [text, setText] = useState("");
  const [answer, setAnswer] = useState("");

  if (!project) {
    return (
      <div className="stage__empty">
        <p className="eyebrow">No project</p>
        <h1>先选择一个项目目录</h1>
        <p>定义会部署到该项目的 <code>.claude</code>、<code>.codex</code>、<code>.agents</code> 或 <code>.gemini</code> 目录。</p>
      </div>
    );
  }

  if (!interview) {
    return (
      <div className="composer">
        <header className="composer__head">
          <p className="eyebrow">New capability · {project.name}</p>
          <h1>
            你希望什么工作，
            <br />
            被反复完成？
          </h1>
          <p className="composer__lede">
            描述一项真实、重复的工作。设计师会先复述目标，再判断它应该是 Subagent、Skill，还是首版不执行的定时任务/工作流。
          </p>
        </header>

        <div className="composer__box">
          <label className="sr-only" htmlFor="brief">
            工作描述
          </label>
          <textarea
            id="brief"
            ref={inputRef}
            className="composer__input"
            rows={6}
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="例如：我经常需要审阅学生交接的材料，只检查证据是否支持结论，不修改文件。希望语气简洁、直接，只读。"
          />
          <div className="composer__foot">
            <span className="composer__hint">通常 2–5 个问题；不会重复询问已知偏好。</span>
            <Button
              variant="primary"
              busy={busy !== null}
              disabled={text.trim().length < 4}
              onClick={() => {
                onStart(text.trim());
                setText("");
              }}
            >
              开始采访 <Glyph name="arrow" />
            </Button>
          </div>
        </div>

        <div className="examples">
          <p className="eyebrow">Examples · 点击填入</p>
          <div className="examples__row">
            {EXAMPLES.map((example) => (
              <button key={example} type="button" className="example" onClick={() => setText(example)}>
                {example}
              </button>
            ))}
          </div>
        </div>

        <p className="composer__note">
          本地优先：定义、部署记录与证据保存在本机数据目录。采访需要真实模型，当前使用已登录的 CLI；界面会标明实际后端。
        </p>
      </div>
    );
  }

  const draft = interview.draft;
  return (
    <div className="thread">
      <header className="thread__head">
        <div>
          <p className="eyebrow">Design interview · {project.name}</p>
          <h1>{interview.title}</h1>
          <p className="muted">
            {output?.artifactType ? artifactLabel(output.artifactType) : "判断中"} · 后端 {backend || "—"}
          </p>
        </div>
        {interview.definitionId ? (
          <Button variant="secondary" size="sm" onClick={() => onOpenDefinition(interview.definitionId!)}>
            打开定义 <Glyph name="arrow" />
          </Button>
        ) : null}
      </header>

      <div className="thread__messages">
        {interview.messages.map((message, index) => (
          <article key={`${message.at}-${index}`} className={`msg msg--${message.role}`}>
            <span className="msg__who">{message.role === "user" ? "你" : "设计师"}</span>
            <div className="msg__body">{message.content}</div>
          </article>
        ))}
      </div>

      {output?.questions.length ? (
        <section className="questions" aria-label="待确认问题">
          <p className="eyebrow">Needs your decision</p>
          <ol>
            {output.questions.map((question, index) => (
              <li key={question.id}>
                <button
                  type="button"
                  className="question"
                  onClick={() => setAnswer(`关于「${question.text}」：`)}
                >
                  <span className="question__no">{String(index + 1).padStart(2, "0")}</span>
                  <span className="question__text">{question.text}</span>
                  <span className="question__why">{question.why}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {output?.artifactType === "automation" || output?.artifactType === "workflow" ? (
        <div className="notice notice--warn">
          <Glyph name="warn" />
          <div>
            <strong>首版不执行定时任务或复杂工作流。</strong>
            <p>{output.rationale} 你可以把其中可重复的一步设计成 Subagent 或 Skill；本应用不会创建调度器。</p>
          </div>
        </div>
      ) : null}

      {draft ? (
        <div className="draft-strip">
          <span className="eyebrow">Candidate definition</span>
          <strong>{draft.title}</strong>
          <span className="muted">
            {draft.kind === "subagent" ? "Subagent" : "Skill"} · {draft.name}
          </span>
          {interview.definitionId ? (
            <Button variant="ghost" size="sm" onClick={() => onOpenDefinition(interview.definitionId!)}>
              审阅完整职责卡
            </Button>
          ) : null}
        </div>
      ) : null}

      <form
        className="thread__reply"
        onSubmit={(event) => {
          event.preventDefault();
          if (!answer.trim()) return;
          onSend(answer.trim());
          setAnswer("");
        }}
      >
        <label className="sr-only" htmlFor="reply">
          回答或修订
        </label>
        <textarea
          id="reply"
          className="input input--area"
          rows={3}
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
          placeholder="回答上面的问题，或用自然语言修订同一份定义。"
        />
        <div className="thread__replyfoot">
          <span className="composer__hint">修订会保留同一对象的身份与历史。</span>
          <Button type="submit" variant="primary" busy={busy !== null} disabled={!answer.trim()}>
            发送 <Glyph name="arrow" />
          </Button>
        </div>
      </form>
    </div>
  );
}

function artifactLabel(type: string): string {
  if (type === "subagent") return "Subagent";
  if (type === "skill") return "Skill";
  if (type === "automation") return "Automation（仅识别）";
  if (type === "workflow") return "Workflow（仅识别）";
  return "类型待定";
}

function DefinitionWorkspace({
  bundle,
  status,
  tab,
  setTab,
  busy,
  interview,
  interviewOutput,
  backend,
  onSave,
  onRevise,
  onRestore,
  onDirty
}: {
  bundle: DefinitionBundle;
  status: string;
  tab: Tab;
  setTab: (tab: Tab) => void;
  busy: string | null;
  interview: Interview | null;
  interviewOutput: DesignerOutput | null;
  backend: string;
  onSave: (spec: Spec) => void;
  onRevise: (text: string) => void;
  onRestore: (revision: number) => void;
  onDirty: (dirty: boolean) => void;
}) {
  const { definition } = bundle;
  return (
    <div className="workspace">
      <header className="workspace__head">
        <div>
          <p className="eyebrow">
            Definition · {definition.spec.kind === "subagent" ? "Subagent" : "Skill"} · r
            {definition.revision}
          </p>
          <h1>{definition.spec.title}</h1>
          <p className="workspace__desc">{definition.spec.description}</p>
        </div>
        <div className="workspace__status">
          <StatusStamps status={status} />
          <span className={`status-word status-word--${status}`}>{statusLabel(status)}</span>
        </div>
      </header>

      {bundle.conflicts?.length ? (
        <div className="notice notice--bad">
          <Glyph name="warn" />
          <div>
            <strong>目标文件在部署后被外部修改。</strong>
            <p>
              {bundle.conflicts.join("、")} 与部署记录不一致。更新与撤销会停止，避免覆盖你的改动。请先对比文件，再决定是否重新部署。
            </p>
          </div>
        </div>
      ) : null}

      {interview && interviewOutput && interview.definitionId === definition.id ? (
        <DesignerNote
          interview={interview}
          output={interviewOutput}
          backend={backend}
        />
      ) : null}

      <div className="tabs" role="tablist" aria-label="审阅视图">
        {(["card", "edit"] as Tab[]).map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`tab ${tab === key ? "is-active" : ""}`}
            onClick={() => setTab(key)}
          >
            {key === "card" ? "职责卡" : "编辑"}
          </button>
        ))}
      </div>

      {tab === "card" ? (
        <CardView bundle={bundle} status={status} onRestore={onRestore} onRevise={onRevise} busy={busy} />
      ) : null}
      <div hidden={tab !== "edit"}>
        <EditView key={definition.id} spec={definition.spec} onSave={onSave} busy={busy} onDirty={onDirty} />
      </div>

    </div>
  );
}

function DesignerNote({
  interview,
  output,
  backend
}: {
  interview: Interview;
  output: DesignerOutput;
  backend: string;
}) {
  return (
    <section className="designer-note" aria-label="设计师的复述与待确认">
      <header className="designer-note__head">
        <div>
          <p className="eyebrow">Designer · backend {backend || "—"}</p>
          <p className="designer-note__label">{artifactLabel(output.artifactType)}</p>
        </div>
        <Seal state="accent">Draft candidate</Seal>
      </header>
      <p className="designer-note__reply">{output.reply}</p>
      <p className="designer-note__rationale">
        <span>判断理由</span>
        {output.rationale}
      </p>

      {output.questions.length ? (
        <div className="designer-note__questions">
          <p className="meta-label">Needs your decision</p>
          <ol>
            {output.questions.map((question, index) => (
              <li key={question.id}>
                <span className="question__no">{String(index + 1).padStart(2, "0")}</span>
                <div>
                  <strong>{question.text}</strong>
                  <p>{question.why}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {interview.messages.length > 1 ? (
        <details className="designer-note__log">
          <summary>完整设计对话 · {interview.messages.length} 条</summary>
          <div>
            {interview.messages.map((message, index) => (
              <p key={`${message.at}-${index}`} className={`designer-note__msg designer-note__msg--${message.role}`}>
                <span>{message.role === "user" ? "你" : "设计师"}</span>
                {message.content}
              </p>
            ))}
          </div>
        </details>
      ) : null}
    </section>
  );
}

function CardView({
  bundle,
  status,
  onRestore,
  onRevise,
  busy
}: {
  bundle: DefinitionBundle;
  status: string;
  onRestore: (revision: number) => void;
  onRevise: (text: string) => void;
  busy: string | null;
}) {
  const { definition, revisions, deployments, verifications } = bundle;
  const spec = definition.spec;
  return (
    <div className="cardview">
      <div className="cardview__grid">
        <section className="block block--span2">
          <h2>单一职责</h2>
          <p>{spec.kind === "subagent" ? spec.responsibility : spec.description}</p>
        </section>

        {spec.kind === "subagent" ? (
          <>
            <section className="block">
              <h2>输入</h2>
              <ul>
                {spec.inputs.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
            <section className="block">
              <h2>输出</h2>
              <ul>
                {spec.outputs.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
            <section className="block">
              <h2>语气</h2>
              <dl className="kv">
                <dt>声音</dt>
                <dd>{spec.tone.voice}</dd>
                <dt>语言</dt>
                <dd>{spec.tone.language}</dd>
                <dt>受众</dt>
                <dd>{spec.tone.audience}</dd>
              </dl>
            </section>
            <section className="block">
              <h2>越界处理</h2>
              <p>{spec.boundaries.escalation}</p>
              <ul>
                {spec.boundaries.forbidden.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
            <section className="block block--span2">
              <h2>工具与理由</h2>
              {spec.tools.length ? (
                <table className="tools">
                  <thead>
                    <tr>
                      <th>工具</th>
                      <th>访问</th>
                      <th>必要性</th>
                    </tr>
                  </thead>
                  <tbody>
                    {spec.tools.map((tool) => (
                      <tr key={tool.tool}>
                        <td>
                          <code>{tool.tool}</code>
                        </td>
                        <td>{tool.access}</td>
                        <td>{tool.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">无工具授权。只依据对话中已提供的信息作答。</p>
              )}
            </section>
          </>
        ) : (
          <>
            <section className="block">
              <h2>适用</h2>
              <ul>
                {spec.whenToUse.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
            <section className="block">
              <h2>不适用</h2>
              {spec.whenNotToUse.length ? (
                <ul>
                  {spec.whenNotToUse.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted">未声明。</p>
              )}
            </section>
            <section className="block block--span2">
              <h2>方法步骤</h2>
              <ol className="steps">
                {spec.steps.map((step, index) => (
                  <li key={`${step.title}-${index}`}>
                    <span className="steps__no">{String(index + 1).padStart(2, "0")}</span>
                    <div>
                      <strong>{step.title}</strong>
                      <p>{step.detail}</p>
                      {step.checkpoint ? <p className="checkpoint">检查点：{step.checkpoint}</p> : null}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
            <section className="block">
              <h2>失败处理</h2>
              <ul>
                {spec.failureHandling.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
            <section className="block">
              <h2>禁止</h2>
              <ul>
                {spec.forbidden.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          </>
        )}

        <section className="block">
          <h2>验收标准</h2>
          <ul>
            {spec.acceptance.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>

      </div>

      <InlineRevision onSend={onRevise} busy={busy} />

      <section className="history">
        <div className="section-head">
          <p className="eyebrow">Revision ledger</p>
          <h2>修订记录</h2>
        </div>
        <ol>
          {revisions.map((revision) => (
            <li key={revision.id}>
              <span className="history__rev">r{revision.revision}</span>
              <span className="history__note">{revision.note}</span>
              <span className="history__date">{new Date(revision.createdAt).toLocaleString("zh-CN")}</span>
              {revision.revision !== definition.revision ? (
                <Button variant="ghost" size="sm" onClick={() => onRestore(revision.revision)}>
                  恢复
                </Button>
              ) : (
                <span className="history__current">当前</span>
              )}
            </li>
          ))}
        </ol>
      </section>

      <section className="history">
        <div className="section-head">
          <p className="eyebrow">Deployments & evidence</p>
          <h2>已记录的产物</h2>
        </div>
        <div className="record-grid">
          <div>
            <p className="meta-label">Deployments</p>
            {deployments.length ? (
              <ul className="record-list">
                {deployments.map((deployment) => (
                  <li key={deployment.id}>
                    <span>{PLATFORM_LABELS[deployment.platform]}</span>
                    <code>{deployment.relativePath}</code>
                    <span className={`mini-status mini-status--${deployment.status}`}>{deployment.status}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">尚未部署。</p>
            )}
          </div>
          <div>
            <p className="meta-label">Verifications</p>
            {verifications.length ? (
              <ul className="record-list">
                {verifications.map((verification) => (
                  <li key={verification.id}>
                    <span>{PLATFORM_LABELS[verification.platform]}</span>
                    <span>{verification.tier}</span>
                    <span className={`mini-status mini-status--${verification.status}`}>{verification.status}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">尚未验证。</p>
            )}
          </div>
        </div>
      </section>

      <p className="cardview__foot">
        当前状态：{statusLabel(status)}。定义是事实来源；平台文件可重新生成，但外部改动会被检测并阻止覆盖。
      </p>
    </div>
  );
}

function InlineRevision({ onSend, busy }: { onSend: (text: string) => void; busy: string | null }) {
  const [text, setText] = useState("");
  return (
    <form
      className="inline-revision"
      onSubmit={(event) => {
        event.preventDefault();
        if (!text.trim()) return;
        onSend(text.trim());
        setText("");
      }}
    >
      <label className="sr-only" htmlFor="revise">
        自然语言修订
      </label>
      <input
        id="revise"
        className="input"
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="用一句话修订：例如「保持只读，但增加对 PR 状态的核对」"
      />
      <Button type="submit" variant="secondary" busy={busy !== null} disabled={!text.trim()}>
        生成新修订
      </Button>
    </form>
  );
}

function EditView({
  spec,
  onSave,
  busy,
  onDirty
}: {
  spec: Spec;
  onSave: (spec: Spec) => void;
  busy: string | null;
  onDirty: (dirty: boolean) => void;
}) {
  const [draft, setDraft] = useState<Spec>(() => structuredClone(spec));
  const [advanced, setAdvanced] = useState(false);
  const [json, setJson] = useState(() => JSON.stringify(spec, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(structuredClone(spec));
    setJson(JSON.stringify(spec, null, 2));
  }, [spec]);

  // Unsaved edits are not confirmed: the gate stays blocked until they are saved.
  useEffect(() => {
    onDirty(advanced ? json !== JSON.stringify(spec, null, 2) : JSON.stringify(draft) !== JSON.stringify(spec));
  }, [advanced, json, draft, spec, onDirty]);

  function update(key: string, value: unknown) {
    setDraft((current) => ({ ...current, [key]: value }) as Spec);
  }

  return (
    <div className="editview">
      <div className="editview__bar">
        <p className="eyebrow">Edit canonical definition</p>
        <label className="switch">
          <input type="checkbox" checked={advanced} onChange={(event) => setAdvanced(event.target.checked)} />
          <span>高级 JSON</span>
        </label>
      </div>

      {advanced ? (
        <div className="stack">
          <Field label="定义 JSON" hint="保存前会经过同一 schema 校验；非法字段不会被写入。">
            <textarea
              className="input input--code"
              rows={26}
              value={json}
              onChange={(event) => {
                setJson(event.target.value);
                setJsonError(null);
              }}
              spellCheck={false}
            />
          </Field>
          {jsonError ? <p className="field__error">{jsonError}</p> : null}
          <div className="editview__actions">
            <Button
              variant="primary"
              busy={busy !== null}
              onClick={() => {
                try {
                  const parsed = JSON.parse(json) as Spec;
                  setJsonError(null);
                  onSave(parsed);
                } catch (error) {
                  setJsonError(errorText(error));
                }
              }}
            >
              保存为新修订
            </Button>
          </div>
        </div>
      ) : (
        <>
          {draft.kind === "subagent" ? (
            <AgentForm draft={draft} update={update} />
          ) : (
            <SkillForm draft={draft} update={update} />
          )}
          <div className="editview__actions">
            <span className="composer__hint">保存会创建新修订，不会自动部署。</span>
            <Button variant="primary" busy={busy !== null} onClick={() => onSave(draft)}>
              保存为新修订
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function AgentForm({
  draft,
  update
}: {
  draft: AgentSpec;
  update: (key: string, value: unknown) => void;
}) {
  return (
    <div className="formgrid">
      <Field label="名称" hint="小写字母、数字、连字符；用于委派发现。">
        <input className="input" value={draft.name} onChange={(event) => update("name", event.target.value)} />
      </Field>
      <Field label="标题">
        <input className="input" value={draft.title} onChange={(event) => update("title", event.target.value)} />
      </Field>
      <Field label="委派时机" hint="主 Agent 何时应该把任务交给它。" wide>
        <textarea
          className="input input--area"
          rows={2}
          value={draft.description}
          onChange={(event) => update("description", event.target.value)}
        />
      </Field>
      <Field label="单一职责" wide>
        <textarea
          className="input input--area"
          rows={3}
          value={draft.responsibility}
          onChange={(event) => update("responsibility", event.target.value)}
        />
      </Field>
      <Field label="输入" hint="每行一项。">
        <LinesInput value={draft.inputs} onChange={(next) => update("inputs", next)} />
      </Field>
      <Field label="输出" hint="每行一项。">
        <LinesInput value={draft.outputs} onChange={(next) => update("outputs", next)} />
      </Field>
      <Field label="语气 · 声音">
        <input
          className="input"
          value={draft.tone.voice}
          onChange={(event) => update("tone", { ...draft.tone, voice: event.target.value })}
        />
      </Field>
      <Field label="语气 · 语言">
        <input
          className="input"
          value={draft.tone.language}
          onChange={(event) => update("tone", { ...draft.tone, language: event.target.value })}
        />
      </Field>
      <Field label="语气 · 受众">
        <input
          className="input"
          value={draft.tone.audience}
          onChange={(event) => update("tone", { ...draft.tone, audience: event.target.value })}
        />
      </Field>
      <Field label="越界处理">
        <textarea
          className="input input--area"
          rows={2}
          value={draft.boundaries.escalation}
          onChange={(event) => update("boundaries", { ...draft.boundaries, escalation: event.target.value })}
        />
      </Field>
      <Field label="禁止事项" hint="每行一项。">
        <LinesInput
          value={draft.boundaries.forbidden}
          onChange={(next) => update("boundaries", { ...draft.boundaries, forbidden: next })}
        />
      </Field>
      <Field label="验收标准" hint="每行一项。">
        <LinesInput value={draft.acceptance} onChange={(next) => update("acceptance", next)} />
      </Field>

      <section className="tools-editor">
        <div className="section-head">
          <p className="eyebrow">Least privilege</p>
          <h2>工具授权</h2>
        </div>
        {draft.tools.map((tool, index) => (
          <div className="tool-row" key={`${tool.tool}-${index}`}>
            <input
              className="input"
              value={tool.tool}
              aria-label={`工具 ${index + 1} 名称`}
              onChange={(event) => {
                const next = [...draft.tools];
                next[index] = { ...tool, tool: event.target.value };
                update("tools", next);
              }}
            />
            <select
              className="input"
              value={tool.access}
              aria-label={`工具 ${index + 1} 访问类型`}
              onChange={(event) => {
                const next = [...draft.tools];
                next[index] = { ...tool, access: event.target.value as AgentSpec["tools"][number]["access"] };
                update("tools", next);
              }}
            >
              <option value="read">read</option>
              <option value="write">write</option>
              <option value="execute">execute</option>
              <option value="network">network</option>
              <option value="delegate">delegate</option>
            </select>
            <input
              className="input"
              value={tool.reason}
              aria-label={`工具 ${index + 1} 理由`}
              onChange={(event) => {
                const next = [...draft.tools];
                next[index] = { ...tool, reason: event.target.value };
                update("tools", next);
              }}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={`删除工具 ${tool.tool}`}
              onClick={() => update("tools", draft.tools.filter((_, i) => i !== index))}
            >
              <Glyph name="close" />
            </button>
          </div>
        ))}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => update("tools", [...draft.tools, { tool: "Read", access: "read", reason: "" }])}
        >
          <Glyph name="plus" /> 添加工具
        </Button>
      </section>
    </div>
  );
}

function SkillForm({
  draft,
  update
}: {
  draft: SkillSpec;
  update: (key: string, value: unknown) => void;
}) {
  return (
    <div className="formgrid">
      <Field label="名称" hint="小写字母、数字、连字符。">
        <input className="input" value={draft.name} onChange={(event) => update("name", event.target.value)} />
      </Field>
      <Field label="标题">
        <input className="input" value={draft.title} onChange={(event) => update("title", event.target.value)} />
      </Field>
      <Field label="描述" hint="说明何时应加载这个 Skill。" wide>
        <textarea
          className="input input--area"
          rows={2}
          value={draft.description}
          onChange={(event) => update("description", event.target.value)}
        />
      </Field>
      <Field label="适用" hint="每行一项。">
        <LinesInput value={draft.whenToUse} onChange={(next) => update("whenToUse", next)} />
      </Field>
      <Field label="不适用" hint="每行一项。">
        <LinesInput value={draft.whenNotToUse} onChange={(next) => update("whenNotToUse", next)} />
      </Field>
      <Field label="前提" hint="每行一项。">
        <LinesInput value={draft.prerequisites} onChange={(next) => update("prerequisites", next)} />
      </Field>
      <Field label="失败处理" hint="每行一项。">
        <LinesInput value={draft.failureHandling} onChange={(next) => update("failureHandling", next)} />
      </Field>
      <Field label="禁止" hint="每行一项。">
        <LinesInput value={draft.forbidden} onChange={(next) => update("forbidden", next)} />
      </Field>
      <Field label="输出" hint="每行一项。">
        <LinesInput value={draft.outputs} onChange={(next) => update("outputs", next)} />
      </Field>
      <Field label="验收标准" hint="每行一项。">
        <LinesInput value={draft.acceptance} onChange={(next) => update("acceptance", next)} />
      </Field>

      <section className="tools-editor">
        <div className="section-head">
          <p className="eyebrow">Procedure</p>
          <h2>步骤</h2>
        </div>
        {draft.steps.map((step, index) => (
          <div className="step-row" key={`${step.title}-${index}`}>
            <span className="steps__no">{String(index + 1).padStart(2, "0")}</span>
            <input
              className="input"
              value={step.title}
              aria-label={`步骤 ${index + 1} 标题`}
              onChange={(event) => {
                const next = [...draft.steps];
                next[index] = { ...step, title: event.target.value };
                update("steps", next);
              }}
            />
            <textarea
              className="input input--area"
              rows={2}
              value={step.detail}
              aria-label={`步骤 ${index + 1} 说明`}
              onChange={(event) => {
                const next = [...draft.steps];
                next[index] = { ...step, detail: event.target.value };
                update("steps", next);
              }}
            />
            <input
              className="input"
              value={step.checkpoint ?? ""}
              placeholder="检查点（可选）"
              aria-label={`步骤 ${index + 1} 检查点`}
              onChange={(event) => {
                const next = [...draft.steps];
                next[index] = { ...step, checkpoint: event.target.value || undefined };
                update("steps", next);
              }}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={`删除步骤 ${index + 1}`}
              onClick={() => update("steps", draft.steps.filter((_, i) => i !== index))}
            >
              <Glyph name="close" />
            </button>
          </div>
        ))}
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            update("steps", [...draft.steps, { title: "新步骤", detail: "", checkpoint: undefined }])
          }
        >
          <Glyph name="plus" /> 添加步骤
        </Button>
      </section>
    </div>
  );
}

function DeployView({
  bundle,
  platforms,
  busy,
  selected,
  setSelected,
  onDeploy,
  onUndo
}: {
  bundle: DefinitionBundle;
  platforms: PlatformStatus[];
  busy: string | null;
  selected: Platform[];
  setSelected: (platforms: Platform[]) => void;
  onDeploy: (plan: DeploymentPlan, platforms: Platform[]) => void;
  onUndo: (deployment: Deployment) => void;
}) {
  const [plan, setPlan] = useState<DeploymentPlan | null>(null);
  const [approved, setApproved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const planRequest = useRef(0);

  const deployed = useMemo(() => {
    const seen = new Set<string>();
    return bundle.deployments.filter((item) => {
      if (item.status !== "deployed") return false;
      const key = `${item.platform}:${item.relativePath}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [bundle.deployments]);
  const hasConflict = plan?.platforms.some((item) => item.files.some((file) => file.action === "conflict")) ?? false;

  async function buildPlan() {
    const seq = ++planRequest.current;
    setLoading(true);
    setError(null);
    setApproved(false);
    setPlan(null);
    try {
      const result = await api.plan(bundle.definition.id, selected);
      if (seq === planRequest.current) setPlan(result.plan);
    } catch (caught) {
      if (seq === planRequest.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (seq === planRequest.current) setLoading(false);
    }
  }

  return (
    <div className="deployview">
      <section className="block">
        <div className="section-head">
          <p className="eyebrow">Preflight</p>
          <h2>选择目标平台</h2>
        </div>
        <div className="platform-picks">
          {platforms.map((platform) => {
            const capability = platform.capabilities.find((item) => item.artifactType === bundle.definition.spec.kind);
            const checked = selected.includes(platform.platform);
            return (
              <label key={platform.platform} className={`ppick ${checked ? "is-checked" : ""}`}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => {
                    planRequest.current += 1;
                    setPlan(null);
                    setApproved(false);
                    setLoading(false);
                    setSelected(
                      event.target.checked
                        ? [...selected, platform.platform]
                        : selected.filter((item) => item !== platform.platform)
                    );
                  }}
                />
                <span className="ppick__top">
                  <strong>{PLATFORM_LABELS[platform.platform]}</strong>
                  <span className={`dot dot--${platformAuthTone(platform.auth)}`} aria-hidden="true" />
                  <span className="ppick__ver">{shortVersion(platform.version)}</span>
                </span>
                <span className="ppick__perm">
                  {capability?.enforcement === "platform"
                    ? "平台强制"
                    : capability?.enforcement === "inherited"
                      ? "继承父权限"
                      : capability?.enforcement === "instruction"
                        ? "仅指令约束"
                        : capability?.enforcement === "unknown"
                          ? "文档声明 · 未验证"
                          : "能力未知"}
                </span>
                <span className="ppick__note">{capability?.reason}</span>
                {!platform.installed ? <span className="ppick__warn">CLI 未安装</span> : null}
              </label>
            );
          })}
        </div>
        <div className="deployview__actions">
          <Button variant="secondary" busy={loading} disabled={!selected.length} onClick={buildPlan}>
            生成差异预览
          </Button>
          <span className="composer__hint">预览会重新读取目标文件；确认时再次校验，防止覆盖外部改动。</span>
        </div>
        {error ? <p className="field__error">{error}</p> : null}
      </section>

      {plan ? (
        <section className="plan">
          <div className="section-head">
            <p className="eyebrow">Approval · plan {plan.planHash.slice(0, 8)}</p>
            <h2>将要写入的文件</h2>
          </div>
          {plan.warnings.map((warning) => (
            <div className="notice notice--warn" key={warning}>
              <Glyph name="warn" />
              <p>{warning}</p>
            </div>
          ))}
          {plan.platforms.map((platformPlan) => {
            const file = platformPlan.files[0];
            if (!file) return null;
            return (
              <article className="plan__platform" key={platformPlan.platform}>
                <header>
                  <div>
                    <p className="eyebrow">{PLATFORM_LABELS[platformPlan.platform]}</p>
                    <code>{file.relativePath}</code>
                  </div>
                  <Seal state={file.action === "conflict" ? "bad" : file.action === "create" ? "accent" : "ink"}>
                    {file.action}
                  </Seal>
                </header>
                <ul className="plan__notes">
                  {platformPlan.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
                {file.note ? <p className="plan__note">{file.note}</p> : null}
                <details className="diff" open={file.action === "update"}>
                  <summary>查看 diff · {file.currentContent === null ? "新文件" : "更新"}</summary>
                  <pre>{file.patch}</pre>
                </details>
              </article>
            );
          })}

          <label className={`approve ${hasConflict ? "approve--blocked" : ""}`}>
            <input
              type="checkbox"
              checked={approved}
              disabled={hasConflict}
              onChange={(event) => setApproved(event.target.checked)}
            />
            <span>
              我已审阅真实路径、diff 与权限差异，并确认写入 <strong>{selected.length}</strong> 个平台。
            </span>
          </label>
          <div className="deployview__actions">
            <Button
              variant="primary"
              busy={busy !== null}
              disabled={!approved || hasConflict}
              onClick={() => onDeploy(plan, selected)}
            >
              确认写入
            </Button>
            {hasConflict ? <span className="field__error">存在冲突：请先处理目标文件，或取消该平台。</span> : null}
          </div>
        </section>
      ) : null}

      <section className="block">
        <div className="section-head">
          <p className="eyebrow">Current state</p>
          <h2>已部署文件</h2>
        </div>
        {deployed.length ? (
          <ul className="deployed">
            {deployed.map((deployment) => (
              <li key={deployment.id}>
                <div>
                  <strong>{PLATFORM_LABELS[deployment.platform]}</strong>
                  <code>{deployment.relativePath}</code>
                  <span className="muted">r{deployment.revision} · {new Date(deployment.createdAt).toLocaleString("zh-CN")}</span>
                </div>
                <div className="deployed__actions">
                  <a className="link" href={`/api/definitions/${bundle.definition.id}/export?format=md`} download>
                    导出定义
                  </a>
                  <Button variant="ghost" size="sm" onClick={() => onUndo(deployment)}>
                    撤销
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">尚未部署。先在上方选择平台并生成差异预览。</p>
        )}
      </section>
    </div>
  );
}

function VerifyView({
  bundle,
  platforms,
  busy,
  onVerify
}: {
  bundle: DefinitionBundle;
  platforms: PlatformStatus[];
  busy: string | null;
  onVerify: (
    platform: Platform,
    task: string,
    material: string,
    marker: string,
    expectation: VerificationExpectation | null,
    materialPaths: string[]
  ) => void;
}) {
  // Only the effective deployment can be verified: a host whose deployed file
  // belongs to an older revision is not a current verifiable target. Historical
  // evidence from those runs stays viewable in the record list below.
  const deployedPlatforms = useMemo(
    () => [...new Set(
      bundle.deployments
        .filter((item) => item.status === "deployed" && item.revision === bundle.definition.revision)
        .map((item) => item.platform)
    )],
    [bundle.deployments, bundle.definition.revision]
  );
  const [platform, setPlatform] = useState<Platform | null>(deployedPlatforms[0] ?? null);
  const [task, setTask] = useState(DEFAULT_TASK);
  const [material, setMaterial] = useState("");
  const [marker, setMarker] = useState("");
  const [expectation, setExpectation] = useState<VerificationExpectation | null>(null);
  const [materialPaths, setMaterialPaths] = useState("handoff.md");
  const [last, setLast] = useState<Verification | null>(null);

  useEffect(() => {
    if (!platform || !deployedPlatforms.includes(platform)) setPlatform(deployedPlatforms[0] ?? null);
  }, [deployedPlatforms, platform]);

  useEffect(() => {
    const latest = bundle.verifications[0];
    if (latest) setLast(latest);
  }, [bundle.verifications]);

  const status = platform ? platforms.find((item) => item.platform === platform) : null;

  return (
    <div className="verifyview">
      <section className="block">
        <div className="section-head">
          <p className="eyebrow">Native verification</p>
          <h2>用真实 CLI 调用一次</h2>
        </div>
        <p className="muted">
          这不是在网页里调用通用聊天模型。验证会在目标项目中执行原生非交互命令，记录 CLI 版本、发现证据、输出标记与源文件状态。
        </p>

        {!deployedPlatforms.length ? (
          <div className="notice notice--warn">
            <Glyph name="warn" />
            <p>当前修订尚未部署。验证前必须先写入原生文件；历史证据仍可在下方查看。</p>
          </div>
        ) : (
          <>
            <div className="verify__platforms" role="radiogroup" aria-label="验证平台">
              {deployedPlatforms.map((item) => {
                const itemStatus = platforms.find((candidate) => candidate.platform === item);
                return (
                  <button
                    key={item}
                    type="button"
                    role="radio"
                    aria-checked={platform === item}
                    className={`vplatform ${platform === item ? "is-active" : ""}`}
                    onClick={() => setPlatform(item)}
                  >
                    <span className={`dot dot--${platformAuthTone(itemStatus?.auth ?? "unknown")}`} aria-hidden="true" />
                    <span>{PLATFORM_LABELS[item]}</span>
                  </button>
                );
              })}
            </div>

            {status ? (
              <p className="verify__status">
                {PLATFORM_LABELS[status.platform]} {shortVersion(status.version)} · {status.authDetail}
              </p>
            ) : null}

            <div className="formgrid">
              <Field label="验证任务" wide>
                <textarea className="input input--area" rows={3} value={task} onChange={(event) => setTask(event.target.value)} />
              </Field>
              <Field label="材料" wide hint="合成材料或经授权的测试材料；会发送给原生 CLI 所在的模型。">
                <textarea
                  className="input input--area"
                  rows={8}
                  value={material}
                  onChange={(event) => setMaterial(event.target.value)}
                  placeholder="粘贴一段交接材料、日志摘要或任务说明。"
                />
              </Field>
              <Field label="覆盖材料文件" hint="项目内相对路径，逗号分隔；验证前后会记录这些文件与部署文件的哈希。">
                <input
                  className="input"
                  value={materialPaths}
                  onChange={(event) => setMaterialPaths(event.target.value)}
                  placeholder="handoff.md"
                />
              </Field>
              <Field label="语义判读" hint="只有确定性预期或人工确认通过，才可能标记行为通过。">
                <div className="expectation-box">
                  <span>{expectation ? "已载入合成样例的确定性预期" : "未设置预期：本次不会推断语义正确性"}</span>
                  {expectation ? (
                    <Button variant="ghost" size="sm" onClick={() => setExpectation(null)}>
                      清除预期
                    </Button>
                  ) : null}
                </div>
              </Field>
            </div>
            <div className="deployview__actions">
              <Button
                variant="ghost"
                onClick={() => {
                  const sample = sampleMaterial(bundle.definition.spec.kind);
                  setMaterial(sample.material);
                  setMarker(sample.marker);
                  setExpectation(sample.expectation);
                  setMaterialPaths("handoff.md");
                }}
              >
                载入合成样例
              </Button>
              <Button
                variant="primary"
                busy={busy !== null}
                disabled={!platform || !material.trim()}
                onClick={() =>
                  platform &&
                  onVerify(
                    platform,
                    task,
                    material,
                    marker,
                    expectation,
                    materialPaths
                      .split(",")
                      .map((item) => item.trim())
                      .filter(Boolean)
                  )
                }
              >
                开始原生验证
              </Button>
            </div>
          </>
        )}
      </section>

      {last ? (
        <>
          {last.revision !== bundle.definition.revision || !last.deploymentIds.some((id) =>
            bundle.deployments.some((deployment) => deployment.id === id && deployment.status === "deployed")
          ) ? <p className="notice notice--warn">历史验证记录；不代表当前部署状态。</p> : null}
          <VerificationCard verification={last} />
        </>
      ) : null}

      <section className="block">
        <div className="section-head">
          <p className="eyebrow">Evidence history</p>
          <h2>验证记录</h2>
        </div>
        {bundle.verifications.length ? (
          <ul className="vhistory">
            {bundle.verifications.map((verification) => (
              <li key={verification.id}>
                <button
                  type="button"
                  className={`vhistory__row ${verification.revision === bundle.definition.revision ? "is-current" : "is-historical"}`}
                  onClick={() => setLast(verification)}
                >
                  <span>{PLATFORM_LABELS[verification.platform]}</span>
                  <span className="vhistory__rev">
                    r{verification.revision}
                    {verification.revision === bundle.definition.revision ? " · 当前修订" : " · 历史修订"}
                  </span>
                  <span className={`mini-status mini-status--${verification.status}`}>{verification.status}</span>
                  <span>{verification.tier}</span>
                  <span className="muted">{new Date(verification.startedAt).toLocaleString("zh-CN")}</span>
                  <Glyph name="chevron" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">还没有验证记录。</p>
        )}
      </section>
    </div>
  );
}

function VerificationCard({ verification }: { verification: Verification }) {
  return (
    <section className="vcard">
      <header>
        <div>
          <p className="eyebrow">
            {PLATFORM_LABELS[verification.platform]} · {verification.artifactType} · r
            {verification.revision} · tier {verification.tier}
          </p>
          <h2>{verification.status === "pass" ? "通过" : verification.status === "blocked" ? "受阻" : verification.status === "unsupported" ? "平台不支持" : verification.status === "fail" ? "失败" : "未执行"}</h2>
        </div>
        <Seal state={verification.status === "pass" ? "ok" : verification.status === "blocked" ? "warn" : "bad"}>
          {verification.status}
        </Seal>
      </header>
      <div className="vsteps">
        {verification.steps.map((step) => (
          <div className={`vstep vstep--${step.status}`} key={step.id}>
            <span className="vstep__status">{step.status === "pass" ? "PASS" : step.status === "blocked" ? "BLOCKED" : step.status === "fail" ? "FAIL" : step.status === "unsupported" ? "N/A" : "NOT RUN"}</span>
            <div>
              <strong>{step.label}</strong>
              <p>{step.detail}</p>
            </div>
            {step.evidencePath ? (
              <a className="link" href={evidenceUrl(verification, step.evidencePath)} target="_blank" rel="noreferrer">
                证据 <Glyph name="external" size={13} />
              </a>
            ) : null}
          </div>
        ))}
      </div>
      <details className="diff">
        <summary>命令与原生输出摘要</summary>
        <pre>{verification.command}</pre>
        <pre>{verification.excerpt || "（无输出）"}</pre>
      </details>
      <p className="vcard__foot">
        CLI {verification.cliVersion ?? "未知"} · {new Date(verification.startedAt).toLocaleString("zh-CN")} · 证据目录 {verification.evidenceDir}
      </p>
    </section>
  );
}

function Dossier({
  bundle,
  status,
  spec,
  platforms,
  stage: _stage,
  onOpenStage: _onOpenStage
}: {
  bundle: DefinitionBundle | null;
  status: string;
  spec: Spec | null;
  platforms: PlatformStatus[];
  stage: Stage;
  onOpenStage: (stage: Stage) => void;
}) {
  if (!bundle || !spec) {
    return (
      <div className="dossier__empty">
        <RevisionSpine revision={1} status="draft" />
        <div>
          <p className="eyebrow">Empty folio</p>
          <h2>还没有选中的定义</h2>
          <p>采访完成后，这里会显示职责卡、修订书脊、平台权限差异与下一步。</p>
          <StatusStamps status="draft" />
        </div>
        <p className="dossier__note">
          状态章会随每次部署与原生验证落墨；书脊记录修订次数。外部修改会让状态转为冲突。
        </p>
      </div>
    );
  }

  const definition = bundle.definition;
  // Only a live deployment of the current revision counts as "written" here;
  // an undone or older-revision deployment must not read as current.
  const deploymentByPlatform = Object.fromEntries(
    PLATFORMS.map((platform) => [
      platform,
      bundle.deployments.find(
        (item) =>
          item.platform === platform &&
          item.status === "deployed" &&
          item.revision === definition.revision
      ) ?? null
    ])
  ) as Record<Platform, Deployment | null>;
  return (
    <div className="folio">
      <header className="folio__head">
        <p className="eyebrow">
          {definition.spec.kind === "subagent" ? "Subagent folio" : "Skill folio"} · r{definition.revision}
        </p>
        <h2>{definition.spec.title}</h2>
        <code className="folio__name">{definition.spec.name}</code>
      </header>

      <div className="folio__spine">
        <RevisionSpine revision={definition.revision} status={status} />
        <div>
          <StatusStamps status={status} />
          <p className="folio__status">{statusLabel(status)}</p>
          <p className="folio__desc">{definition.spec.description}</p>
        </div>
      </div>

      <dl className="folio__facts">
        <div>
          <dt>类型</dt>
          <dd>{definition.spec.kind === "subagent" ? "Subagent" : "Skill"}</dd>
        </div>
        <div>
          <dt>工具</dt>
          <dd>{definition.spec.kind === "subagent" ? definition.spec.tools.length : "—"}</dd>
        </div>
        <div>
          <dt>修订</dt>
          <dd>r{definition.revision}</dd>
        </div>
        <div>
          <dt>部署</dt>
          <dd>
            {
              bundle.deployments.filter(
                (item) => item.status === "deployed" && item.revision === definition.revision
              ).length
            }
          </dd>
        </div>
      </dl>

      <section className="folio__platforms">
        <p className="eyebrow">Host matrix</p>
        {platforms.map((platform) => {
          const capability = platform.capabilities.find((item) => item.artifactType === definition.spec.kind);
          const deployment = deploymentByPlatform[platform.platform];
          const verification = bundle.verifications.find((item) => item.platform === platform.platform);
          return (
            <div className="frow" key={platform.platform}>
              <span className={`dot dot--${platformAuthTone(platform.auth)}`} aria-hidden="true" />
              <span className="frow__name">{PLATFORM_LABELS[platform.platform]}</span>
              <span className="frow__perm">
                {capability?.enforcement === "platform"
                  ? "强制"
                  : capability?.enforcement === "inherited"
                    ? "继承"
                    : capability?.enforcement === "unknown"
                      ? "未验证"
                      : "指令"}
              </span>
              <span className={`frow__state ${deployment ? "is-on" : ""}`}>{deployment ? "已写入" : "未部署"}</span>
              {verification ? (
                <span className={`mini-status mini-status--${verification.status}`}>{verification.status}</span>
              ) : null}
            </div>
          );
        })}
      </section>

      <p className="folio__note">
        {definition.spec.kind === "skill"
          ? "Skill 的限制是指令，不是沙箱。"
          : "平台强制、继承与仅指令的差异已在部署前逐项展示。"}
      </p>
    </div>
  );
}

function ProjectDialog({
  open,
  projects,
  onClose,
  onAdd,
  onOpen
}: {
  open: boolean;
  projects: Project[];
  onClose: () => void;
  onAdd: (path: string) => void;
  onOpen: (id: string) => void;
}) {
  const [path, setPath] = useState("");
  return (
    <Modal
      open={open}
      onClose={onClose}
      eyebrow="Project scope"
      title="连接一个项目目录"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={path.trim().length < 2} onClick={() => onAdd(path.trim())}>
            连接
          </Button>
        </>
      }
    >
      <div className="stack">
        <p>
          只写入该项目的 <code>.claude</code>、<code>.codex</code>、<code>.agents</code> 或 <code>.gemini</code> 目录。不修改全局设置、shell profile、凭据或权限模式。
        </p>
        <Field label="绝对路径" hint="例如 F:\\Applications\\Documents\\Workspace\\my-project">
          <input
            className="input"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="F:\\path\\to\\project"
            autoFocus
          />
        </Field>
        {projects.length ? (
          <div>
            <p className="meta-label">Recent</p>
            <ul className="recent recent--compact">
              {projects.map((project) => (
                <li key={project.id}>
                  <button type="button" className="recent__row" onClick={() => onOpen(project.id)}>
                    <span className="recent__name">{project.name}</span>
                    <span className="recent__path">{project.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function SettingsDialog({
  open,
  settings,
  onClose,
  onSave
}: {
  open: boolean;
  settings: Settings;
  onClose: () => void;
  onSave: (settings: Settings) => void;
}) {
  const [draft, setDraft] = useState<Settings>(settings);
  useEffect(() => setDraft(settings), [settings, open]);
  return (
    <Modal
      open={open}
      onClose={onClose}
      eyebrow="Local settings"
      title="设计模型与本地数据"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={() => onSave(draft)}>
            保存
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label="设计模型后端" hint="auto 优先使用已登录的 Codex；失败时回退。没有可用模型时如实报错，不伪造结果。">
          <select
            className="input"
            value={draft.modelBackend}
            onChange={(event) => setDraft({ ...draft, modelBackend: event.target.value as Settings["modelBackend"] })}
          >
            <option value="auto">自动</option>
            <option value="codex">Codex CLI</option>
            <option value="claude">Claude Code CLI</option>
            <option value="gemini">Gemini CLI</option>
            <option value="http">兼容 HTTP API</option>
          </select>
        </Field>
        <Field label="推理强度" hint="只影响设计采访，不影响原生验证。">
          <select
            className="input"
            value={draft.designerEffort}
            onChange={(event) => setDraft({ ...draft, designerEffort: event.target.value as Settings["designerEffort"] })}
          >
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
          </select>
        </Field>
        <div className="settings__http">
          <Field label="HTTP Base URL" hint="OpenAI 兼容接口；仅本地保存。">
            <input
              className="input"
              value={draft.httpBaseUrl}
              onChange={(event) => setDraft({ ...draft, httpBaseUrl: event.target.value })}
              placeholder="https://gateway.example.com/v1"
            />
          </Field>
          <Field label="模型名">
            <input
              className="input"
              value={draft.httpModel}
              onChange={(event) => setDraft({ ...draft, httpModel: event.target.value })}
              placeholder="model-name"
            />
          </Field>
          <Field label="API Key 环境变量名" hint="只保存变量名，不保存密钥本身。">
            <input
              className="input"
              value={draft.httpApiKeyEnv}
              onChange={(event) => setDraft({ ...draft, httpApiKeyEnv: event.target.value })}
              placeholder="AGENT_STUDIO_API_KEY"
            />
          </Field>
        </div>
        <div className="notice">
          <Glyph name="spark" />
          <p>
            采访会把用户描述与当前定义发送给所选模型；部署与验证在本地执行。证据与密钥不会写入项目仓库。数据目录：<code>{sessionInfo().dataDir}</code>
          </p>
        </div>
      </div>
    </Modal>
  );
}
