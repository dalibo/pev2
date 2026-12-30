import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { createApp, nextTick } from "vue"

import AiAnalysis from "@/components/AiAnalysis.vue"
import { clearMemoryContextStore } from "@/services/ai-context-storage"

describe("AiAnalysis Component Lifecycle & UI Tests", () => {
  let container: HTMLDivElement
  let app: ReturnType<typeof createApp> | null = null

  beforeEach(() => {
    localStorage.clear()
    clearMemoryContextStore()
    container = document.createElement("div")
    document.body.appendChild(container)
    vi.restoreAllMocks()
  })

  afterEach(() => {
    if (app) {
      app.unmount()
      app = null
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container)
    }
  })

  function mountComponent(
    props = {
      planSource: "Seq Scan on users",
      planQuery: "SELECT * FROM users;",
    },
  ) {
    app = createApp(AiAnalysis, props)
    app.mount(container)
    return container
  }

  function unmountComponent() {
    if (app) {
      app.unmount()
      app = null
    }
  }

  function getNormalizedText(el: HTMLElement): string {
    return (el.textContent || "").replace(/\s+/g, " ").trim()
  }

  test("renders setup card when no saved configuration exists", async () => {
    const el = mountComponent()
    await nextTick()

    const text = getNormalizedText(el)
    expect(text).toContain("PEV2 - AI Assistant Setup")
    expect(text).toContain("AI Provider")
    expect(text).toContain("Save Configuration")
  })

  test("loads saved configuration and displays analyzer dashboard on mount", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-gemini-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")
    localStorage.setItem("pev2_ai_recommended_model", "gemini-helium")

    const el = mountComponent()
    await nextTick()

    const text = getNormalizedText(el)
    expect(text).toContain("AI Plan Analyzer")
    expect(text).toContain("Using Gemini (gemini-3.8-flash)")
    expect(text).toContain("Analyze Plan")
    expect(text).toContain("Settings")
  })

  test("opens settings panel without wiping stored credentials and cancels cleanly", async () => {
    localStorage.setItem("pev2_ai_provider", "openai")
    localStorage.setItem("pev2_ai_key", "sk-saved-key")
    localStorage.setItem("pev2_ai_model", "gpt-4o-mini")
    localStorage.setItem("pev2_ai_recommended_model", "gpt-6.2-sol")

    const el = mountComponent()
    await nextTick()

    // 1. Click Settings button
    const settingsBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Settings"),
    )
    expect(settingsBtn).toBeDefined()
    settingsBtn?.click()
    await nextTick()

    // Should now be on configuration screen in edit mode
    let text = getNormalizedText(el)
    expect(text).toContain("AI Settings & Configuration")
    expect(text).toContain("Update Settings")
    expect(text).toContain("Cancel")

    // Input fields should contain the saved key
    const keyInput = el.querySelector("#apiKeyInput") as HTMLInputElement
    expect(keyInput?.value).toBe("sk-saved-key")

    // Modify the key in the input
    keyInput.value = "sk-changed-uncommitted"
    keyInput.dispatchEvent(new Event("input"))
    await nextTick()

    // 2. Click Cancel button
    const cancelBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Cancel"),
    )
    expect(cancelBtn).toBeDefined()
    cancelBtn?.click()
    await nextTick()

    // Should return to dashboard
    text = getNormalizedText(el)
    expect(text).toContain("AI Plan Analyzer")
    expect(text).toContain("Using OpenAI (gpt-4o-mini)")

    // LocalStorage should remain unchanged
    expect(localStorage.getItem("pev2_ai_key")).toBe("sk-saved-key")
  })

  test("saves updated configuration and updates dashboard", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "old-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")

    const el = mountComponent()
    await nextTick()

    // Open settings
    const settingsBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Settings"),
    )
    settingsBtn?.click()
    await nextTick()

    // Update key
    const keyInput = el.querySelector("#apiKeyInput") as HTMLInputElement
    keyInput.value = "new-updated-key"
    keyInput.dispatchEvent(new Event("input"))
    await nextTick()

    // Click Update Settings
    const updateBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Update Settings"),
    )
    updateBtn?.click()
    await nextTick()

    expect(localStorage.getItem("pev2_ai_key")).toBe("new-updated-key")
    expect(getNormalizedText(el)).toContain("AI Plan Analyzer")
  })

  test("resets and clears credentials when user clicks reset button", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "key-to-wipe")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")

    const el = mountComponent()
    await nextTick()

    // Open settings
    const settingsBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Settings"),
    )
    settingsBtn?.click()
    await nextTick()

    // Click Reset
    const resetBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Reset and clear saved credentials"),
    )
    expect(resetBtn).toBeDefined()
    resetBtn?.click()
    await nextTick()

    expect(localStorage.getItem("pev2_ai_key")).toBeNull()
    expect(localStorage.getItem("pev2_ai_provider")).toBeNull()
    expect(getNormalizedText(el)).toContain("PEV2 - AI Assistant Setup")
  })

  test("runs analysis with mocked fetch and renders markdown result", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-api-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")

    const mockApiResponse = {
      candidates: [
        {
          content: {
            parts: [
              {
                text: "### Optimization Summary\n\nAdd an index on `users(id)` to eliminate the sequential scan.",
              },
            ],
          },
        },
      ],
    }

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => mockApiResponse,
    } as Response)

    const el = mountComponent()
    await nextTick()

    const analyzeBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Analyze Plan"),
    )
    expect(analyzeBtn).toBeDefined()
    analyzeBtn?.click()

    // Wait for async analysis execution
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    expect(global.fetch).toHaveBeenCalled()
    const text = getNormalizedText(el)
    expect(text).toContain("Optimization Summary")
    expect(text).toContain("Add an index on users(id)")

    // History should have recorded entry
    const savedHistory = localStorage.getItem("pev2_ai_history")
    expect(savedHistory).toBeTruthy()
    expect(savedHistory).toContain("Optimization Summary")
  })

  test("handles API error responses gracefully", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "invalid-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({
        error: { message: "API key not valid. Please pass a valid API key." },
      }),
    } as Response)

    const el = mountComponent()
    await nextTick()

    const analyzeBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Analyze Plan"),
    )
    analyzeBtn?.click()

    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    expect(getNormalizedText(el)).toContain("API key not valid")
  })

  test("auto-populates recommended model when switching providers in setup and settings views", async () => {
    const el = mountComponent()
    await nextTick()

    const providerSelect = el.querySelector(
      "#providerSelect",
    ) as HTMLSelectElement
    const getModelSelect = () =>
      el.querySelector("#modelSelect") as HTMLSelectElement

    expect(providerSelect.value).toBe("gemini")
    expect(getModelSelect().value).toBe("gemini-helium")
    expect(el.querySelector("#customModelInput")).toBeNull()

    // Switch to OpenAI in initial setup
    providerSelect.value = "openai"
    providerSelect.dispatchEvent(new Event("change"))
    await nextTick()
    expect(getModelSelect().value).toBe("gpt-6.2-sol")

    // Switch to Anthropic in initial setup
    providerSelect.value = "anthropic"
    providerSelect.dispatchEvent(new Event("change"))
    await nextTick()
    expect(getModelSelect().value).toBe("claude-sonnet-5-6")

    // Switch to Ollama in initial setup
    providerSelect.value = "ollama"
    providerSelect.dispatchEvent(new Event("change"))
    await nextTick()
    expect(getModelSelect().value).toBe("llama4")

    // Save Ollama configuration
    const saveBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save Configuration"),
    )
    saveBtn?.click()
    await nextTick()

    // Open Settings when savedConfigExists is true
    const settingsBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Settings"),
    )
    settingsBtn?.click()
    await nextTick()

    const editProviderSelect = el.querySelector(
      "#providerSelect",
    ) as HTMLSelectElement
    expect(editProviderSelect.value).toBe("ollama")
    expect(getModelSelect().value).toBe("llama4")

    // Switch provider while editing existing saved config
    editProviderSelect.value = "gemini"
    editProviderSelect.dispatchEvent(new Event("change"))
    await nextTick()
    expect(getModelSelect().value).toBe("gemini-helium")
    expect(el.querySelector("#customModelInput")).toBeNull()
  })

  test("defaults to latest Gemini model and hides custom input when retired model is stored in localStorage", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-gemini-key")
    localStorage.setItem("pev2_ai_model", "gemini-4-argon")

    const el = mountComponent()
    await nextTick()

    expect(getNormalizedText(el)).toContain("Using Gemini (gemini-helium)")

    const settingsBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Settings"),
    )
    settingsBtn?.click()
    await nextTick()

    const modelSelect = el.querySelector("#modelSelect") as HTMLSelectElement
    expect(modelSelect.value).toBe("gemini-helium")
    expect(el.querySelector("#customModelInput")).toBeNull()
  })

  test("lists latest active models for all providers and excludes deprecated models", async () => {
    const el = mountComponent()
    await nextTick()

    const providerSelect = el.querySelector(
      "#providerSelect",
    ) as HTMLSelectElement
    const getModelValues = () =>
      Array.from(
        (el.querySelector("#modelSelect") as HTMLSelectElement).options,
      ).map((opt) => opt.value)

    // Gemini
    expect(getModelValues()).toEqual(
      expect.arrayContaining([
        "gemini-helium",
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-4-hydrogen",
        "gemini-3.8-flash",
      ]),
    )
    expect(getModelValues()).not.toContain("gemini-4-argon")
    expect(getModelValues()).not.toContain("gemini-2.5-pro")

    // OpenAI
    providerSelect.value = "openai"
    providerSelect.dispatchEvent(new Event("change"))
    await nextTick()
    expect(getModelValues()).toEqual(
      expect.arrayContaining([
        "gpt-6.2-sol",
        "gpt-6.3-astra",
        "gpt-6.1-terra",
        "gpt-6-luna",
      ]),
    )
    expect(getModelValues()).not.toContain("gpt-5")

    // Anthropic
    providerSelect.value = "anthropic"
    providerSelect.dispatchEvent(new Event("change"))
    await nextTick()
    expect(getModelValues()).toEqual(
      expect.arrayContaining([
        "claude-sonnet-5-6",
        "claude-opus-5-6",
        "claude-fable-5-2",
        "claude-haiku-5-5",
      ]),
    )

    // Ollama
    providerSelect.value = "ollama"
    providerSelect.dispatchEvent(new Event("change"))
    await nextTick()
    expect(getModelValues()).toEqual(
      expect.arrayContaining([
        "llama4",
        "gemma4",
        "qwen4",
        "deepseek-v4",
        "devstral-2",
        "gpt-oss",
      ]),
    )
  })

  test("renders interactive follow-up chat side panel after analysis and sends follow-up questions", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-api-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: "### Initial Report\nSeq Scan detected." }],
              },
            },
          ],
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: "Run `CREATE INDEX CONCURRENTLY idx_users_id ON users(id);`",
                  },
                ],
              },
            },
          ],
        }),
      } as Response)

    const el = mountComponent()
    await nextTick()

    // Trigger initial analysis
    const analyzeBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Analyze Plan"),
    )
    analyzeBtn?.click()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    // Chat side panel should now be visible
    const chatPanel = el.querySelector("#aiChatSidePanel")
    expect(chatPanel).not.toBeNull()
    expect(getNormalizedText(el)).toContain("Follow-Up Chat")

    // Type a follow-up question and send it
    const chatInput = el.querySelector("#chatInput") as HTMLTextAreaElement
    const sendChatBtn = el.querySelector("#sendChatBtn") as HTMLButtonElement
    expect(chatInput).not.toBeNull()
    expect(sendChatBtn).not.toBeNull()

    chatInput.value = "How do I create that index without locking?"
    chatInput.dispatchEvent(new Event("input"))
    await nextTick()

    sendChatBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    expect(global.fetch).toHaveBeenCalledTimes(2)
    const text = getNormalizedText(el)
    expect(text).toContain("How do I create that index without locking?")
    expect(text).toContain(
      "CREATE INDEX CONCURRENTLY idx_users_id ON users(id);",
    )

    // Toggle chat panel closed and open again
    const toggleChatBtn = el.querySelector(
      "#toggleChatBtn",
    ) as HTMLButtonElement
    toggleChatBtn.click()
    await nextTick()
    expect(el.querySelector("#aiChatSidePanel")).toBeNull()

    toggleChatBtn.click()
    await nextTick()
    expect(el.querySelector("#aiChatSidePanel")).not.toBeNull()
  })

  test("resizes follow-up chat side panel via drag handle, clamps width, resets on double-click, and persists width", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-api-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: "### Report\nSome analysis." }],
            },
          },
        ],
      }),
    } as Response)

    const el = mountComponent()
    await nextTick()

    const analyzeBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Analyze Plan"),
    )
    analyzeBtn?.click()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    const chatPanel = el.querySelector("#aiChatSidePanel") as HTMLElement
    const resizeHandle = el.querySelector("#chatResizeHandle") as HTMLElement
    expect(chatPanel).not.toBeNull()
    expect(resizeHandle).not.toBeNull()
    expect(chatPanel.style.width).toBe("380px")

    // Drag left by 200px to make the chat panel wider
    resizeHandle.dispatchEvent(
      new MouseEvent("mousedown", { clientX: 800, bubbles: true }),
    )
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 600 }))
    window.dispatchEvent(new MouseEvent("mouseup"))
    await nextTick()

    expect(chatPanel.style.width).toBe("580px")
    expect(resizeHandle.getAttribute("aria-valuenow")).toBe("580")
    expect(localStorage.getItem("pev2_ai_chat_width")).toBe("580")

    // Drag far right to ensure width clamps at minimum (300px)
    resizeHandle.dispatchEvent(
      new MouseEvent("mousedown", { clientX: 600, bubbles: true }),
    )
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 1100 }))
    window.dispatchEvent(new MouseEvent("mouseup"))
    await nextTick()

    expect(chatPanel.style.width).toBe("300px")
    expect(localStorage.getItem("pev2_ai_chat_width")).toBe("300")

    // Double-click handle resets back to default width
    resizeHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
    await nextTick()

    expect(chatPanel.style.width).toBe("380px")
    expect(localStorage.getItem("pev2_ai_chat_width")).toBe("380")
  })

  test("restores persisted chat panel width and supports expand button and keyboard resizing", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-api-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")
    localStorage.setItem("pev2_ai_chat_width", "540")

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: "### Report\nSome analysis." }],
            },
          },
        ],
      }),
    } as Response)

    const el = mountComponent()
    await nextTick()

    const analyzeBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Analyze Plan"),
    )
    analyzeBtn?.click()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    const chatPanel = el.querySelector("#aiChatSidePanel") as HTMLElement
    const resizeHandle = el.querySelector("#chatResizeHandle") as HTMLElement
    const expandBtn = el.querySelector("#expandChatBtn") as HTMLButtonElement

    expect(chatPanel.style.width).toBe("540px")

    // Keyboard ArrowLeft widens by 40px, ArrowRight narrows by 40px
    resizeHandle.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    )
    await nextTick()
    expect(chatPanel.style.width).toBe("580px")

    resizeHandle.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    )
    await nextTick()
    expect(chatPanel.style.width).toBe("540px")

    // Expand button toggles between wide and previous width
    expandBtn.click()
    await nextTick()
    expect(chatPanel.style.width).toBe("760px")
    expect(localStorage.getItem("pev2_ai_chat_width")).toBe("760")

    expandBtn.click()
    await nextTick()
    expect(chatPanel.style.width).toBe("540px")
    expect(localStorage.getItem("pev2_ai_chat_width")).toBe("540")
  })

  test("displays uploaded context files when expanded or collapsed, supports safe preview, and shows them in report, history, and chat", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-api-key")
    localStorage.setItem("pev2_ai_model", "gemini-helium")

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: "### Report\nReviewed schema and config." }],
            },
          },
        ],
      }),
    } as Response)

    const el = mountComponent()
    await nextTick()

    const fileInput = el.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).not.toBeNull()

    const schemaContent =
      "CREATE TABLE orders (id INT);\n-- <script>alert('xss')</script>"
    const confContent = "work_mem = '64MB'\nshared_buffers = '4GB'"
    const mockFiles = [
      {
        name: "schema.sql",
        size: schemaContent.length,
        text: async () => schemaContent,
      },
      {
        name: "postgresql.conf",
        size: confContent.length,
        text: async () => confContent,
      },
    ]

    Object.defineProperty(fileInput, "files", {
      value: mockFiles,
      configurable: true,
    })
    fileInput.dispatchEvent(new Event("change"))
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    // Uploaded files list is visible inside expanded panel
    const uploadedList = el.querySelector("#uploadedContextFilesList")
    expect(uploadedList).not.toBeNull()
    expect(uploadedList?.textContent).toContain("schema.sql")
    expect(uploadedList?.textContent).toContain("postgresql.conf")

    // Clicking a file chip opens safe plain-text preview
    const schemaBtn = Array.from(
      uploadedList?.querySelectorAll("button") || [],
    ).find((b) => b.textContent?.includes("schema.sql"))
    expect(schemaBtn).toBeDefined()
    schemaBtn?.click()
    await nextTick()

    const preview = el.querySelector("#contextFilePreview")
    expect(preview).not.toBeNull()
    expect(preview?.textContent).toContain("CREATE TABLE orders (id INT);")
    expect(preview?.querySelector("script")).toBeNull()

    // Collapsing upload dropzone keeps compact summary bar visible with filenames
    const contextToggleBtn = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Context Files"),
    )
    contextToggleBtn?.click()
    await nextTick()

    expect(el.querySelector("#contextFilesPanel")).toBeNull()
    const summaryBar = el.querySelector("#attachedFilesSummaryBar")
    expect(summaryBar).not.toBeNull()
    expect(summaryBar?.textContent).toContain("schema.sql")
    expect(summaryBar?.textContent).toContain("postgresql.conf")

    // Run analysis and verify report bar, history sidebar, and chat context bar list the files
    const analyzeBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Analyze Plan"),
    )
    analyzeBtn?.click()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    const reportContextBar = el.querySelector("#reportContextFilesBar")
    expect(reportContextBar).not.toBeNull()
    expect(reportContextBar?.textContent).toContain("schema.sql")
    expect(reportContextBar?.textContent).toContain("postgresql.conf")

    const historyFilesEl = el.querySelector(".history-context-files")
    expect(historyFilesEl?.textContent).toContain("schema.sql, postgresql.conf")

    const chatContextBar = el.querySelector("#chatContextFilesBar")
    expect(chatContextBar).not.toBeNull()
    expect(chatContextBar?.textContent).toContain("schema.sql, postgresql.conf")

    // Remount to simulate page reload: report and history still display context filenames AND allow viewing & downloading persisted content
    unmountComponent()
    const reloadedEl = mountComponent()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    const reloadedReportContext = reloadedEl.querySelector(
      "#reportContextFilesBar",
    )
    expect(reloadedReportContext).not.toBeNull()
    expect(reloadedReportContext?.textContent).toContain("schema.sql")
    expect(reloadedReportContext?.textContent).toContain("postgresql.conf")

    // Clicking View on persisted report file opens viewer modal with full content
    const viewReportFileBtn = reloadedReportContext?.querySelector(
      'button[aria-label="View file"]',
    ) as HTMLButtonElement
    expect(viewReportFileBtn).not.toBeNull()
    viewReportFileBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await nextTick()

    const reloadedPreview = reloadedEl.querySelector("#contextFilePreview")
    expect(reloadedPreview).not.toBeNull()
    expect(reloadedPreview?.textContent).toContain(
      "CREATE TABLE orders (id INT);",
    )
    expect(reloadedPreview?.querySelector("script")).toBeNull()

    // Download button inside viewer modal triggers safe download
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-file")
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {})
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {})

    const downloadBtn = reloadedEl.querySelector(
      "#downloadContextFileBtn",
    ) as HTMLButtonElement
    expect(downloadBtn).not.toBeNull()
    downloadBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-file")

    // Pressing Escape closes the viewer modal
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    await nextTick()
    expect(reloadedEl.querySelector("#contextFilePreview")).toBeNull()

    createObjectURL.mockRestore()
    revokeObjectURL.mockRestore()
    clickSpy.mockRestore()
  })

  test("displays browser local storage usage in settings and allows clearing AI history without wiping credentials", async () => {
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "secret-api-key-value")
    localStorage.setItem("pev2_ai_model", "gemini-helium")
    localStorage.setItem("viewOptions", JSON.stringify({ diagramWidth: 25 }))
    localStorage.setItem(
      "pev2_ai_history",
      JSON.stringify([
        {
          id: "h1",
          timestamp: "2026-12-29",
          planHash: "abc",
          provider: "gemini",
          model: "gemini-helium",
          result: "A".repeat(4000),
          chatMessages: [],
        },
      ]),
    )

    const el = mountComponent()
    await nextTick()

    const settingsBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Settings"),
    )
    settingsBtn?.click()
    await nextTick()

    const storageCard = el.querySelector("#localStorageUsageCard")
    expect(storageCard).not.toBeNull()
    expect(storageCard?.textContent).toContain("Browser Local Storage")
    expect(storageCard?.textContent).toContain("5.0 MB")
    expect(storageCard?.textContent).toContain("AI History:")
    expect(storageCard?.textContent).toContain("(1)")
    expect(storageCard?.textContent).toContain("AI Config:")
    expect(storageCard?.textContent).toContain("App Data:")
    expect(storageCard?.textContent).not.toContain("secret-api-key-value")

    // Two-step inline clear AI history
    const clearBtn = el.querySelector("#clearAiHistoryBtn") as HTMLButtonElement
    expect(clearBtn).not.toBeNull()
    clearBtn.click()
    await nextTick()

    const confirmBtn = el.querySelector(
      "#confirmClearAiHistoryBtn",
    ) as HTMLButtonElement
    expect(confirmBtn).not.toBeNull()
    confirmBtn.click()
    await nextTick()

    expect(localStorage.getItem("pev2_ai_history")).toBeNull()
    expect(localStorage.getItem("pev2_ai_key")).toBe("secret-api-key-value")
    expect(el.querySelector("#clearAiHistoryBtn")).toBeNull()
    expect(getNormalizedText(storageCard as HTMLElement)).toContain(
      "AI History: 0 B (0)",
    )
  })

  test("automatically updates default dropdown model when a new recommended model is added, while preserving custom models", async () => {
    // Simulate a user who previously had the older recommended model saved
    localStorage.setItem("pev2_ai_provider", "gemini")
    localStorage.setItem("pev2_ai_key", "test-gemini-key")
    localStorage.setItem("pev2_ai_model", "gemini-3.8-flash")
    localStorage.setItem("pev2_ai_recommended_model", "gemini-3.8-flash")

    const el = mountComponent()
    await nextTick()

    expect(getNormalizedText(el)).toContain("Using Gemini (gemini-helium)")
    expect(localStorage.getItem("pev2_ai_model")).toBe("gemini-helium")
    expect(localStorage.getItem("pev2_ai_recommended_model")).toBe(
      "gemini-helium",
    )

    // Open settings and confirm dropdown reflects the new recommended model
    const settingsBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Settings"),
    )
    settingsBtn?.click()
    await nextTick()

    const modelSelect = el.querySelector("#modelSelect") as HTMLSelectElement
    expect(modelSelect.value).toBe("gemini-helium")

    // Explicitly selecting a non-recommended model and saving preserves it while recommended hasn't changed
    modelSelect.value = "gemini-4-carbon"
    modelSelect.dispatchEvent(new Event("change"))
    await nextTick()

    const updateBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Update Settings"),
    )
    updateBtn?.click()
    await nextTick()

    unmountComponent()
    const reloadedEl = mountComponent()
    await nextTick()
    expect(getNormalizedText(reloadedEl)).toContain(
      "Using Gemini (gemini-4-carbon)",
    )

    // Custom models are never overwritten when recommended changes
    unmountComponent()
    localStorage.setItem("pev2_ai_model", "my-custom-model")
    localStorage.setItem("pev2_ai_is_custom_model", "true")
    localStorage.setItem("pev2_ai_recommended_model", "gemini-3.8-flash")

    const customEl = mountComponent()
    await nextTick()
    expect(getNormalizedText(customEl)).toContain(
      "Using Gemini (my-custom-model)",
    )
  })
})
