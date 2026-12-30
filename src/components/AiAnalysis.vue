<script lang="ts" setup>
import {
  faArrowLeft,
  faCheck,
  faChevronDown,
  faChevronUp,
  faCircleNotch,
  faComments,
  faCompressAlt,
  faCopy,
  faDatabase,
  faDownload,
  faExclamationCircle,
  faExpandAlt,
  faEye,
  faFileAlt,
  faFileCode,
  faGlobe,
  faKey,
  faLock,
  faPaperclip,
  faPaperPlane,
  faPlay,
  faRobot,
  faSlidersH,
  faTimes,
  faTrash,
  faUpload,
} from "@fortawesome/free-solid-svg-icons"
import { FontAwesomeIcon } from "@fortawesome/vue-fontawesome"
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue"

import {
  downloadTextFile,
  getContextFile,
  getStoredContextFileIds,
  retainOnlyContextFiles,
  saveContextFiles,
} from "@/services/ai-context-storage"
import {
  type AttachedFile,
  buildAnalysisPrompt,
  buildFollowUpPrompt,
  buildProviderRequest,
  calculateLocalStorageUsage,
  type ChatMessage,
  formatFileSize,
  hashString,
  limitHistoryEntries,
  type LocalStorageUsage,
  parseMarkdown,
  parseProviderResponse,
  type Provider,
  validateFileAttachment,
} from "@/services/ai-service"

interface Props {
  planSource: string
  planQuery?: string
}
const props = defineProps<Props>()

const provider = ref<Provider>("gemini")
const apiKey = ref<string>("")
const endpointUrl = ref<string>("")
const selectedModel = ref<string>("")
const customModel = ref<string>("")
const savedConfigExists = ref<boolean>(false)
const isEditingConfig = ref<boolean>(false)
const isAnalyzing = ref<boolean>(false)
const analysisResult = ref<string>("")
const errorMsg = ref<string>("")
const showKey = ref<boolean>(false)
const copySuccess = ref<boolean>(false)
const confirmingClearHistory = ref<boolean>(false)
const localStorageUsage = ref<LocalStorageUsage>(calculateLocalStorageUsage())

const storageProgressBarClass = computed(() => {
  if (localStorageUsage.value.percentUsed >= 85) return "bg-danger"
  if (localStorageUsage.value.percentUsed >= 60) return "bg-warning"
  return "bg-primary"
})

function refreshLocalStorageUsage() {
  localStorageUsage.value = calculateLocalStorageUsage()
}

const CHAT_WIDTH_STORAGE_KEY = "pev2_ai_chat_width"
const DEFAULT_CHAT_WIDTH = 380
const MIN_CHAT_WIDTH = 300
const MIN_REPORT_WIDTH = 220
const RESIZE_HANDLE_WIDTH = 12
const MAX_FALLBACK_CHAT_WIDTH = 1200

const showChatPanel = ref<boolean>(true)
const chatMessages = ref<ChatMessage[]>([])
const chatInput = ref<string>("")
const isChatLoading = ref<boolean>(false)
const chatErrorMsg = ref<string>("")
const chatScrollContainer = ref<HTMLElement | null>(null)
const workspaceSplitContainer = ref<HTMLElement | null>(null)
const chatPanelRef = ref<HTMLElement | null>(null)
const chatPanelWidth = ref<number>(DEFAULT_CHAT_WIDTH)
const isResizingChat = ref<boolean>(false)
const isChatExpanded = ref<boolean>(false)
const preExpandChatWidth = ref<number>(DEFAULT_CHAT_WIDTH)

let resizeStartX = 0
let resizeStartWidth = DEFAULT_CHAT_WIDTH

function getMaxChatWidth(): number {
  const containerWidth = workspaceSplitContainer.value?.clientWidth || 0
  if (containerWidth <= 0) {
    return MAX_FALLBACK_CHAT_WIDTH
  }
  const byMinReport = containerWidth - MIN_REPORT_WIDTH - RESIZE_HANDLE_WIDTH
  const byRatio = Math.floor(containerWidth * 0.85)
  return Math.max(MIN_CHAT_WIDTH, Math.min(byMinReport, byRatio))
}

function getExpandedChatWidth(): number {
  const containerWidth = workspaceSplitContainer.value?.clientWidth || 0
  if (containerWidth <= 0) {
    return 760
  }
  return clampChatWidth(Math.floor(containerWidth * 0.72))
}

function clampChatWidth(width: number): number {
  const maxWidth = getMaxChatWidth()
  return Math.round(Math.min(maxWidth, Math.max(MIN_CHAT_WIDTH, width)))
}

function persistChatWidth(width: number) {
  localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(Math.round(width)))
  refreshLocalStorageUsage()
}

function getClientX(event: MouseEvent | TouchEvent): number | null {
  if ("touches" in event) {
    return event.touches[0]?.clientX ?? null
  }
  return event.clientX
}

function handleChatResizeMove(event: MouseEvent | TouchEvent) {
  if (!isResizingChat.value) return
  const clientX = getClientX(event)
  if (clientX === null) return
  // Dragging left (smaller clientX) expands the right-hand chat panel
  const delta = resizeStartX - clientX
  const nextWidth = clampChatWidth(resizeStartWidth + delta)
  chatPanelWidth.value = nextWidth
  isChatExpanded.value = nextWidth >= getExpandedChatWidth() - 24
}

function stopChatResize() {
  if (!isResizingChat.value) return
  isResizingChat.value = false
  document.body.style.userSelect = ""
  document.body.style.cursor = ""
  window.removeEventListener("mousemove", handleChatResizeMove)
  window.removeEventListener("mouseup", stopChatResize)
  window.removeEventListener("touchmove", handleChatResizeMove)
  window.removeEventListener("touchend", stopChatResize)
  window.removeEventListener("touchcancel", stopChatResize)
  persistChatWidth(chatPanelWidth.value)
}

function startChatResize(event: MouseEvent | TouchEvent) {
  const clientX = getClientX(event)
  if (clientX === null) return
  resizeStartX = clientX
  const renderedWidth = chatPanelRef.value?.getBoundingClientRect().width
  resizeStartWidth =
    renderedWidth && renderedWidth > 0 ? renderedWidth : chatPanelWidth.value
  isResizingChat.value = true
  document.body.style.userSelect = "none"
  document.body.style.cursor = "col-resize"
  window.addEventListener("mousemove", handleChatResizeMove)
  window.addEventListener("mouseup", stopChatResize)
  window.addEventListener("touchmove", handleChatResizeMove, { passive: true })
  window.addEventListener("touchend", stopChatResize)
  window.addEventListener("touchcancel", stopChatResize)
}

function resetChatWidth() {
  chatPanelWidth.value = DEFAULT_CHAT_WIDTH
  isChatExpanded.value = false
  persistChatWidth(DEFAULT_CHAT_WIDTH)
}

function toggleExpandChatPanel() {
  const expandedWidth = getExpandedChatWidth()
  if (isChatExpanded.value || chatPanelWidth.value >= expandedWidth - 24) {
    const target =
      preExpandChatWidth.value >= MIN_CHAT_WIDTH &&
      preExpandChatWidth.value < expandedWidth - 24
        ? preExpandChatWidth.value
        : DEFAULT_CHAT_WIDTH
    chatPanelWidth.value = clampChatWidth(target)
    isChatExpanded.value = false
  } else {
    preExpandChatWidth.value = chatPanelWidth.value
    chatPanelWidth.value = expandedWidth
    isChatExpanded.value = true
  }
  persistChatWidth(chatPanelWidth.value)
}

function handleChatResizeKeydown(event: KeyboardEvent) {
  const step = event.shiftKey ? 80 : 40
  if (event.key === "ArrowLeft") {
    event.preventDefault()
    chatPanelWidth.value = clampChatWidth(chatPanelWidth.value + step)
    isChatExpanded.value = chatPanelWidth.value >= getExpandedChatWidth() - 24
    persistChatWidth(chatPanelWidth.value)
  } else if (event.key === "ArrowRight") {
    event.preventDefault()
    chatPanelWidth.value = clampChatWidth(chatPanelWidth.value - step)
    isChatExpanded.value = chatPanelWidth.value >= getExpandedChatWidth() - 24
    persistChatWidth(chatPanelWidth.value)
  } else if (event.key === "Home") {
    event.preventDefault()
    chatPanelWidth.value = getMaxChatWidth()
    isChatExpanded.value = true
    persistChatWidth(chatPanelWidth.value)
  } else if (event.key === "End") {
    event.preventDefault()
    resetChatWidth()
  }
}

const suggestedQuestions = [
  "Provide the exact CREATE INDEX statements recommended",
  "How can I rewrite this query to perform better?",
  "Explain the most expensive node in detail",
  "What Postgres configuration parameters could help?",
]

const attachedFiles = ref<AttachedFile[]>([])
const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragging = ref<boolean>(false)
const showFilesPanel = ref<boolean>(false)
const previewedFile = ref<AttachedFile | null>(null)
const previewCopySuccess = ref<boolean>(false)
const storedContextFileIds = ref<Set<string>>(new Set())

const totalAttachedSize = computed(() => {
  return attachedFiles.value.reduce((sum, file) => sum + file.size, 0)
})

const MAX_PREVIEW_CHARS = 50_000

const previewedFileText = computed(() => {
  const content = previewedFile.value?.content || ""
  if (content.length <= MAX_PREVIEW_CHARS) {
    return content
  }
  return `${content.slice(0, MAX_PREVIEW_CHARS)}\n\n... [Preview truncated — showing first ${MAX_PREVIEW_CHARS.toLocaleString()} of ${content.length.toLocaleString()} characters. Download or copy to access the full file.]`
})

function getLineCount(content: string): number {
  if (!content) return 0
  return content.split(/\r\n|\r|\n/).length
}

function isFileContentAvailable(file: AttachedFileMeta): boolean {
  if (file.id) {
    if (
      attachedFiles.value.some((f) => f.id === file.id) ||
      storedContextFileIds.value.has(file.id)
    ) {
      return true
    }
  }
  return attachedFiles.value.some((f) => f.name === file.name)
}

