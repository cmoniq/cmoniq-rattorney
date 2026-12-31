import type {
  HumanHandoverResolution,
  LaunchEffort,
  LaunchIdeId,
  LauncherInfo,
  LaunchMode,
  LaunchOptionsResponse,
  LaunchTarget,
  QueuedLaunchTask,
} from "./launch-types.js"
import type { TaskOverviewItem } from "./types.js"

export interface LaunchComposerState {
  readonly selectedTasks: readonly QueuedLaunchTask[]
  readonly composerOpen: boolean
  readonly target: LaunchTarget
  readonly localHost?: string
  readonly knownHosts: readonly string[]
  readonly launcher?: LauncherInfo
  readonly options?: LaunchOptionsResponse
  readonly optionsLoading: boolean
  readonly optionsError?: string
  readonly ide: LaunchIdeId
  readonly model: string
  readonly useCustomModel: boolean
  readonly customModel: string
  readonly effort: "" | LaunchEffort
  readonly mode: LaunchMode
  readonly extraInstructions: string
  readonly promptText: string
  readonly promptEdited: boolean
  readonly handoverResolution: HumanHandoverResolution
  readonly handoverSummary: string
  readonly supervisorHost: string
  readonly supervisorAfter: string
  readonly supervisorNote: string
  readonly dispatchError?: string
  readonly launching: boolean
}

export interface OpenComposerOptions {
  readonly target?: LaunchTarget
  readonly replaceSelection?: boolean
  readonly initialHandoverSummary?: string
}

/** Browser controller owning multi-task selection, interactive IDE launch, supervisor dispatch, and human-handover resolution. */
export interface TaskLaunchController {
  getLauncher(): LauncherInfo | undefined
  setLauncher(info: LauncherInfo | undefined): void
  getLocalHost(): string | undefined
  setLocalHost(host: string | undefined): void
  setKnownHosts(hosts: readonly string[]): void
  setOnTasksMutated(handler: (() => void) | undefined): void
  syncTaskCatalog(tasks: readonly TaskOverviewItem[]): void
  getState(): LaunchComposerState
  subscribe(listener: () => void): () => void
  isSelected(taskId: string): boolean
  selectionIndex(taskId: string): number
  toggleTask(task: QueuedLaunchTask): void
  addTask(task: QueuedLaunchTask): void
  removeTask(taskId: string): void
  moveTask(taskId: string, delta: -1 | 1): void
  clearSelection(): void
  openComposer(ensureTask?: QueuedLaunchTask, options?: OpenComposerOptions): void
  closeComposer(): void
  refreshOptions(force?: boolean): Promise<void>
  setTarget(target: LaunchTarget): void
  setIde(ide: LaunchIdeId): void
  setModel(model: string, custom?: boolean): void
  setCustomModel(value: string): void
  setEffort(effort: "" | LaunchEffort): void
  setMode(mode: LaunchMode): void
  setExtraInstructions(value: string): void
  setPromptText(value: string): void
  resetPromptText(): void
  setHandoverResolution(mode: HumanHandoverResolution): void
  setHandoverSummary(value: string): void
  setSupervisorHost(value: string): void
  setSupervisorAfter(value: string): void
  setSupervisorNote(value: string): void
  applyRecommendation(ide: LaunchIdeId, model?: string): void
  launchSelected(): Promise<void>
  dispatchToSupervisor(): Promise<void>
  showToast(message: string, tone?: "good" | "bad" | "accent"): void
}
