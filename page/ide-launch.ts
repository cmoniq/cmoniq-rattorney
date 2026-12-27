import { buildCombinedPromptPreview, pickInitialModelForIde, queuedTaskChanged, toQueuedTask } from "./launch-prompt.js"
import type {
  LaunchEffort,
  LaunchIdeDetailedInfo,
  LaunchIdeId,
  LauncherInfo,
  LaunchMode,
  LaunchOptionsResponse,
  LaunchTaskResponse,
  QueuedLaunchTask,
} from "./launch-types.js"
import type { TaskOverviewItem } from "./types.js"

export { toQueuedTask }

const MAX_SELECTED_TASKS = 10

export interface LaunchComposerState {
  readonly selectedTasks: readonly QueuedLaunchTask[]
  readonly composerOpen: boolean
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
  readonly launching: boolean
}

/** Browser controller owning multi-task selection, quotapus-backed options, and CSRF-protected `POST /api/launch`. */
export interface TaskLaunchController {
  getLauncher(): LauncherInfo | undefined
  setLauncher(info: LauncherInfo | undefined): void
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
  openComposer(ensureTask?: QueuedLaunchTask): void
  closeComposer(): void
  refreshOptions(force?: boolean): Promise<void>
  setIde(ide: LaunchIdeId): void
  setModel(model: string, custom?: boolean): void
  setCustomModel(value: string): void
  setEffort(effort: "" | LaunchEffort): void
  setMode(mode: LaunchMode): void
  setExtraInstructions(value: string): void
  setPromptText(value: string): void
  resetPromptText(): void
  applyRecommendation(ide: LaunchIdeId, model?: string): void
  launchSelected(): Promise<void>
  showToast(message: string, tone?: "good" | "bad" | "accent"): void
}

function readCsrfNonce(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="rattorney-csrf"]')
  return meta?.content.trim() ?? ""
}

function findIdeInfo(options: LaunchOptionsResponse | undefined, ide: LaunchIdeId): LaunchIdeDetailedInfo | undefined {
  return options?.ides.find((entry) => entry.id === ide)
}