async function resolveContextFile(
  file: AttachedFile | AttachedFileMeta,
): Promise<AttachedFile | null> {
  if ("content" in file && typeof file.content === "string") {
    return file
  }
  if (file.id) {
    const liveById = attachedFiles.value.find((f) => f.id === file.id)
    if (liveById) return liveById
    const stored = await getContextFile(file.id)
    if (stored) return stored
  }
  return attachedFiles.value.find((f) => f.name === file.name) || null
}

async function viewContextFile(file: AttachedFile | AttachedFileMeta) {
  const liveFile =
    "content" in file && typeof file.content === "string"
      ? file
      : file.id
        ? attachedFiles.value.find((f) => f.id === file.id)
        : attachedFiles.value.find((f) => f.name === file.name)
  const resolved = liveFile ?? (await resolveContextFile(file))
  if (!resolved) return
  if (previewedFile.value?.id === resolved.id) {
    closeFilePreview()
  } else {
    previewedFile.value = resolved
    previewCopySuccess.value = false
  }
}

async function downloadContextFile(file: AttachedFile | AttachedFileMeta) {
  const resolved = await resolveContextFile(file)
  if (!resolved) return
  downloadTextFile(resolved.name, resolved.content)
}

function closeFilePreview() {
  previewedFile.value = null
  previewCopySuccess.value = false
}

function copyPreviewedFile() {
  if (!previewedFile.value) return
  navigator.clipboard.writeText(previewedFile.value.content).then(() => {
    previewCopySuccess.value = true
    setTimeout(() => {
      previewCopySuccess.value = false
    }, 2000)
  })
}

function handleGlobalKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && previewedFile.value) {
    closeFilePreview()
  }
}

async function cleanupOrphanedContextFiles() {
  const referencedIds = new Set<string>()
  for (const file of attachedFiles.value) {
    referencedIds.add(file.id)
  }
  for (const entry of historyList.value) {
    for (const meta of entry.attachedFilesMeta || []) {
      if (meta.id) {
        referencedIds.add(meta.id)
      }
    }
  }
  await retainOnlyContextFiles(referencedIds)
  storedContextFileIds.value = await getStoredContextFileIds()
}

function triggerFileInput() {
  fileInputRef.value?.click()
}

