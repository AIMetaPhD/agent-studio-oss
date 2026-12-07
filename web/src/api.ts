import type {
  Definition,
  Deployment,
  DeploymentPlan,
  DesignerOutput,
  Interview,
  Platform,
  PlatformStatus,
  Project,
  Revision,
  Settings,
  Spec,
  Verification
} from "../../shared/contracts";

export class ApiError extends Error {
  readonly status: number;
  readonly detail?: string;
  readonly issues?: string[];
  constructor(message: string, status: number, detail?: string, issues?: string[]) {
    super(message);
    this.status = status;
    this.detail = detail;
    this.issues = issues;
  }
}

let csrfToken = "";
let dataDir = "";
let appVersion = "";

export type Session = { csrfToken: string; dataDir: string; version: string };

export async function bootSession(): Promise<Session> {
  const response = await fetch("/api/session");
  if (!response.ok) throw new ApiError("无法连接本地服务", response.status);
  const session = (await response.json()) as Session;
  csrfToken = session.csrfToken;
  dataDir = session.dataDir;
  appVersion = session.version;
  return session;
}

export function sessionInfo(): { dataDir: string; version: string } {
  return { dataDir, version: appVersion };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  if (method !== "GET" && method !== "HEAD") {
    headers.set("content-type", "application/json");
    headers.set("x-agent-studio-token", csrfToken);
  }
  const response = await fetch(path, { ...init, headers });
  const text = await response.text();
  const payload = text ? safeJson(text) : null;
  if (!response.ok) {
    const error = (payload ?? {}) as { error?: string; detail?: string; issues?: string[] };
    throw new ApiError(
      error.error ?? `请求失败（${response.status}）`,
      response.status,
      error.detail,
      error.issues
    );
  }
  return (payload ?? {}) as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export type DefinitionBundle = {
  definition: Definition;
  project: Project;
  deployments: Deployment[];
  verifications: Verification[];
  revisions: Revision[];
  interview: Interview | null;
  latestDeploymentByPlatform: Record<Platform, Deployment | null>;
  conflicts?: string[];
};

export type InterviewResult = {
  interview: Interview;
  output: DesignerOutput;
  backend: string;
  warnings: string[];
  definition: Definition | null;
};

export const api = {
  projects: () => request<{ projects: Project[] }>("/api/projects"),
  project: (id: string) =>
    request<{ project: Project; definitions: Definition[]; interviews: Interview[] }>(`/api/projects/${id}`),
  addProject: (path: string, name?: string) =>
    request<{ project: Project }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ path, name })
    }),
  platforms: (refresh = false) =>
    request<{ platforms: PlatformStatus[] }>(`/api/platforms${refresh ? "?refresh=1" : ""}`),
  probeAuth: (platform: Platform) =>
    request<{ platform: PlatformStatus }>(`/api/platforms/${platform}/probe-auth`, { method: "POST", body: "{}" }),
  definition: (id: string) => request<DefinitionBundle>(`/api/definitions/${id}`),
  createDefinition: (projectId: string, spec: Spec) =>
    request<{ definition: Definition }>("/api/definitions", {
      method: "POST",
      body: JSON.stringify({ projectId, spec })
    }),
  updateDefinition: (id: string, spec: Spec, note?: string) =>
    request<DefinitionBundle>(`/api/definitions/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ spec, note })
    }),
  reviseDefinition: (id: string, text: string) =>
    request<DefinitionBundle & { output: DesignerOutput; backend: string; warnings: string[] }>(
      `/api/definitions/${id}/revise`,
      { method: "POST", body: JSON.stringify({ text }) }
    ),
  restoreRevision: (id: string, revision: number) =>
    request<DefinitionBundle>(`/api/definitions/${id}/restore`, {
      method: "POST",
      body: JSON.stringify({ revision })
    }),
  startInterview: (projectId: string, text: string) =>
    request<InterviewResult>("/api/interviews", {
      method: "POST",
      body: JSON.stringify({ projectId, text })
    }),
  sendInterview: (id: string, text: string) =>
    request<InterviewResult>(`/api/interviews/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text })
    }),
  plan: (id: string, platforms: Platform[]) =>
    request<{ plan: DeploymentPlan }>(`/api/definitions/${id}/plan`, {
      method: "POST",
      body: JSON.stringify({ platforms })
    }),
  deploy: (id: string, plan: DeploymentPlan, platforms: Platform[]) =>
    request<{ deployments: Deployment[]; warnings: string[] }>(`/api/definitions/${id}/deploy`, {
      method: "POST",
      body: JSON.stringify({ plan, platforms, confirm: true })
    }),
  undo: (deploymentId: string) =>
    request<{ deployment: Deployment }>(`/api/deployments/${deploymentId}/undo`, {
      method: "POST",
      body: "{}"
    }),
  verify: (
    id: string,
    platform: Platform,
    task: string,
    material: string,
    marker = "",
    expectation?: unknown,
    materialPaths: string[] = []
  ) =>
    request<{ verification: Verification }>(`/api/definitions/${id}/verify`, {
      method: "POST",
      body: JSON.stringify({
        platform,
        task,
        material,
        marker: marker || undefined,
        expectation: expectation ?? undefined,
        materialPaths: materialPaths.length ? materialPaths : undefined
      })
    }),
  settings: () => request<{ settings: Settings }>("/api/settings"),
  saveSettings: (settings: Settings) =>
    request<{ settings: Settings }>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(settings)
    })
};

export function evidenceUrl(verification: Verification, file: string): string {
  const base = `/api/evidence/${verification.id}/`;
  return base + encodeURIComponent(file).replace(/%2F/g, "/");
}

export function hasCurrentDeployment(bundle: DefinitionBundle): boolean {
  const revision = bundle.definition.revision;
  return bundle.deployments.some((item) => item.status === "deployed" && item.revision === revision);
}

/**
 * Verified means: the current revision still has a live deployment, and a
 * verifier-v3 run passed on that same revision. An undone deployment cannot
 * count as verified even if an old run passed on the same revision — the host
 * no longer holds the file, so the Stepper must not re-unlock verification.
 */
export function effectiveStatus(bundle: DefinitionBundle): Definition["status"] {
  if (bundle.conflicts?.length) return "conflict";
  const revision = bundle.definition.revision;
  const liveDeployments = bundle.deployments.filter(
    (item) => item.status === "deployed" && item.revision === revision
  );
  if (
    liveDeployments.some((deployment) =>
      bundle.verifications.some((item) =>
        item.status === "pass" && item.revision === revision && item.verifierVersion >= 3 &&
        item.deploymentIds?.includes(deployment.id) &&
        item.deploymentHashes?.[deployment.id] === deployment.contentHash
      )
    )
  ) {
    return "verified";
  }
  if (liveDeployments.length) return "deployed";
  const base = bundle.definition.status;
  // The server only stores draft/ready; never inherit a stale deployed/verified.
  return base === "deployed" || base === "verified" ? "draft" : base;
}