/** Create the shared multi-task launch queue & composer controller. */
export function createTaskLaunchController(toastEl: HTMLElement): TaskLaunchController {
  const listeners = new Set<() => void>()
  let toastTimer: number | undefined
  let optionsReqSeq = 0
  let userPickedIde = false

  let selectedTasks: QueuedLaunchTask[] = []
  let composerOpen = false
  let launcherInfo: LauncherInfo | undefined
  let optionsData: LaunchOptionsResponse | undefined
  let optionsLoading = false
  let optionsError: string | undefined
  let ide: LaunchIdeId = "opencode"
  let model = ""
  let useCustomModel = false
  let customModel = ""
  let effort: "" | LaunchEffort = ""
  let mode: LaunchMode = "default"
  let extraInstructions = ""
  let promptText = ""
  let promptEdited = false
  let launching = false

  const emit = (): void => {
    for (const listener of listeners) listener()
  }

  const refreshGeneratedPrompt = (): void => {
    if (!promptEdited) {
      promptText = buildCombinedPromptPreview(selectedTasks, extraInstructions)
    }
  }

  const clampIdeOptions = (): void => {
    const info = findIdeInfo(optionsData, ide)
    if (!info) return
    if (effort && !info.capabilities.efforts.includes(effort)) effort = ""
    if (!info.capabilities.modes.includes(mode)) mode = "default"
    if (!useCustomModel && model && !info.models.some((m) => m.id === model)) {
      model = pickInitialModelForIde(ide, optionsData, selectedTasks)
    }
  }

  const showToast = (message: string, tone: "good" | "bad" | "accent" = "accent"): void => {
    toastEl.textContent = message
    toastEl.dataset.tone = tone
    toastEl.hidden = false
    if (toastTimer !== undefined) window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      toastEl.hidden = true
      toastTimer = undefined
    }, 5500)
  }

  const refreshOptions = async (force = false): Promise<void> => {
    if (!force && optionsData && !optionsError) return
    optionsLoading = true
    optionsError = undefined
    emit()
    const seq = ++optionsReqSeq
    try {
      const res = await fetch(force ? "/api/launch/options?refresh=1" : "/api/launch/options", { cache: "no-store" })
      const payload = (await res.json()) as LaunchOptionsResponse & { detail?: string }
      if (seq !== optionsReqSeq) return
      if (!res.ok) throw new Error(payload.detail || `HTTP ${res.status}`)
      optionsData = payload
      launcherInfo = payload.launcher
      if (!userPickedIde) {
        const top = payload.quotapus.topSuggestion
        const topIdeAvailable = top && payload.ides.some((i) => i.id === top.ide && i.available)
        if (top && topIdeAvailable) {
          ide = top.ide
          model = top.model ?? pickInitialModelForIde(top.ide, payload, selectedTasks)
        } else {
          const firstAvail = payload.ides.find((i) => i.available)
          if (firstAvail) {
            ide = firstAvail.id
            model = pickInitialModelForIde(firstAvail.id, payload, selectedTasks)
          }
        }
      }
      clampIdeOptions()
      optionsError = undefined
    } catch (err) {
      if (seq !== optionsReqSeq) return
      optionsError = err instanceof Error ? err.message : String(err)
    } finally {
      if (seq === optionsReqSeq) {
        optionsLoading = false
        emit()
      }
    }
  }

  const addTask = (task: QueuedLaunchTask): void => {
    if (selectedTasks.some((t) => t.id === task.id)) return
    if (selectedTasks.length >= MAX_SELECTED_TASKS) {
      showToast(`At most ${MAX_SELECTED_TASKS} tasks can be combined in one launch.`, "bad")
      return
    }
    selectedTasks = [...selectedTasks, task]
    refreshGeneratedPrompt()
    emit()
  }

  const removeTask = (taskId: string): void => {
    const next = selectedTasks.filter((t) => t.id !== taskId)
    if (next.length === selectedTasks.length) return
    selectedTasks = next
    refreshGeneratedPrompt()
    emit()
  }

  const toggleTask = (task: QueuedLaunchTask): void => {
    if (selectedTasks.some((t) => t.id === task.id)) removeTask(task.id)
    else addTask(task)
  }

  const launchSelected = async (): Promise<void> => {
    if (launching || selectedTasks.length === 0) return
    const csrfNonce = readCsrfNonce()
    if (!csrfNonce) {
      showToast("Session launcher unavailable: reload the page to obtain a fresh CSRF nonce.", "bad")
      return
    }
    const chosenModel = (useCustomModel ? customModel : model).trim()
    launching = true
    emit()
    try {
      const res = await fetch("/api/launch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfNonce,
        },
        body: JSON.stringify({
          taskIds: selectedTasks.map((t) => t.id),
          ide,
          ...(chosenModel ? { model: chosenModel } : {}),
          ...(effort ? { effort } : {}),
          ...(mode !== "default" ? { mode } : {}),
          ...(extraInstructions.trim() ? { extraInstructions: extraInstructions.trim() } : {}),
          ...(promptEdited && promptText.trim() ? { promptOverride: promptText.trim() } : {}),
        }),
      })
      const payload = (await res.json()) as Partial<LaunchTaskResponse> & {
        error?: string
        detail?: string
        recovery?: string
      }
      if (!res.ok || !payload.ok) {
        const msg = [payload.detail || `Launch failed (HTTP ${res.status})`, payload.recovery]
          .filter(Boolean)
          .join(" — ")
        showToast(msg, "bad")
        return
      }
      const cwdTail = payload.cwd ? payload.cwd.split("/").filter(Boolean).slice(-2).join("/") : ""
      const ids = payload.shortIds?.join(" + ") || payload.shortId || selectedTasks.map((t) => t.shortId).join(" + ")
      const modelTag = payload.model ? ` [${payload.model}]` : ""
      const warningCount = payload.warnings?.length ?? 0
      const warningNote =
        warningCount > 0 ? ` (${warningCount} pre-launch warning${warningCount === 1 ? "" : "s"})` : ""
      showToast(
        `Started ${payload.label || ide}${modelTag} for ${ids}${cwdTail ? ` in ${cwdTail}` : ""}${warningNote}`,
        warningCount > 0 ? "accent" : "good",
      )
      selectedTasks = []
      extraInstructions = ""
      promptEdited = false
      promptText = ""
      composerOpen = false
    } catch (err) {
      showToast(`Launch failed: ${err instanceof Error ? err.message : String(err)}`, "bad")
    } finally {
      launching = false
      emit()
    }
  }

  return {
    getLauncher: () => launcherInfo,
    setLauncher: (info) => {
      launcherInfo = info
      if (!userPickedIde && info) {
        const first = info.ides.find((i) => i.available)
        if (first && !optionsData) ide = first.id
      }
      emit()
    },
    syncTaskCatalog: (tasks) => {
      if (selectedTasks.length === 0) return
      const byId = new Map(tasks.map((t) => [t.id, t]))
      let changed = false
      const next = selectedTasks.map((sel) => {
        const fresh = byId.get(sel.id)
        if (!fresh) return sel
        const updated = toQueuedTask(fresh)
        if (queuedTaskChanged(sel, updated)) {
          changed = true
          return updated
        }
        return sel
      })
      if (changed) {
        selectedTasks = next
        refreshGeneratedPrompt()
        emit()
      }
    },
    getState: () => ({
      selectedTasks,
      composerOpen,
      ...(launcherInfo ? { launcher: launcherInfo } : {}),
      ...(optionsData ? { options: optionsData } : {}),
      optionsLoading,
      ...(optionsError ? { optionsError } : {}),
      ide,
      model,
      useCustomModel,
      customModel,
      effort,
      mode,
      extraInstructions,
      promptText,
      promptEdited,
      launching,
    }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    isSelected: (taskId) => selectedTasks.some((t) => t.id === taskId),
    selectionIndex: (taskId) => selectedTasks.findIndex((t) => t.id === taskId),
    toggleTask,
    addTask,
    removeTask,
    moveTask: (taskId, delta) => {
      const idx = selectedTasks.findIndex((t) => t.id === taskId)
      const target = idx + delta
      if (idx < 0 || target < 0 || target >= selectedTasks.length) return
      const copy = [...selectedTasks]
      const [item] = copy.splice(idx, 1)
      copy.splice(target, 0, item!)
      selectedTasks = copy
      refreshGeneratedPrompt()
      emit()
    },
    clearSelection: () => {
      selectedTasks = []
      promptEdited = false
      promptText = ""
      emit()
    },
    openComposer: (ensureTask) => {
      if (ensureTask) addTask(ensureTask)
      composerOpen = true
      refreshGeneratedPrompt()
      emit()
      void refreshOptions(false)
    },
    closeComposer: () => {
      if (!composerOpen) return
      composerOpen = false
      emit()
    },
    refreshOptions,
    setIde: (nextIde) => {
      userPickedIde = true
      ide = nextIde
      useCustomModel = false
      model = pickInitialModelForIde(nextIde, optionsData, selectedTasks)
      clampIdeOptions()
      emit()
    },
    setModel: (nextModel, custom = false) => {
      useCustomModel = custom
      if (!custom) model = nextModel
      emit()
    },
    setCustomModel: (value) => {
      useCustomModel = true
      customModel = value
      emit()
    },
    setEffort: (nextEffort) => {
      effort = nextEffort
      emit()
    },
    setMode: (nextMode) => {
      mode = nextMode
      emit()
    },
    setExtraInstructions: (value) => {
      extraInstructions = value
      refreshGeneratedPrompt()
      emit()
    },
    setPromptText: (value) => {
      promptText = value
      promptEdited = true
      emit()
    },
    resetPromptText: () => {
      promptEdited = false
      promptText = buildCombinedPromptPreview(selectedTasks, extraInstructions)
      emit()
    },
    applyRecommendation: (recIde, recModel) => {
      userPickedIde = true
      ide = recIde
      useCustomModel = false
      model = recModel ?? pickInitialModelForIde(recIde, optionsData, selectedTasks)
      clampIdeOptions()
      emit()
    },
    launchSelected,
    showToast,
  }
}