async function handleFiles(files: FileList | File[]) {
  const newlyAdded: AttachedFile[] = []
  for (const file of Array.from(files)) {
    const validation = validateFileAttachment(file, attachedFiles.value)
    if (validation.isDuplicate) {
      continue
    }
    if (!validation.valid) {
      errorMsg.value = validation.error || "File attachment validation failed."
      continue
    }

    try {
      const content = await file.text()
      const attached: AttachedFile = {
        id: `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name,
        size: file.size,
        content,
      }
      attachedFiles.value.push(attached)
      newlyAdded.push(attached)
    } catch {
      errorMsg.value = `Could not read file "${file.name}". Please ensure it is a valid text file.`
    }
  }

  if (newlyAdded.length > 0) {
    await saveContextFiles(newlyAdded)
    const nextIds = new Set(storedContextFileIds.value)
    for (const f of newlyAdded) {
      nextIds.add(f.id)
    }
    storedContextFileIds.value = nextIds
  }

  if (attachedFiles.value.length > 0) {
    showFilesPanel.value = true
  }
}

function handleFileInputChange(event: Event) {
  const target = event.target as HTMLInputElement
  if (target.files && target.files.length > 0) {
    handleFiles(target.files)
  }
  target.value = ""
}

function handleDrop(event: DragEvent) {
  isDragging.value = false
  if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
    handleFiles(event.dataTransfer.files)
  }
}

function removeFile(id: string) {
  attachedFiles.value = attachedFiles.value.filter((f) => f.id !== id)
  if (previewedFile.value?.id === id) {
    closeFilePreview()
  }
  if (attachedFiles.value.length === 0) {
    showFilesPanel.value = false
  }
  void cleanupOrphanedContextFiles()
}

function clearAllFiles() {
  attachedFiles.value = []
  closeFilePreview()
  showFilesPanel.value = false
  void cleanupOrphanedContextFiles()
}

interface AttachedFileMeta {
  id?: string
  name: string
  size?: number
}

interface HistoryEntry {
  id: string
  timestamp: string
  planHash: string
  provider: string
  model: string
  result: string
  attachedFilesCount?: number
  attachedFileNames?: string[]
  attachedFilesMeta?: AttachedFileMeta[]
  chatMessages?: ChatMessage[]
}

const historyList = ref<HistoryEntry[]>([])
const activeHistoryId = ref<string>("")

const currentPlanHash = computed(() => hashString(props.planSource))
const filteredHistory = computed(() => {
  return historyList.value.filter(
    (entry) => entry.planHash === currentPlanHash.value,
  )
})

const activeHistoryEntry = computed(() => {
  return historyList.value.find((h) => h.id === activeHistoryId.value) || null
})

const activeReportContextFiles = computed<AttachedFileMeta[]>(() => {
  const entry = activeHistoryEntry.value
  if (!entry) return []
  if (entry.attachedFilesMeta && entry.attachedFilesMeta.length > 0) {
    return entry.attachedFilesMeta
  }
  if (entry.attachedFileNames && entry.attachedFileNames.length > 0) {
    return entry.attachedFileNames.map((name) => ({ name }))
  }
  return []
})

watch(
  filteredHistory,
  (newHistory) => {
    if (
      newHistory.length > 0 &&
      !newHistory.some((h) => h.id === activeHistoryId.value)
    ) {
      activeHistoryId.value = newHistory[0].id
      analysisResult.value = newHistory[0].result
      chatMessages.value = [...(newHistory[0].chatMessages || [])]
    }
  },
  { immediate: true },
)

function selectHistoryEntry(id: string) {
  activeHistoryId.value = id
  const found = historyList.value.find((h) => h.id === id)
  if (found) {
    analysisResult.value = found.result
    chatMessages.value = [...(found.chatMessages || [])]
    chatErrorMsg.value = ""
  }
}

function deleteHistoryEntry(id: string) {
  historyList.value = historyList.value.filter((h) => h.id !== id)
  localStorage.setItem("pev2_ai_history", JSON.stringify(historyList.value))
  refreshLocalStorageUsage()
  void cleanupOrphanedContextFiles()
  if (activeHistoryId.value === id) {
    const remaining = filteredHistory.value
    if (remaining.length > 0) {
      selectHistoryEntry(remaining[0].id)
    } else {
      activeHistoryId.value = ""
      analysisResult.value = ""
      chatMessages.value = []
      chatErrorMsg.value = ""
    }
  }
}

function clearAllHistory() {
  localStorage.removeItem("pev2_ai_history")
  historyList.value = []
  activeHistoryId.value = ""
  analysisResult.value = ""
  chatMessages.value = []
  chatErrorMsg.value = ""
  confirmingClearHistory.value = false
  refreshLocalStorageUsage()
  void cleanupOrphanedContextFiles()
}

const needsApiKey = computed(() => {
  if (provider.value === "ollama") return false
  if (endpointUrl.value.trim()) return false
  return true
})

const providerModels: Record<Provider, { name: string; value: string }[]> = {
  gemini: [
    { name: "Gemini Helium (Recommended)", value: "gemini-helium" },
    { name: "Gemini 4 Neon", value: "gemini-4-neon" },
    { name: "Gemini 4 Carbon", value: "gemini-4-carbon" },
    { name: "Gemini 4 Hydrogen", value: "gemini-4-hydrogen" },
    { name: "Gemini 3.8 Flash", value: "gemini-3.8-flash" },
    { name: "Gemini 3.6 Flash", value: "gemini-3.6-flash" },
    { name: "Gemini 3.5 Flash-Lite", value: "gemini-3.5-flash-lite" },
    { name: "Gemini 3.1 Pro (Preview)", value: "gemini-3.1-pro-preview" },
    { name: "Gemini 3.1 Flash-Lite", value: "gemini-3.1-flash-lite" },
    { name: "Gemini 3 Flash (Preview)", value: "gemini-3-flash-preview" },
    { name: "Gemini 2.5 Flash-Lite", value: "gemini-2.5-flash-lite" },
    { name: "Custom...", value: "custom" },
  ],
  openai: [
    { name: "GPT-6.2 Sol (Recommended)", value: "gpt-6.2-sol" },
    { name: "GPT-6.3 Astra", value: "gpt-6.3-astra" },
    { name: "GPT-6.1 Sol", value: "gpt-6.1-sol" },
    { name: "GPT-6.1 Terra", value: "gpt-6.1-terra" },
    { name: "GPT-6 Astra", value: "gpt-6-astra" },
    { name: "GPT-6 Sol", value: "gpt-6-sol" },
    { name: "GPT-6 Luna", value: "gpt-6-luna" },
    { name: "GPT-4.1", value: "gpt-4.1" },
    { name: "GPT-4.1 Mini", value: "gpt-4.1-mini" },
    { name: "GPT-4o", value: "gpt-4o" },
    { name: "GPT-4o Mini", value: "gpt-4o-mini" },
    { name: "Custom...", value: "custom" },
  ],
  ollama: [
    { name: "Llama 4 (Recommended)", value: "llama4" },
    { name: "Llama 3.3", value: "llama3.3" },
    { name: "Llama 3.2", value: "llama3.2" },
    { name: "Llama 3.1", value: "llama3.1" },
    { name: "Gemma 4", value: "gemma4" },
    { name: "Gemma 3", value: "gemma3" },
    { name: "Qwen 4", value: "qwen4" },
    { name: "Qwen 3.8", value: "qwen3.8" },
    { name: "Qwen 3.5", value: "qwen3.5" },
    { name: "Qwen 3 Coder", value: "qwen3-coder" },
    { name: "Qwen 3", value: "qwen3" },
    { name: "Qwen 2.5 Coder", value: "qwen2.5-coder" },
    { name: "DeepSeek V4", value: "deepseek-v4" },
    { name: "DeepSeek V3", value: "deepseek-v3" },
    { name: "DeepSeek R1", value: "deepseek-r1" },
    { name: "Devstral 2", value: "devstral-2" },
    { name: "Devstral", value: "devstral" },
    { name: "GPT-OSS", value: "gpt-oss" },
    { name: "Mistral Small", value: "mistral-small" },
    { name: "Mistral", value: "mistral" },
    { name: "Phi-4", value: "phi4" },
    { name: "Llama 3", value: "llama3" },
    { name: "CodeGemma", value: "codegemma" },
    { name: "Custom...", value: "custom" },
  ],
  anthropic: [
    { name: "Claude Sonnet 5.6 (Recommended)", value: "claude-sonnet-5-6" },
    { name: "Claude Opus 5.6", value: "claude-opus-5-6" },
    { name: "Claude Fable 5.2", value: "claude-fable-5-2" },
    { name: "Claude Haiku 5.5", value: "claude-haiku-5-5" },
    { name: "Claude Sonnet 5.5", value: "claude-sonnet-5-5" },
    { name: "Claude Opus 5.5", value: "claude-opus-5-5" },
    { name: "Claude Fable 5.1", value: "claude-fable-5-1" },
    { name: "Claude Sonnet 5", value: "claude-sonnet-5" },
    { name: "Claude Opus 5", value: "claude-opus-5" },
    { name: "Claude Sonnet 4.6", value: "claude-sonnet-4-6" },
    { name: "Claude Haiku 4.5", value: "claude-haiku-4-5" },
    { name: "Custom...", value: "custom" },
  ],
}

let isRestoringConfig = false

function getRecommendedModel(targetProvider: Provider): string {
  const models = providerModels[targetProvider] || []
  const explicitRecommended = models.find(
    (m) => m.value !== "custom" && /\(recommended\)/i.test(m.name),
  )
  return explicitRecommended?.value || models[0]?.value || ""
}

selectedModel.value = getRecommendedModel("gemini")

function applyProviderDefaults(targetProvider: Provider) {
  selectedModel.value = getRecommendedModel(targetProvider)
  customModel.value = ""
  if (targetProvider === "gemini") {
    endpointUrl.value = ""
  } else if (targetProvider === "openai") {
    endpointUrl.value = "https://api.openai.com/v1/chat/completions"
  } else if (targetProvider === "ollama") {
    endpointUrl.value = "http://localhost:11434"
  } else if (targetProvider === "anthropic") {
    endpointUrl.value = "https://api.anthropic.com/v1/messages"
  }
}

// Watch provider to reset default endpoints/models when changed in setup or settings view
watch(
  provider,
  (newProvider) => {
    if (!isRestoringConfig) {
      applyProviderDefaults(newProvider)
    }
  },
  { flush: "sync" },
)

function loadStoredConfig() {
  const storedProvider = localStorage.getItem(
    "pev2_ai_provider",
  ) as Provider | null
  const storedKey = localStorage.getItem("pev2_ai_key")
  const storedEndpoint = localStorage.getItem("pev2_ai_endpoint")
  const storedModel = localStorage.getItem("pev2_ai_model")
  const storedRecommended = localStorage.getItem("pev2_ai_recommended_model")
  const isCustomModel =
    localStorage.getItem("pev2_ai_is_custom_model") === "true"

  isRestoringConfig = true
  try {
    if (storedProvider && providerModels[storedProvider]) {
      provider.value = storedProvider
      apiKey.value = storedKey || ""
      endpointUrl.value = storedEndpoint || ""

      const defaults =
        providerModels[storedProvider]
          ?.map((m) => m.value)
          .filter((v) => v !== "custom") || []
      const recommendedModel = getRecommendedModel(storedProvider)
      const hasNewRecommendedModel = storedRecommended !== recommendedModel

      if (isCustomModel && storedModel && storedModel !== "custom") {
        selectedModel.value = "custom"
        customModel.value = storedModel
      } else if (
        !hasNewRecommendedModel &&
        storedModel &&
        defaults.includes(storedModel)
      ) {
        selectedModel.value = storedModel
        customModel.value = ""
      } else {
        selectedModel.value = recommendedModel
        customModel.value = ""
        localStorage.setItem("pev2_ai_model", recommendedModel)
        localStorage.setItem("pev2_ai_recommended_model", recommendedModel)
      }

      savedConfigExists.value = true
    } else {
      // Default values
      provider.value = "gemini"
      apiKey.value = ""
      applyProviderDefaults("gemini")
      savedConfigExists.value = false
    }
  } finally {
    isRestoringConfig = false
  }
}

onMounted(() => {
  const storedHistory = localStorage.getItem("pev2_ai_history")

  if (storedHistory) {
    try {
      historyList.value = JSON.parse(storedHistory)
    } catch {
      historyList.value = []
    }
  }

  loadStoredConfig()
  localStorage.setItem("aiIsNotNew", "true")

  const storedChatWidth = localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)
  if (storedChatWidth) {
    const parsedWidth = Number(storedChatWidth)
    if (Number.isFinite(parsedWidth) && parsedWidth >= MIN_CHAT_WIDTH) {
      chatPanelWidth.value = Math.min(
        MAX_FALLBACK_CHAT_WIDTH,
        Math.round(parsedWidth),
      )
    }
  }

  refreshLocalStorageUsage()
  window.addEventListener("keydown", handleGlobalKeydown)
  void getStoredContextFileIds().then((ids) => {
    storedContextFileIds.value = ids
  })
})

onBeforeUnmount(() => {
  stopChatResize()
  window.removeEventListener("keydown", handleGlobalKeydown)
})

function openConfig() {
  loadStoredConfig()
  confirmingClearHistory.value = false
  refreshLocalStorageUsage()
  isEditingConfig.value = true
  errorMsg.value = ""
}

function cancelEditConfig() {
  loadStoredConfig()
  confirmingClearHistory.value = false
  isEditingConfig.value = false
  errorMsg.value = ""
}

function saveConfig() {
  localStorage.setItem("pev2_ai_provider", provider.value)
  localStorage.setItem("pev2_ai_key", apiKey.value.trim())
  localStorage.setItem("pev2_ai_endpoint", endpointUrl.value.trim())

  const isCustom =
    selectedModel.value === "custom" && Boolean(customModel.value.trim())
  const recommendedModel = getRecommendedModel(provider.value)
  const modelToSave = isCustom
    ? customModel.value.trim()
    : selectedModel.value && selectedModel.value !== "custom"
      ? selectedModel.value
      : recommendedModel

  localStorage.setItem("pev2_ai_model", modelToSave)
  localStorage.setItem("pev2_ai_recommended_model", recommendedModel)
  if (isCustom) {
    localStorage.setItem("pev2_ai_is_custom_model", "true")
  } else {
    localStorage.removeItem("pev2_ai_is_custom_model")
    selectedModel.value = modelToSave
    customModel.value = ""
  }

  savedConfigExists.value = true
  isEditingConfig.value = false
  errorMsg.value = ""
  refreshLocalStorageUsage()
}

function clearConfig() {
  localStorage.removeItem("pev2_ai_provider")
  localStorage.removeItem("pev2_ai_key")
  localStorage.removeItem("pev2_ai_endpoint")
  localStorage.removeItem("pev2_ai_model")
  localStorage.removeItem("pev2_ai_is_custom_model")
  localStorage.removeItem("pev2_ai_recommended_model")

  provider.value = "gemini"
  apiKey.value = ""
  endpointUrl.value = ""
  selectedModel.value = getRecommendedModel("gemini")
  customModel.value = ""
  savedConfigExists.value = false
  isEditingConfig.value = false
  confirmingClearHistory.value = false
  analysisResult.value = ""
  chatMessages.value = []
  chatErrorMsg.value = ""
  refreshLocalStorageUsage()
}

function persistChatMessages() {
  if (!activeHistoryId.value) return
  const index = historyList.value.findIndex(
    (h) => h.id === activeHistoryId.value,
  )
  if (index !== -1) {
    historyList.value[index].chatMessages = [...chatMessages.value]
    localStorage.setItem("pev2_ai_history", JSON.stringify(historyList.value))
    refreshLocalStorageUsage()
  }
}

async function scrollChatToBottom() {
  await nextTick()
  if (chatScrollContainer.value) {
    chatScrollContainer.value.scrollTop = chatScrollContainer.value.scrollHeight
  }
}

function clearChatHistory() {
  chatMessages.value = []
  chatErrorMsg.value = ""
  persistChatMessages()
}

async function runAnalysis() {
  const modelName =
    selectedModel.value === "custom"
      ? customModel.value.trim()
      : selectedModel.value
  if (!modelName) {
    errorMsg.value = "Model name is required."
    return
  }

  if (needsApiKey.value && !apiKey.value.trim()) {
    errorMsg.value = "API Key is required."
    return
  }

  isAnalyzing.value = true
  errorMsg.value = ""
  analysisResult.value = ""
  chatMessages.value = []
  chatErrorMsg.value = ""

  try {
    const prompt = buildAnalysisPrompt(
      props.planQuery,
      props.planSource,
      attachedFiles.value,
    )

    const requestConfig = buildProviderRequest(
      provider.value,
      modelName,
      apiKey.value,
      endpointUrl.value,
      prompt,
    )

    const response = await fetch(requestConfig.url, {
      method: requestConfig.method,
      headers: requestConfig.headers,
      body: requestConfig.body,
    })

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}))
      const msg =
        errData.error?.message ||
        errData.error ||
        `HTTP error! Status: ${response.status}`
      throw new Error(msg)
    }

    const data = await response.json()
    const text = parseProviderResponse(provider.value, data)

    if (text) {
      if (attachedFiles.value.length > 0) {
        await saveContextFiles(attachedFiles.value)
        const nextIds = new Set(storedContextFileIds.value)
        for (const f of attachedFiles.value) {
          nextIds.add(f.id)
        }
        storedContextFileIds.value = nextIds
      }
      const newEntry: HistoryEntry = {
        id: Date.now().toString(),
        timestamp: new Date().toLocaleString(),
        planHash: currentPlanHash.value,
        provider: provider.value,
        model: modelName,
        result: text,
        attachedFilesCount: attachedFiles.value.length,
        attachedFileNames: attachedFiles.value.map((f) => f.name),
        attachedFilesMeta: attachedFiles.value.map((f) => ({
          id: f.id,
          name: f.name,
          size: f.size,
        })),
        chatMessages: [],
      }
      historyList.value = limitHistoryEntries(
        [newEntry, ...historyList.value],
        30,
      )
      localStorage.setItem("pev2_ai_history", JSON.stringify(historyList.value))
      refreshLocalStorageUsage()
      activeHistoryId.value = newEntry.id
      analysisResult.value = text
      showChatPanel.value = true
    } else {
      throw new Error("No analysis response returned from the AI model.")
    }
  } catch (err) {
    errorMsg.value =
      err instanceof Error
        ? err.message
        : "An unexpected error occurred during analysis."
  } finally {
    isAnalyzing.value = false
  }
}

async function sendChatMessage(presetQuestion?: string) {
  const question = (presetQuestion ?? chatInput.value).trim()
  if (!question || isChatLoading.value || !analysisResult.value) {
    return
  }

  const modelName =
    selectedModel.value === "custom"
      ? customModel.value.trim()
      : selectedModel.value
  if (!modelName) {
    chatErrorMsg.value = "Model name is required."
    return
  }

  if (needsApiKey.value && !apiKey.value.trim()) {
    chatErrorMsg.value = "API Key is required."
    return
  }

  const priorMessages = [...chatMessages.value]
  const userMessage: ChatMessage = {
    id: `user-${Date.now()}`,
    role: "user",
    content: question,
    timestamp: new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    }),
  }

  chatMessages.value.push(userMessage)
  if (!presetQuestion) {
    chatInput.value = ""
  }
  chatErrorMsg.value = ""
  isChatLoading.value = true
  persistChatMessages()
  await scrollChatToBottom()

  try {
    const prompt = buildFollowUpPrompt(
      props.planQuery,
      props.planSource,
      attachedFiles.value,
      analysisResult.value,
      priorMessages,
      question,
    )

    const requestConfig = buildProviderRequest(
      provider.value,
      modelName,
      apiKey.value,
      endpointUrl.value,
      prompt,
    )

    const response = await fetch(requestConfig.url, {
      method: requestConfig.method,
      headers: requestConfig.headers,
      body: requestConfig.body,
    })

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}))
      const msg =
        errData.error?.message ||
        errData.error ||
        `HTTP error! Status: ${response.status}`
      throw new Error(msg)
    }

    const data = await response.json()
    const replyText = parseProviderResponse(provider.value, data)

    if (replyText) {
      const assistantMessage: ChatMessage = {
        id: `assistant-${Date.now()}`,
        role: "assistant",
        content: replyText,
        timestamp: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
      }
      chatMessages.value.push(assistantMessage)
      persistChatMessages()
      await scrollChatToBottom()
    } else {
      throw new Error("No response returned from the AI model.")
    }
  } catch (err) {
    chatErrorMsg.value =
      err instanceof Error
        ? err.message
        : "An unexpected error occurred during follow-up chat."
  } finally {
    isChatLoading.value = false
  }
}

function copyToClipboard() {
  navigator.clipboard.writeText(analysisResult.value).then(() => {
    copySuccess.value = true
    setTimeout(() => {
      copySuccess.value = false
    }, 2000)
  })
}
</script>

<template>
  <div
    class="ai-analysis-container d-flex flex-column h-100 w-100 p-3 overflow-auto"
  >
    <!-- Configuration Screen -->
    <div
      v-if="!savedConfigExists || isEditingConfig"
      class="row justify-content-center my-auto"
    >
      <div class="col-md-6 col-lg-5">
        <div
          class="card shadow-lg border-0 rounded-4 ai-setup-card overflow-hidden"
        >
          <div
            class="card-header bg-gradient-primary text-white p-4 text-center border-0 position-relative"
          >
            <button
              v-if="savedConfigExists"
              type="button"
              class="btn btn-outline-light btn-sm position-absolute start-0 top-0 m-3 d-flex align-items-center gap-1.5"
              @click="cancelEditConfig"
              title="Return to AI Analyzer"
            >
              <FontAwesomeIcon :icon="faArrowLeft" />
              <span class="d-none d-sm-inline">Back</span>
            </button>

            <div class="sparkles-container mb-2">
              <FontAwesomeIcon :icon="faRobot" class="fs-1 animate-pulse" />
            </div>
            <h4 class="mb-0 fw-bold">
              {{
                savedConfigExists
                  ? "AI Settings & Configuration"
                  : "PEV2 - AI Assistant Setup"
              }}
            </h4>
            <p class="mb-0 opacity-75 small mt-1">
              Configure AI Engine & Model
            </p>
          </div>
          <div class="card-body p-4 bg-body">
            <p class="text-body-secondary small mb-4 text-center">
              Analyze Postgres execution plans directly in your browser using
              your preferred AI engine. Configuration is stored locally in your
              browser.
            </p>

            <!-- Provider Selector -->
            <div class="mb-3">
              <label
                for="providerSelect"
                class="form-label small fw-semibold text-body-secondary"
                >AI Provider</label
              >
              <select
                id="providerSelect"
                class="form-select"
                v-model="provider"
              >
                <option value="gemini">Google Gemini</option>
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic Claude</option>
                <option value="ollama">Ollama (Local LLM)</option>
              </select>
            </div>

            <!-- API Key -->
            <div class="mb-3">
              <label
                for="apiKeyInput"
                class="form-label small fw-semibold text-body-secondary"
              >
                API Key{{ provider === "ollama" ? " (Optional)" : "" }}
              </label>
              <div class="input-group">
                <span class="input-group-text bg-body-tertiary border-end-0">
                  <FontAwesomeIcon :icon="faKey" class="text-secondary" />
                </span>
                <input
                  :type="showKey ? 'text' : 'password'"
                  id="apiKeyInput"
                  class="form-control border-start-0 ps-0"
                  placeholder="Enter API key"
                  v-model="apiKey"
                  @keyup.enter="saveConfig"
                />
                <button
                  class="btn btn-outline-secondary"
                  type="button"
                  @click="showKey = !showKey"
                >
                  <FontAwesomeIcon :icon="showKey ? faLock : faKey" />
                </button>
              </div>
              <div class="form-text small mt-2" v-if="provider === 'gemini'">
                Don't have a key? Get one for free from
                <a
                  href="https://aistudio.google.com/"
                  target="_blank"
                  class="text-primary text-decoration-none"
                  >Google AI Studio</a
                >.
              </div>
              <div class="form-text small mt-2" v-if="provider === 'openai'">
                Get your key from the
                <a
                  href="https://platform.openai.com/api-keys"
                  target="_blank"
                  class="text-primary text-decoration-none"
                  >OpenAI Platform</a
                >.
              </div>
              <div class="form-text small mt-2" v-if="provider === 'anthropic'">
                Get your key from the
                <a
                  href="https://console.anthropic.com/"
                  target="_blank"
                  class="text-primary text-decoration-none"
                  >Anthropic Console</a
                >. Note: Browser requests to Anthropic's official API will
                trigger CORS blockages. You should specify a custom proxy /
                gateway endpoint URL below.
              </div>
              <div class="form-text small mt-2" v-if="provider === 'ollama'">
                Optional. Specify if your local Ollama proxy or gateway requires
                an authorization token.
              </div>
            </div>

            <!-- Custom Endpoint (Optional/Required depending on setup) -->
            <div class="mb-3">
              <label
                for="endpointInput"
                class="form-label small fw-semibold text-body-secondary"
              >
                Custom Endpoint URL{{
                  provider === "ollama" ? "" : " (Optional)"
                }}
              </label>
              <div class="input-group">
                <span class="input-group-text bg-body-tertiary border-end-0">
                  <FontAwesomeIcon :icon="faGlobe" class="text-secondary" />
                </span>
                <input
                  type="text"
                  id="endpointInput"
                  class="form-control border-start-0 ps-0"
                  :placeholder="
                    provider === 'ollama'
                      ? 'http://localhost:11434'
                      : provider === 'openai'
                        ? 'https://api.openai.com/v1/chat/completions'
                        : provider === 'anthropic'
                          ? 'https://api.anthropic.com/v1/messages'
                          : 'https://generativelanguage.googleapis.com'
                  "
                  v-model="endpointUrl"
                />
              </div>
              <div class="form-text small mt-2">
                <span v-if="provider === 'ollama'"
                  >Ensure Ollama is running and configured to accept
                  cross-origin requests.</span
                >
                <span v-else
                  >Leave blank to use the official API endpoint, or specify a
                  custom proxy/gateway URL to bypass CORS limits.</span
                >
              </div>
            </div>

            <!-- Model Selector -->
            <div class="mb-3">
              <label
                for="modelSelect"
                class="form-label small fw-semibold text-body-secondary"
                >Model</label
              >
              <select
                id="modelSelect"
                :key="provider"
                class="form-select"
                v-model="selectedModel"
              >
                <option
                  v-for="m in providerModels[provider]"
                  :key="m.value"
                  :value="m.value"
                >
                  {{ m.name }}
                </option>
              </select>
            </div>

            <!-- Custom Model Input -->
            <div class="mb-4" v-if="selectedModel === 'custom'">
              <label
                for="customModelInput"
                class="form-label small fw-semibold text-body-secondary"
                >Custom Model Name</label
              >
              <input
                type="text"
                id="customModelInput"
                class="form-control"
                placeholder="e.g. llama3:70b"
                v-model="customModel"
              />
            </div>

            <!-- Action buttons -->
            <div class="d-flex gap-2 mt-4">
              <button
                v-if="savedConfigExists"
                type="button"
                class="btn btn-outline-secondary w-50 py-2.5 rounded-3 fw-semibold d-flex align-items-center justify-content-center gap-1.5"
                @click="cancelEditConfig"
              >
                <FontAwesomeIcon :icon="faArrowLeft" />
                <span>Cancel</span>
              </button>
              <button
                class="btn btn-primary py-2.5 rounded-3 fw-semibold shadow-sm d-flex align-items-center justify-content-center gap-1.5"
                :class="{
                  'w-50': savedConfigExists,
                  'w-100': !savedConfigExists,
                }"
                @click="saveConfig"
                :disabled="needsApiKey && !apiKey.trim()"
              >
                <FontAwesomeIcon :icon="faCheck" />
                <span>{{
                  savedConfigExists ? "Update Settings" : "Save Configuration"
                }}</span>
              </button>
            </div>

            <!-- Browser Local Storage Usage Indicator -->
            <div id="localStorageUsageCard" class="mt-4 pt-3 border-top">
              <div class="bg-body-tertiary border rounded-3 p-3">
                <div
                  class="d-flex align-items-center justify-content-between gap-2 mb-2"
                >
                  <span
                    class="small fw-semibold text-body-secondary d-flex align-items-center gap-1.5"
                  >
                    <FontAwesomeIcon :icon="faDatabase" class="text-primary" />
                    <span>Browser Local Storage</span>
                  </span>
                  <span class="small font-monospace fw-semibold">
                    {{ formatFileSize(localStorageUsage.totalBytes) }} /
                    {{ formatFileSize(localStorageUsage.quotaBytes) }}
                    <span class="text-body-secondary fw-normal"
                      >({{ localStorageUsage.percentUsed }}%)</span
                    >
                  </span>
                </div>

                <div
                  class="progress mb-2"
                  style="height: 6px"
                  role="progressbar"
                  aria-label="Browser local storage usage"
                  :aria-valuenow="localStorageUsage.percentUsed"
                  aria-valuemin="0"
                  aria-valuemax="100"
                >
                  <div
                    class="progress-bar"
                    :class="storageProgressBarClass"
                    :style="{
                      width: `${Math.max(
                        localStorageUsage.totalBytes > 0 ? 2 : 0,
                        localStorageUsage.percentUsed,
                      )}%`,
                    }"
                  ></div>
                </div>

                <div
                  class="d-flex flex-wrap align-items-center justify-content-between gap-2 text-body-secondary storage-breakdown-text"
                >
                  <div class="d-flex flex-wrap gap-2 font-monospace">
                    <span>
                      AI History:
                      {{ formatFileSize(localStorageUsage.aiHistoryBytes) }}
                      ({{ localStorageUsage.historyEntriesCount }})
                    </span>
                    <span>•</span>
                    <span>
                      AI Config:
                      {{ formatFileSize(localStorageUsage.aiConfigBytes) }}
                    </span>
                    <template v-if="localStorageUsage.otherBytes > 0">
                      <span>•</span>
                      <span>
                        App Data:
                        {{ formatFileSize(localStorageUsage.otherBytes) }}
                      </span>
                    </template>
                  </div>

                  <div
                    v-if="localStorageUsage.aiHistoryBytes > 0"
                    class="d-flex align-items-center gap-2"
                  >
                    <template v-if="!confirmingClearHistory">
                      <button
                        id="clearAiHistoryBtn"
                        type="button"
                        class="btn btn-link btn-sm text-danger text-decoration-none p-0 storage-breakdown-text"
                        @click="confirmingClearHistory = true"
                      >
                        Clear AI History
                      </button>
                    </template>
                    <template v-else>
                      <button
                        id="confirmClearAiHistoryBtn"
                        type="button"
                        class="btn btn-danger btn-xs py-0 px-1.5"
                        @click="clearAllHistory"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        class="btn btn-link btn-sm text-secondary text-decoration-none p-0 storage-breakdown-text"
                        @click="confirmingClearHistory = false"
                      >
                        Cancel
                      </button>
                    </template>
                  </div>
                </div>
              </div>
            </div>

            <!-- Clear / Reset Credentials option -->
            <div
              v-if="savedConfigExists"
              class="text-center mt-3 pt-3 border-top"
            >
              <button
                type="button"
                class="btn btn-link btn-sm text-danger text-decoration-none p-0"
                @click="clearConfig"
              >
                <FontAwesomeIcon :icon="faTrash" class="me-1" />
                Reset and clear saved credentials
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Analyzer Dashboard Screen -->
    <div v-else class="d-flex flex-column h-100">
      <!-- Top Control Bar -->
      <div class="card shadow-sm border-0 rounded-3 mb-3 bg-body">
        <div
          class="card-body py-3 px-4 d-flex flex-wrap align-items-center justify-content-between gap-3"
        >
          <div class="d-flex align-items-center gap-3">
            <div
              class="bg-primary-subtle p-2.5 rounded-3 text-primary d-none d-sm-block"
            >
              <FontAwesomeIcon :icon="faRobot" class="fs-4" />
            </div>
            <div>
              <h6 class="mb-0 fw-bold">AI Plan Analyzer</h6>
              <span class="text-body-secondary small">
                Using
                {{
                  provider === "gemini"
                    ? "Gemini"
                    : provider === "openai"
                      ? "OpenAI"
                      : provider === "anthropic"
                        ? "Anthropic"
                        : "Ollama"
                }}
                ({{ selectedModel === "custom" ? customModel : selectedModel }})
              </span>
            </div>
          </div>

          <div class="d-flex align-items-center flex-wrap gap-2">
            <!-- Context Files Toggle Button -->
            <button
              class="btn btn-sm px-3 d-flex align-items-center gap-1.5"
              :class="
                showFilesPanel || attachedFiles.length > 0
                  ? 'btn-secondary text-white'
                  : 'btn-outline-secondary'
              "
              @click="showFilesPanel = !showFilesPanel"
              :disabled="isAnalyzing"
              title="Attach context files (DDL schema, postgresql.conf, table stats, etc.)"
            >
              <FontAwesomeIcon :icon="faPaperclip" />
              <span>Context Files</span>
              <span
                v-if="attachedFiles.length > 0"
                class="badge bg-primary text-white rounded-pill ms-1"
                style="font-size: 0.75rem"
              >
                {{ attachedFiles.length }}
              </span>
            </button>

            <button
              class="btn btn-primary btn-sm px-3 d-flex align-items-center gap-1.5"
              @click="runAnalysis"
              :disabled="isAnalyzing"
            >
              <FontAwesomeIcon
                :icon="isAnalyzing ? faCircleNotch : faPlay"
                :spin="isAnalyzing"
              />
              {{ isAnalyzing ? "Analyzing..." : "Analyze Plan" }}
            </button>

            <button
              class="btn btn-outline-secondary btn-sm px-3 d-flex align-items-center gap-1.5"
              @click="openConfig"
              :disabled="isAnalyzing"
              title="Inspect or change configuration"
            >
              <FontAwesomeIcon :icon="faSlidersH" />
              <span>Settings</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Hidden file input (always mounted so Add Files works whether expanded or collapsed) -->
      <input
        ref="fileInputRef"
        type="file"
        multiple
        accept=".sql,.txt,.json,.csv,.conf,.cnf,.md,.yaml,.yml,.log,text/*"
        style="display: none"
        @change="handleFileInputChange"
      />

      <!-- Supplementary Files Panel / Dropzone (Expanded) -->
      <div
        v-if="showFilesPanel"
        id="contextFilesPanel"
        class="card shadow-sm border-0 rounded-3 mb-3 bg-body"
      >
        <div class="card-body p-3">
          <div class="d-flex align-items-center justify-content-between mb-2">
            <div class="d-flex align-items-center gap-2">
              <FontAwesomeIcon :icon="faPaperclip" class="text-primary small" />
              <span class="fw-bold small">Supplementary Context Files</span>
              <span
                class="text-body-secondary small"
                v-if="attachedFiles.length > 0"
              >
                ({{ attachedFiles.length }} file{{
                  attachedFiles.length === 1 ? "" : "s"
                }}
                • {{ formatFileSize(totalAttachedSize) }})
              </span>
            </div>
            <div class="d-flex align-items-center gap-2">
              <button
                class="btn btn-outline-primary btn-sm py-1 px-2.5 d-flex align-items-center gap-1.5"
                @click="triggerFileInput"
                :disabled="isAnalyzing"
              >
                <FontAwesomeIcon :icon="faUpload" />
                <span class="small">Add Files</span>
              </button>
              <button
                v-if="attachedFiles.length > 0"
                class="btn btn-outline-danger btn-sm py-1 px-2 d-flex align-items-center gap-1"
                @click="clearAllFiles"
                :disabled="isAnalyzing"
                title="Remove all attached files"
              >
                <FontAwesomeIcon :icon="faTrash" />
                <span class="small">Clear All</span>
              </button>
              <button
                type="button"
                class="btn btn-outline-secondary btn-sm py-1 px-2 d-flex align-items-center gap-1"
                @click="showFilesPanel = false"
                title="Collapse upload dropzone"
              >
                <FontAwesomeIcon :icon="faChevronUp" class="small" />
              </button>
            </div>
          </div>

          <!-- Drag and drop zone -->
          <div
            class="dropzone-container p-3 rounded-3 text-center border border-2 border-dashed transition"
            :class="{
              'border-primary bg-primary-subtle': isDragging,
              'border-secondary-subtle bg-body-tertiary': !isDragging,
            }"
            @dragover.prevent="isDragging = true"
            @dragleave.prevent="isDragging = false"
            @drop.prevent="handleDrop"
            @click="triggerFileInput"
            style="cursor: pointer"
          >
            <div
              class="d-flex align-items-center justify-content-center gap-2 text-body-secondary small"
            >
              <FontAwesomeIcon :icon="faUpload" class="text-primary" />
              <span>
                Drop schema (<strong>.sql</strong>), config
                (<strong>.conf</strong>), table stats
                (<strong>.json/.txt</strong>) here or
                <strong class="text-primary">browse</strong> (max 2MB per file,
                8MB total)
              </span>
            </div>
          </div>

          <!-- Uploaded files list / chips -->
          <div
            v-if="attachedFiles.length > 0"
            id="uploadedContextFilesList"
            class="mt-3 pt-2 border-top"
          >
            <div class="small fw-semibold text-body-secondary mb-2">
              Uploaded Files ({{ attachedFiles.length }}) — view or download any
              attached file
            </div>
            <div class="d-flex flex-wrap gap-2">
              <div
                v-for="file in attachedFiles"
                :key="file.id"
                class="context-file-chip badge bg-body-secondary text-body border d-flex align-items-center gap-1.5 py-1.5 px-2.5 rounded-pill"
                :class="{
                  'border-primary bg-primary-subtle text-primary-emphasis':
                    previewedFile?.id === file.id,
                }"
              >
                <button
                  type="button"
                  class="btn btn-link btn-sm p-0 border-0 text-decoration-none text-reset d-flex align-items-center gap-1.5"
                  :title="`View ${file.name} (${formatFileSize(file.size)}, ${getLineCount(file.content)} lines)`"
                  @click="viewContextFile(file)"
                >
                  <FontAwesomeIcon
                    :icon="file.name.endsWith('.sql') ? faFileCode : faFileAlt"
                    class="text-primary"
                  />
                  <span class="fw-medium">{{ file.name }}</span>
                  <span class="text-body-secondary small font-monospace">
                    ({{ formatFileSize(file.size) }} •
                    {{ getLineCount(file.content) }} lines)
                  </span>
                </button>
                <button
                  type="button"
                  class="btn btn-link btn-sm p-0 px-1 border-0 text-secondary context-file-action-btn"
                  aria-label="View file"
                  :title="`View ${file.name}`"
                  @click.stop="viewContextFile(file)"
                >
                  <FontAwesomeIcon :icon="faEye" class="small" />
                </button>
                <button
                  type="button"
                  class="btn btn-link btn-sm p-0 px-1 border-0 text-secondary context-file-action-btn"
                  aria-label="Download file"
                  :title="`Download ${file.name}`"
                  @click.stop="downloadContextFile(file)"
                >
                  <FontAwesomeIcon :icon="faDownload" class="small" />
                </button>
                <button
                  type="button"
                  class="btn-close btn-close-xs ms-1"
                  aria-label="Remove"
                  @click.stop="removeFile(file.id)"
                  :disabled="isAnalyzing"
                  style="font-size: 0.55rem"
                ></button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Compact Uploaded Context Files Summary Bar (when upload panel is collapsed) -->
      <div
        v-else-if="attachedFiles.length > 0"
        id="attachedFilesSummaryBar"
        class="card shadow-sm border-0 rounded-3 mb-3 bg-body"
      >
        <div
          class="card-body py-2 px-3 d-flex flex-wrap align-items-center justify-content-between gap-2"
        >
          <div class="d-flex flex-wrap align-items-center gap-2">
            <span
              class="small fw-semibold text-body-secondary d-flex align-items-center gap-1.5"
            >
              <FontAwesomeIcon :icon="faPaperclip" class="text-primary" />
              <span>Uploaded Context Files ({{ attachedFiles.length }}):</span>
            </span>
            <div
              v-for="file in attachedFiles"
              :key="file.id"
              class="context-file-chip badge bg-body-secondary text-body border d-flex align-items-center gap-1.5 py-1 px-2.5 rounded-pill"
              :class="{
                'border-primary bg-primary-subtle text-primary-emphasis':
                  previewedFile?.id === file.id,
              }"
            >
              <button
                type="button"
                class="btn btn-link btn-sm p-0 border-0 text-decoration-none text-reset d-flex align-items-center gap-1.5"
                :title="`View ${file.name} (${formatFileSize(file.size)}, ${getLineCount(file.content)} lines)`"
                @click="viewContextFile(file)"
              >
                <FontAwesomeIcon
                  :icon="file.name.endsWith('.sql') ? faFileCode : faFileAlt"
                  class="text-primary"
                />
                <span class="fw-medium">{{ file.name }}</span>
                <span class="text-body-secondary small font-monospace"
                  >({{ formatFileSize(file.size) }})</span
                >
              </button>
              <button
                type="button"
                class="btn btn-link btn-sm p-0 px-1 border-0 text-secondary context-file-action-btn"
                aria-label="View file"
                :title="`View ${file.name}`"
                @click.stop="viewContextFile(file)"
              >
                <FontAwesomeIcon :icon="faEye" class="small" />
              </button>
              <button
                type="button"
                class="btn btn-link btn-sm p-0 px-1 border-0 text-secondary context-file-action-btn"
                aria-label="Download file"
                :title="`Download ${file.name}`"
                @click.stop="downloadContextFile(file)"
              >
                <FontAwesomeIcon :icon="faDownload" class="small" />
              </button>
              <button
                type="button"
                class="btn-close btn-close-xs ms-1"
                aria-label="Remove"
                @click.stop="removeFile(file.id)"
                :disabled="isAnalyzing"
                style="font-size: 0.55rem"
              ></button>
            </div>
          </div>
          <div class="d-flex align-items-center gap-1.5">
            <button
              type="button"
              class="btn btn-outline-primary btn-sm py-0.5 px-2 small d-flex align-items-center gap-1"
              @click="triggerFileInput"
              :disabled="isAnalyzing"
            >
              <FontAwesomeIcon :icon="faUpload" />
              <span>Add</span>
            </button>
            <button
              type="button"
              class="btn btn-outline-secondary btn-sm py-0.5 px-2 small d-flex align-items-center gap-1"
              @click="showFilesPanel = true"
              title="Expand context files upload panel"
            >
              <FontAwesomeIcon :icon="faChevronDown" />
            </button>
          </div>
        </div>
      </div>

      <!-- Uploaded Context File Viewer Modal -->
      <div
        v-if="previewedFile"
        id="contextFilePreview"
        class="context-file-modal-backdrop d-flex align-items-center justify-content-center p-3"
        role="dialog"
        aria-modal="true"
        :aria-label="`Viewing ${previewedFile.name}`"
        @click.self="closeFilePreview"
      >
        <div
          class="card shadow-lg border rounded-3 bg-body overflow-hidden context-file-modal-dialog d-flex flex-column"
        >
          <div
            class="card-header py-2.5 px-3 bg-body-tertiary border-bottom d-flex flex-wrap align-items-center justify-content-between gap-2"
          >
            <div class="d-flex align-items-center gap-2 min-w-0">
              <FontAwesomeIcon
                :icon="
                  previewedFile.name.endsWith('.sql') ? faFileCode : faFileAlt
                "
                class="text-primary"
              />
              <span class="fw-semibold small text-truncate">{{
                previewedFile.name
              }}</span>
              <span
                class="text-body-secondary small font-monospace flex-shrink-0"
              >
                {{ formatFileSize(previewedFile.size) }} •
                {{ getLineCount(previewedFile.content) }} lines
              </span>
            </div>
            <div class="d-flex align-items-center gap-2">
              <button
                id="copyContextFileBtn"
                type="button"
                class="btn btn-outline-secondary btn-sm py-1 px-2 d-flex align-items-center gap-1"
                @click="copyPreviewedFile"
                title="Copy full file contents"
              >
                <FontAwesomeIcon
                  :icon="previewCopySuccess ? faCheck : faCopy"
                  :class="{ 'text-success': previewCopySuccess }"
                />
                <span class="small">{{
                  previewCopySuccess ? "Copied!" : "Copy"
                }}</span>
              </button>
              <button
                id="downloadContextFileBtn"
                type="button"
                class="btn btn-outline-primary btn-sm py-1 px-2 d-flex align-items-center gap-1"
                @click="downloadContextFile(previewedFile)"
                :title="`Download ${previewedFile.name}`"
              >
                <FontAwesomeIcon :icon="faDownload" />
                <span class="small">Download</span>
              </button>
              <button
                type="button"
                class="btn btn-link btn-sm text-secondary text-decoration-none p-1"
                @click="closeFilePreview"
                title="Close file viewer"
              >
                <FontAwesomeIcon :icon="faTimes" />
              </button>
            </div>
          </div>
          <pre
            class="context-file-preview-body m-0 p-3 bg-body font-monospace small flex-grow-1"
            >{{ previewedFileText }}</pre>
        </div>
      </div>

      <!-- Main Workspace -->
      <div class="flex-grow-1 overflow-hidden d-flex gap-3 position-relative">
        <!-- Sidebar: History List -->
        <div
          class="border-end flex-shrink-0 bg-body-tertiary d-flex flex-column rounded-3 overflow-hidden shadow-sm"
          style="width: 250px"
          v-if="filteredHistory.length > 0"
        >
          <div
            class="px-3 py-2.5 border-bottom fw-bold small text-body-secondary bg-body"
          >
            Previous Executions ({{ filteredHistory.length }})
          </div>
          <div
            class="flex-grow-1 overflow-auto p-2 list-group list-group-flush"
          >
            <div
              v-for="entry in filteredHistory"
              :key="entry.id"
              class="list-group-item list-group-item-action border rounded-3 mb-2 p-2.5 position-relative history-item"
              :class="{ active: activeHistoryId === entry.id }"
              @click="selectHistoryEntry(entry.id)"
              style="cursor: pointer"
            >
              <div class="d-flex justify-content-between align-items-start">
                <div
                  class="fw-semibold small text-truncate pe-4"
                  style="max-width: 180px"
                >
                  {{ entry.model }}
                </div>
                <button
                  class="btn btn-link btn-xs p-0 text-danger border-0 position-absolute end-0 top-0 mt-2.5 me-2 delete-btn"
                  @click.stop="deleteHistoryEntry(entry.id)"
                  title="Delete this execution"
                >
                  <FontAwesomeIcon :icon="faTrash" class="small" />
                </button>
              </div>
              <div
                class="text-body-secondary small mt-1 font-monospace"
                style="font-size: 0.85em"
              >
                {{ entry.timestamp }}
              </div>
              <div
                v-if="entry.attachedFilesCount || entry.chatMessages?.length"
                class="d-flex flex-wrap align-items-center gap-2 mt-1 font-monospace"
                style="font-size: 0.8em"
              >
                <span
                  v-if="entry.attachedFilesCount"
                  class="text-primary small d-flex align-items-center gap-1"
                  :title="
                    entry.attachedFileNames?.length
                      ? `Context files: ${entry.attachedFileNames.join(', ')}`
                      : undefined
                  "
                >
                  <FontAwesomeIcon :icon="faPaperclip" />
                  <span
                    >{{ entry.attachedFilesCount }} file{{
                      entry.attachedFilesCount === 1 ? "" : "s"
                    }}</span
                  >
                </span>
                <span
                  v-if="entry.chatMessages?.length"
                  class="text-secondary small d-flex align-items-center gap-1"
                >
                  <FontAwesomeIcon :icon="faComments" />
                  <span>{{ entry.chatMessages.length }}</span>
                </span>
              </div>
              <div
                v-if="entry.attachedFileNames && entry.attachedFileNames.length"
                class="text-body-secondary mt-1 text-truncate history-context-files"
                :title="entry.attachedFileNames.join(', ')"
              >
                {{ entry.attachedFileNames.join(", ") }}
              </div>
            </div>
          </div>
        </div>

        <!-- Split Workspace: Report + Resizable Follow-Up Chat -->
        <div
          ref="workspaceSplitContainer"
          class="ai-workspace-split flex-grow-1 overflow-hidden d-flex position-relative"
          :class="{ 'is-resizing-chat': isResizingChat }"
        >
          <!-- Main Display Column -->
          <div
            class="ai-report-column flex-grow-1 overflow-hidden d-flex flex-column"
          >
            <!-- Error Alert -->
            <div
              v-if="errorMsg"
              class="alert alert-danger d-flex align-items-center border-0 shadow-sm mb-3"
              role="alert"
            >
              <FontAwesomeIcon :icon="faExclamationCircle" class="fs-4 me-3" />
              <div>
                <h6 class="alert-heading mb-1 fw-bold">Analysis Failed</h6>
                <p class="mb-0 small">{{ errorMsg }}</p>
              </div>
            </div>

            <!-- Result Box / Welcome state -->
            <div
              class="flex-grow-1 card border-0 shadow-sm overflow-hidden bg-body d-flex flex-column"
            >
              <!-- Welcome instructions / No analysis yet -->
              <div
                v-if="!analysisResult && !isAnalyzing"
                class="my-auto text-center p-5"
              >
                <div class="text-primary-subtle mb-4">
                  <FontAwesomeIcon
                    :icon="faRobot"
                    class="display-1 opacity-25"
                  />
                </div>
                <h5 class="fw-bold mb-2">Ready to Analyze</h5>
                <p class="text-body-secondary mx-auto" style="max-width: 480px">
                  Click the
                  <strong class="text-primary">Analyze Plan</strong> button
                  above to ask the AI engine to highlight key bottlenecks,
                  suggest appropriate indices, and provide performance
                  optimization recommendations.
                  <span
                    v-if="attachedFiles.length > 0"
                    class="d-block mt-2 text-primary fw-semibold"
                  >
                    <FontAwesomeIcon :icon="faPaperclip" class="me-1" />
                    {{ attachedFiles.length }} context file{{
                      attachedFiles.length === 1 ? "" : "s"
                    }}
                    will be included in the analysis.
                  </span>
                </p>
              </div>

              <!-- Loading state -->
              <div v-if="isAnalyzing" class="my-auto text-center p-5">
                <div class="spinner-pulse-container mb-4">
                  <FontAwesomeIcon
                    :icon="faCircleNotch"
                    class="display-3 text-primary spinner-animation"
                    spin
                  />
                </div>
                <h5 class="fw-bold mb-2">Analyzing Execution Plan</h5>
                <p
                  class="text-body-secondary mx-auto animate-pulse"
                  style="max-width: 320px"
                >
                  Requesting AI recommendation, analyzing index layouts and
                  query semantics...
                </p>
              </div>

              <!-- Finished state -->
              <div
                v-if="analysisResult && !isAnalyzing"
                class="d-flex flex-column h-100"
              >
                <div
                  class="card-header bg-body border-bottom py-2.5 px-4 d-flex flex-wrap align-items-center justify-content-between gap-2"
                >
                  <div class="d-flex align-items-center gap-2">
                    <div class="status-indicator bg-success"></div>
                    <span class="fw-semibold small text-body-secondary"
                      >Optimization Report</span
                    >
                  </div>
                  <div class="d-flex align-items-center gap-2">
                    <button
                      class="btn btn-outline-secondary btn-sm d-flex align-items-center gap-1.5"
                      @click="copyToClipboard"
                    >
                      <FontAwesomeIcon
                        :icon="copySuccess ? faCheck : faCopy"
                        :class="{ 'text-success': copySuccess }"
                      />
                      {{ copySuccess ? "Copied!" : "Copy Report" }}
                    </button>
                    <button
                      id="toggleChatBtn"
                      class="btn btn-sm d-flex align-items-center gap-1.5"
                      :class="
                        showChatPanel ? 'btn-primary' : 'btn-outline-primary'
                      "
                      @click="showChatPanel = !showChatPanel"
                      title="Toggle Follow-Up Chat Side Panel"
                    >
                      <FontAwesomeIcon :icon="faComments" />
                      <span>Ask AI</span>
                      <span
                        v-if="chatMessages.length > 0"
                        class="badge rounded-pill ms-1"
                        :class="
                          showChatPanel
                            ? 'bg-white text-primary'
                            : 'bg-primary text-white'
                        "
                        style="font-size: 0.7rem"
                      >
                        {{ chatMessages.length }}
                      </span>
                    </button>
                  </div>
                </div>
                <div
                  v-if="
                    activeReportContextFiles.length > 0 ||
                    (activeHistoryEntry?.attachedFilesCount || 0) > 0
                  "
                  id="reportContextFilesBar"
                  class="px-4 py-2 bg-body-tertiary border-bottom d-flex flex-wrap align-items-center gap-2 small"
                >
                  <span
                    class="text-body-secondary fw-semibold d-flex align-items-center gap-1.5"
                  >
                    <FontAwesomeIcon :icon="faPaperclip" class="text-primary" />
                    <span>Context files used:</span>
                  </span>
                  <template v-if="activeReportContextFiles.length > 0">
                    <div
                      v-for="file in activeReportContextFiles"
                      :key="file.id || file.name"
                      class="context-file-chip badge bg-body text-body border rounded-pill py-1 px-2.5 d-inline-flex align-items-center gap-1.5 fw-normal"
                      :title="
                        isFileContentAvailable(file)
                          ? `View or download ${file.name}`
                          : `${file.name} (file contents were not saved for this older execution)`
                      "
                    >
                      <button
                        v-if="isFileContentAvailable(file)"
                        type="button"
                        class="btn btn-link btn-sm p-0 border-0 text-decoration-none text-reset d-inline-flex align-items-center gap-1.5"
                        @click="viewContextFile(file)"
                      >
                        <FontAwesomeIcon
                          :icon="
                            file.name.endsWith('.sql') ? faFileCode : faFileAlt
                          "
                          class="text-primary"
                        />
                        <span>{{ file.name }}</span>
                        <span
                          v-if="file.size !== undefined"
                          class="text-body-secondary font-monospace"
                        >
                          ({{ formatFileSize(file.size) }})
                        </span>
                      </button>
                      <span
                        v-else
                        class="d-inline-flex align-items-center gap-1.5 text-body-secondary"
                      >
                        <FontAwesomeIcon
                          :icon="
                            file.name.endsWith('.sql') ? faFileCode : faFileAlt
                          "
                          class="text-primary opacity-75"
                        />
                        <span>{{ file.name }}</span>
                        <span
                          v-if="file.size !== undefined"
                          class="font-monospace"
                        >
                          ({{ formatFileSize(file.size) }})
                        </span>
                      </span>
                      <template v-if="isFileContentAvailable(file)">
                        <button
                          type="button"
                          class="btn btn-link btn-sm p-0 px-1 border-0 text-secondary context-file-action-btn"
                          aria-label="View file"
                          :title="`View ${file.name}`"
                          @click.stop="viewContextFile(file)"
                        >
                          <FontAwesomeIcon :icon="faEye" class="small" />
                        </button>
                        <button
                          type="button"
                          class="btn btn-link btn-sm p-0 px-1 border-0 text-secondary context-file-action-btn"
                          aria-label="Download file"
                          :title="`Download ${file.name}`"
                          @click.stop="downloadContextFile(file)"
                        >
                          <FontAwesomeIcon :icon="faDownload" class="small" />
                        </button>
                      </template>
                    </div>
                  </template>
                  <span v-else class="text-body-secondary">
                    {{ activeHistoryEntry?.attachedFilesCount }} file{{
                      activeHistoryEntry?.attachedFilesCount === 1 ? "" : "s"
                    }}
                    included
                  </span>
                </div>
                <div
                  class="card-body p-4 overflow-auto markdown-body"
                  v-html="parseMarkdown(analysisResult)"
                ></div>
              </div>
            </div>
          </div>

          <!-- Draggable Resize Handle -->
          <div
            v-if="analysisResult && !isAnalyzing && showChatPanel"
            id="chatResizeHandle"
            class="chat-resize-handle flex-shrink-0 d-flex align-items-center justify-content-center"
            :class="{ active: isResizingChat }"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize follow-up chat panel"
            :aria-valuemin="MIN_CHAT_WIDTH"
            :aria-valuemax="MAX_FALLBACK_CHAT_WIDTH"
            :aria-valuenow="chatPanelWidth"
            tabindex="0"
            title="Drag to resize chat panel (double-click to reset)"
            @mousedown.prevent="startChatResize"
            @touchstart.prevent="startChatResize"
            @dblclick="resetChatWidth"
            @keydown="handleChatResizeKeydown"
          >
            <div class="chat-resize-grip"></div>
          </div>

          <!-- Right Side Panel: Interactive Follow-Up Chat -->
          <div
            v-if="analysisResult && !isAnalyzing && showChatPanel"
            id="aiChatSidePanel"
            ref="chatPanelRef"
            class="chat-side-panel flex-shrink-0 card border-0 shadow-sm bg-body d-flex flex-column overflow-hidden"
            :style="{ width: `${chatPanelWidth}px` }"
          >
            <!-- Chat Header -->
            <div
              class="card-header bg-body border-bottom py-2.5 px-3 d-flex align-items-center justify-content-between"
            >
              <div class="d-flex align-items-center gap-2">
                <FontAwesomeIcon :icon="faComments" class="text-primary" />
                <span class="fw-bold small">Follow-Up Chat</span>
                <span
                  v-if="chatMessages.length > 0"
                  class="badge bg-primary-subtle text-primary rounded-pill"
                  style="font-size: 0.7rem"
                >
                  {{ chatMessages.length }}
                </span>
              </div>
              <div class="d-flex align-items-center gap-1">
                <button
                  id="expandChatBtn"
                  type="button"
                  class="btn btn-link btn-sm text-secondary text-decoration-none p-1"
                  @click="toggleExpandChatPanel"
                  :title="
                    isChatExpanded
                      ? 'Restore chat panel width'
                      : 'Expand chat panel width'
                  "
                >
                  <FontAwesomeIcon
                    :icon="isChatExpanded ? faCompressAlt : faExpandAlt"
                    class="small"
                  />
                </button>
                <button
                  v-if="chatMessages.length > 0"
                  type="button"
                  class="btn btn-link btn-sm text-secondary text-decoration-none p-1"
                  @click="clearChatHistory"
                  :disabled="isChatLoading"
                  title="Clear conversation history"
                >
                  <FontAwesomeIcon :icon="faTrash" class="small" />
                </button>
                <button
                  type="button"
                  class="btn btn-link btn-sm text-secondary text-decoration-none p-1"
                  @click="showChatPanel = false"
                  title="Hide chat panel"
                >
                  <FontAwesomeIcon :icon="faTimes" />
                </button>
              </div>
            </div>

            <!-- Chat Messages Area -->
            <div
              ref="chatScrollContainer"
              class="card-body p-3 chat-messages-scroll flex-grow-1 d-flex flex-column gap-3 bg-body-tertiary"
            >
              <!-- Empty State + Suggested Prompts -->
              <div
                v-if="chatMessages.length === 0 && !isChatLoading"
                class="my-auto text-center px-2"
              >
                <div class="text-primary mb-2 opacity-50">
                  <FontAwesomeIcon :icon="faComments" class="fs-2" />
                </div>
                <h6 class="fw-semibold small mb-1">
                  Ask About These Analysis Results
                </h6>
                <p
                  class="text-body-secondary small mb-3"
                  style="font-size: 12px"
                >
                  Have questions about a specific plan node, index suggestion,
                  or query rewrite? Ask a follow-up question below.
                </p>
                <div class="d-flex flex-column gap-1.5 text-start">
                  <button
                    v-for="suggestion in suggestedQuestions"
                    :key="suggestion"
                    type="button"
                    class="btn btn-outline-secondary btn-sm text-start py-1.5 px-2.5 rounded-3 suggestion-chip"
                    @click="sendChatMessage(suggestion)"
                  >
                    {{ suggestion }}
                  </button>
                </div>
              </div>

              <!-- Message Thread -->
              <div
                v-for="msg in chatMessages"
                :key="msg.id"
                class="d-flex flex-column chat-message-row w-100"
                :class="
                  msg.role === 'user' ? 'align-items-end' : 'align-items-start'
                "
              >
                <div
                  class="chat-bubble rounded-3 px-3 py-2 shadow-xs"
                  :class="
                    msg.role === 'user'
                      ? 'bg-primary text-white chat-bubble-user'
                      : 'bg-body border chat-bubble-assistant markdown-body'
                  "
                >
                  <template v-if="msg.role === 'user'">
                    <div class="small" style="white-space: pre-wrap">
                      {{ msg.content }}
                    </div>
                  </template>
                  <template v-else>
                    <div
                      class="chat-markdown-content"
                      v-html="parseMarkdown(msg.content)"
                    ></div>
                  </template>
                </div>
                <span
                  class="text-body-secondary mt-1 px-1"
                  style="font-size: 0.7rem"
                >
                  {{ msg.role === "user" ? "You" : "AI Assistant" }} •
                  {{ msg.timestamp }}
                </span>
              </div>

              <!-- Loading Indicator -->
              <div
                v-if="isChatLoading"
                class="d-flex align-items-center gap-2 text-body-secondary small bg-body border rounded-3 px-3 py-2 align-self-start"
              >
                <FontAwesomeIcon
                  :icon="faCircleNotch"
                  class="text-primary"
                  spin
                />
                <span>Thinking...</span>
              </div>

              <!-- Chat Error Alert -->
              <div
                v-if="chatErrorMsg"
                class="alert alert-danger py-2 px-3 mb-0 small d-flex align-items-center gap-2"
                role="alert"
              >
                <FontAwesomeIcon :icon="faExclamationCircle" />
                <span>{{ chatErrorMsg }}</span>
              </div>
            </div>

            <!-- Chat Input Footer -->
            <div class="card-footer bg-body border-top p-2.5">
              <div
                v-if="attachedFiles.length > 0"
                id="chatContextFilesBar"
                class="d-flex align-items-center gap-1.5 text-body-secondary mb-2 px-1 small text-truncate"
                :title="`Uploaded files in chat context: ${attachedFiles.map((f) => f.name).join(', ')}`"
              >
                <FontAwesomeIcon
                  :icon="faPaperclip"
                  class="text-primary flex-shrink-0"
                />
                <span class="text-truncate">
                  In context:
                  {{ attachedFiles.map((f) => f.name).join(", ") }}
                </span>
              </div>
              <div class="input-group">
                <textarea
                  id="chatInput"
                  v-model="chatInput"
                  class="form-control form-control-sm chat-textarea"
                  rows="2"
                  placeholder="Ask a follow-up question... (Enter to send)"
                  :disabled="isChatLoading"
                  @keydown.enter.exact.prevent="sendChatMessage()"
                ></textarea>
                <button
                  id="sendChatBtn"
                  type="button"
                  class="btn btn-primary px-3 d-flex align-items-center justify-content-center"
                  :disabled="isChatLoading || !chatInput.trim()"
                  @click="sendChatMessage()"
                  title="Send message"
                >
                  <FontAwesomeIcon
                    :icon="isChatLoading ? faCircleNotch : faPaperPlane"
                    :spin="isChatLoading"
                  />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.bg-gradient-primary {
  background: linear-gradient(135deg, #00b5e2 0%, #008caf 100%);
}

.ai-setup-card {
  border: 1px solid rgba(0, 181, 226, 0.15);
  box-shadow: 0 1rem 3rem rgba(0, 0, 0, 0.08) !important;
}

.animate-pulse {
  animation: pulse 2s infinite ease-in-out;
}

.spinner-animation {
  animation: spin 1.2s infinite linear;
}

.status-indicator {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.gap-1\.5 {
  gap: 0.375rem;
}

.dropzone-container {
  transition: all 0.2s ease-in-out;

  &:hover {
    border-color: var(--bs-primary) !important;
    background-color: var(--bs-primary-bg-subtle) !important;
  }
}

@keyframes pulse {
  0%,
  100% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1.08);
    opacity: 0.8;
  }
}

.markdown-body {
  line-height: 1.6;
  font-size: 13.5px;
  color: var(--bs-body-color);
  min-width: 0;
  overflow-wrap: break-word;

  :deep(h1),
  :deep(h2),
  :deep(h3),
  :deep(h4) {
    color: var(--bs-body-color);
  }

  :deep(p) {
    margin-bottom: 1rem;
  }

  :deep(pre) {
    font-size: 12px;
    max-width: 100%;
    overflow-x: auto;
  }

  :deep(code) {
    overflow-wrap: anywhere;
  }

  :deep(pre code) {
    overflow-wrap: normal;
    white-space: pre;
  }

  :deep(table) {
    display: block;
    max-width: 100%;
    overflow-x: auto;
  }

  :deep(ul) {
    margin-bottom: 1rem;
  }

  :deep(li) {
    margin-bottom: 0.25rem;
  }
}

.history-item {
  transition: all 0.2s ease;
  background-color: var(--bs-body-bg);
  border-color: var(--bs-border-color) !important;

  &:hover {
    background-color: var(--bs-tertiary-bg);

    .delete-btn {
      opacity: 1;
    }
  }

  &.active {
    background-color: var(--bs-primary-bg-subtle) !important;
    border-color: var(--bs-primary-border-subtle) !important;
    color: var(--bs-primary-text-emphasis) !important;

    .text-body-secondary {
      color: var(--bs-primary-text-emphasis) !important;
      opacity: 0.8;
    }
  }
}

.delete-btn {
  opacity: 0.3;
  transition: opacity 0.2s ease;

  &:hover {
    opacity: 1 !important;
  }
}

.ai-workspace-split {
  min-width: 0;

  &.is-resizing-chat {
    user-select: none;
    cursor: col-resize;
  }
}

.ai-report-column {
  min-width: 0;
}

.chat-resize-handle {
  width: 12px;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  outline: none;

  .chat-resize-grip {
    width: 4px;
    height: 44px;
    border-radius: 999px;
    background-color: var(--bs-border-color);
    transition:
      background-color 0.15s ease,
      height 0.15s ease;
  }

  &:hover .chat-resize-grip,
  &:focus-visible .chat-resize-grip,
  &.active .chat-resize-grip {
    background-color: var(--bs-primary);
    height: 64px;
  }
}

.chat-side-panel {
  min-width: 300px;
  max-width: min(85%, calc(100% - 220px));
}

.chat-messages-scroll {
  overflow-y: auto;
  overflow-x: hidden;
  min-width: 0;
}

.chat-message-row {
  min-width: 0;
  max-width: 100%;
}

.chat-bubble {
  max-width: 96%;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;

  &.chat-bubble-assistant {
    max-width: 100%;

    :deep(p:last-child) {
      margin-bottom: 0;
    }
  }
}

.chat-markdown-content {
  min-width: 0;
  max-width: 100%;
}

.suggestion-chip {
  font-size: 12px;
  background-color: var(--bs-body-bg);

  &:hover {
    border-color: var(--bs-primary);
    color: var(--bs-primary);
    background-color: var(--bs-primary-bg-subtle);
  }
}

.chat-textarea {
  resize: none;
  font-size: 13px;
}

.context-file-chip {
  transition: border-color 0.15s ease;

  &:hover {
    border-color: var(--bs-primary) !important;
  }
}

.context-file-action-btn {
  line-height: 1;

  &:hover {
    color: var(--bs-primary) !important;
  }
}

.context-file-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1055;
  background-color: rgba(0, 0, 0, 0.55);
}

.context-file-modal-dialog {
  width: min(900px, 94vw);
  max-height: 82vh;
}

pre.context-file-preview-body {
  max-height: 68vh;
  overflow: auto;
  white-space: pre;
  font-size: 12px;
  line-height: 1.5;
}

.history-context-files {
  font-size: 0.75rem;
}

.storage-breakdown-text {
  font-size: 0.75rem;
}
</style>
