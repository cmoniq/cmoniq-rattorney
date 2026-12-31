import type { LaunchComposerState, OpenComposerOptions, TaskLaunchController } from "./launch-controller-types.js"
import { executeInteractiveLaunch, executeSupervisorDispatch } from "./launch-dispatch.js"
import { buildCombinedPromptPreview, pickInitialModelForIde, queuedTaskChanged, toQueuedTask } from "./launch-prompt.js"
import {
  getActiveDispatcher,
  type HumanHandoverResolution,
  type LaunchEffort,
  type LaunchIdeDetailedInfo,
  type LaunchIdeId,
  type LauncherInfo,
  type LaunchMode,
  type LaunchOptionsResponse,
  type LaunchTarget,
  type QueuedLaunchTask,
} from "./launch-types.js"

export { toQueuedTask }
export type { LaunchComposerState, OpenComposerOptions, TaskLaunchController }

const MAX_SELECTED_TASKS = 10

function findIdeInfo(options: LaunchOptionsResponse | undefined, ide: LaunchIdeId): LaunchIdeDetailedInfo | undefined {
  return options?.ides.find((entry) => entry.id === ide)
}

/** Create the shared multi-task launch queue & composer controller. */
export function createTaskLaunchController(toastEl: HTMLElement): TaskLaunchController {
  const listeners = new Set<() => void>()
  let toastTimer: number | undefined
  let optionsReqSeq = 0
  let userPickedIde = false
  let pendingRecommendedModel = false
  let onTasksMutated: (() => void) | undefined

  let selectedTasks: QueuedLaunchTask[] = []
  let transientSingleSelection = false
  let composerOpen = false
  let target: LaunchTarget = "interactive"
  let launcherInfo: LauncherInfo | undefined
  let localHost: string | undefined
  let knownHosts: readonly string[] = []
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
  let handoverResolution: HumanHandoverResolution = "hand-back"
  let handoverSummary = ""
  let supervisorHost = ""
  let supervisorAfter = ""
  let supervisorNote = ""
  let dispatchError: string | undefined
  let launching = false

  const emit = (): void => {
    for (const listener of listeners) listener()
  }

  const hasHumanHandoff = (): boolean => selectedTasks.some((t) => t.handoff?.to === "human")

  const promptOptions = () => {
    const human = hasHumanHandoff()
    return {
      ignoreHandoff: human && handoverResolution === "ignore-handoff",
      ...(human && handoverResolution === "hand-back" && handoverSummary.trim()
        ? { handoverOutcome: handoverSummary.trim() }
        : {}),
    }
  }

  const refreshGeneratedPrompt = (): void => {
    if (!promptEdited) {
      promptText = buildCombinedPromptPreview(selectedTasks, extraInstructions, promptOptions())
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
    toastTimer = window.setTimeout(() => { toastEl.hidden = true; toastTimer = undefined }, 5500)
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
      if (!getActiveDispatcher(launcherInfo) && target === "supervisor") target = "interactive"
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
        pendingRecommendedModel = false
      } else if (pendingRecommendedModel && !useCustomModel && !model) {
        model = pickInitialModelForIde(ide, payload, selectedTasks)
        pendingRecommendedModel = false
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

  const resetFormFields = (): void => {
    extraInstructions = ""
    promptEdited = false
    promptText = ""
    handoverResolution = "hand-back"
    handoverSummary = ""
    supervisorHost = ""
    supervisorAfter = ""
    supervisorNote = ""
    dispatchError = undefined
  }

  const addTask = (task: QueuedLaunchTask): void => {
    if (selectedTasks.some((t) => t.id === task.id)) return
    if (selectedTasks.length >= MAX_SELECTED_TASKS) {
      showToast(`At most ${MAX_SELECTED_TASKS} tasks can be combined in one launch.`, "bad")
      return
    }
    transientSingleSelection = false
    selectedTasks = [...selectedTasks, task]
    dispatchError = undefined
    refreshGeneratedPrompt()
    emit()
  }

  const removeTask = (taskId: string): void => {
    const next = selectedTasks.filter((t) => t.id !== taskId)
    if (next.length === selectedTasks.length) return
    selectedTasks = next
    dispatchError = undefined
    refreshGeneratedPrompt()
    emit()
  }

  const launchSelected = async (): Promise<void> => {
    if (launching || selectedTasks.length === 0) return
    launching = true
    dispatchError = undefined
    emit()
    try {
      const outcome = await executeInteractiveLaunch({
        selectedTasks,
        ide,
        chosenModel: (useCustomModel ? customModel : model).trim(),
        effort,
        mode,
        extraInstructions,
        promptText,
        promptEdited,
        handoverResolution,
        handoverSummary,
        ...(localHost ? { localHost } : {}),
        ...(onTasksMutated ? { onTasksMutated } : {}),
      })
      if (!outcome.ok) {
        dispatchError = outcome.error
        showToast(outcome.error, "bad")
        return
      }
      showToast(outcome.message, outcome.tone)
      selectedTasks = []
      resetFormFields()
      composerOpen = false
    } finally {
      launching = false
      emit()
    }
  }

  const dispatchToSupervisor = async (): Promise<void> => {
    const dispatcher = getActiveDispatcher(launcherInfo)
    if (!dispatcher) {
      dispatchError = "External dispatcher is not configured (set ui.launch.dispatcher.enabled = true in rattorney config.json)."
      emit()
      return
    }
    if (launching || selectedTasks.length === 0) return
    launching = true
    dispatchError = undefined
    emit()
    try {
      const outcome = await executeSupervisorDispatch({
        selectedTasks,
        handoverSummary,
        supervisorHost,
        supervisorAfter,
        supervisorNote,
        dispatcherLabel: dispatcher.label,
        ...(dispatcher.defaultSummary ? { defaultSummary: dispatcher.defaultSummary } : {}),
        ...(onTasksMutated ? { onTasksMutated } : {}),
      })
      if (!outcome.ok) {
        dispatchError = outcome.error
        showToast(outcome.error, "bad")
        return
      }
      showToast(outcome.message, outcome.tone)
      selectedTasks = []
      resetFormFields()
      composerOpen = false
    } finally {
      launching = false
      emit()
    }
  }

  return {
    getLauncher: () => launcherInfo,
    setLauncher: (info) => {
      launcherInfo = info
      if (!getActiveDispatcher(info) && target === "supervisor") target = "interactive"
      if (!userPickedIde && info) {
        const first = info.ides.find((i) => i.available)
        if (first && !optionsData) ide = first.id
      }
      emit()
    },
    getLocalHost: () => localHost,
    setLocalHost: (host) => {
      const next = host?.trim() || undefined
      if (next === localHost) return
      localHost = next
      emit()
    },
    setKnownHosts: (hosts) => { knownHosts = hosts },
    setOnTasksMutated: (handler) => { onTasksMutated = handler },
    syncTaskCatalog: (tasks) => {
      if (selectedTasks.length === 0) return
      const byId = new Map(tasks.map((t) => [t.id, t]))
      let changed = false
      const next = selectedTasks.map((sel) => {
        const fresh = byId.get(sel.id)
        if (!fresh) return sel
        const updated = toQueuedTask(fresh)
        if (queuedTaskChanged(sel, updated)) { changed = true; return updated }
        return sel
      })
      if (changed) { selectedTasks = next; refreshGeneratedPrompt(); emit() }
    },
    getState: () => ({
      selectedTasks, composerOpen, target, ...(localHost ? { localHost } : {}), knownHosts,
      ...(launcherInfo ? { launcher: launcherInfo } : {}), ...(optionsData ? { options: optionsData } : {}),
      optionsLoading, ...(optionsError ? { optionsError } : {}), ide, model, useCustomModel, customModel,
      effort, mode, extraInstructions, promptText, promptEdited, handoverResolution, handoverSummary,
      supervisorHost, supervisorAfter, supervisorNote, ...(dispatchError ? { dispatchError } : {}), launching,
    }),
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    isSelected: (taskId) => selectedTasks.some((t) => t.id === taskId),
    selectionIndex: (taskId) => selectedTasks.findIndex((t) => t.id === taskId),
    toggleTask: (task) => { if (selectedTasks.some((t) => t.id === task.id)) removeTask(task.id); else addTask(task) },
    addTask,
    removeTask,
    moveTask: (taskId, delta) => {
      const idx = selectedTasks.findIndex((t) => t.id === taskId)
      const targetIdx = idx + delta
      if (idx < 0 || targetIdx < 0 || targetIdx >= selectedTasks.length) return
      const copy = [...selectedTasks]
      const [item] = copy.splice(idx, 1)
      copy.splice(targetIdx, 0, item!)
      selectedTasks = copy
      refreshGeneratedPrompt()
      emit()
    },
    clearSelection: () => { selectedTasks = []; resetFormFields(); emit() },
    openComposer: (ensureTask, options) => {
      if (ensureTask) {
        if (options?.replaceSelection) { selectedTasks = [ensureTask]; transientSingleSelection = true; resetFormFields() }
        else addTask(ensureTask)
      }
      if (options?.initialHandoverSummary?.trim()) {
        handoverSummary = options.initialHandoverSummary.trim()
      }
      const hasDispatcher = Boolean(getActiveDispatcher(launcherInfo))
      const remoteHumanHandoff = Boolean(
        hasDispatcher && ensureTask?.handoff?.to === "human" && ensureTask.handoff.host && localHost && ensureTask.handoff.host !== localHost,
      )
      if (options?.target) {
        target = options.target === "supervisor" && !hasDispatcher ? "interactive" : options.target
      } else if (remoteHumanHandoff) {
        target = "supervisor"
      } else if (!options?.target && selectedTasks.length === 1 && !composerOpen) {
        target = "interactive"
      }
      dispatchError = undefined
      composerOpen = true
      refreshGeneratedPrompt()
      emit()
      void refreshOptions(false)
    },
    closeComposer: () => {
      if (!composerOpen) return
      composerOpen = false
      if (transientSingleSelection && selectedTasks.length === 1) {
        selectedTasks = []
        transientSingleSelection = false
        resetFormFields()
      }
      dispatchError = undefined
      emit()
    },
    refreshOptions,
    setTarget: (nextTarget) => {
      if (nextTarget === "supervisor" && !getActiveDispatcher(launcherInfo)) return
      if (target === nextTarget) return
      target = nextTarget
      dispatchError = undefined
      emit()
    },
    setIde: (nextIde) => {
      userPickedIde = true
      pendingRecommendedModel = false
      ide = nextIde
      useCustomModel = false
      model = pickInitialModelForIde(nextIde, optionsData, selectedTasks)
      clampIdeOptions()
      emit()
    },
    setModel: (nextModel, custom = false) => {
      pendingRecommendedModel = false
      useCustomModel = custom
      if (!custom) model = nextModel
      emit()
    },
    setCustomModel: (value) => { pendingRecommendedModel = false; useCustomModel = true; customModel = value; emit() },
    setEffort: (nextEffort) => { effort = nextEffort; emit() },
    setMode: (nextMode) => { mode = nextMode; emit() },
    setExtraInstructions: (value) => { extraInstructions = value; refreshGeneratedPrompt(); emit() },
    setPromptText: (value) => { promptText = value; promptEdited = true; emit() },
    resetPromptText: () => { promptEdited = false; refreshGeneratedPrompt(); emit() },
    setHandoverResolution: (nextMode) => { handoverResolution = nextMode; dispatchError = undefined; refreshGeneratedPrompt(); emit() },
    setHandoverSummary: (value) => { handoverSummary = value; dispatchError = undefined; refreshGeneratedPrompt(); emit() },
    setSupervisorHost: (value) => { supervisorHost = value; dispatchError = undefined; emit() },
    setSupervisorAfter: (value) => { supervisorAfter = value; dispatchError = undefined; emit() },
    setSupervisorNote: (value) => { supervisorNote = value; dispatchError = undefined; emit() },
    applyRecommendation: (recIde, recModel) => {
      userPickedIde = true
      ide = recIde
      useCustomModel = false
      model = recModel ?? pickInitialModelForIde(recIde, optionsData, selectedTasks)
      pendingRecommendedModel = !recModel && !optionsData && !model
      clampIdeOptions()
      emit()
    },
    launchSelected,
    dispatchToSupervisor,
    showToast,
  }
}
