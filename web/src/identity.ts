export interface Shown {
  projectId: string | null;
  definitionId: string | null;
}

// The UI shows one project and one definition at a time. A response is applied
// only when it still belongs to what is shown, so a slow request from a project
// the user already left cannot overwrite the current one.
export function isCurrent(shown: Shown, projectId: string | null, definitionId: string | null): boolean {
  return shown.projectId === projectId && shown.definitionId === definitionId;
}
