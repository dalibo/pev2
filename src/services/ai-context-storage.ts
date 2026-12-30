import type { AttachedFile } from "@/services/ai-service"

const DB_NAME = "pev2_ai_context_files"
const DB_VERSION = 1
const STORE_NAME = "files"

// In-memory mirror so view/download also work seamlessly when IndexedDB is unavailable (e.g. restricted browsing or tests)
const memoryStore = new Map<string, AttachedFile>()

function isIndexedDbAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.indexedDB !== "undefined" &&
    window.indexedDB !== null
  )
}

function openDb(): Promise<IDBDatabase | null> {
  if (!isIndexedDbAvailable()) {
    return Promise.resolve(null)
  }

  return new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function saveContextFiles(files: AttachedFile[]): Promise<void> {
  for (const file of files) {
    memoryStore.set(file.id, { ...file })
  }

  const db = await openDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite")
      const store = tx.objectStore(STORE_NAME)
      for (const file of files) {
        store.put({
          id: file.id,
          name: file.name,
          size: file.size,
          content: file.content,
        })
      }
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        resolve()
      }
      tx.onabort = () => {
        db.close()
        resolve()
      }
    } catch {
      db.close()
      resolve()
    }
  })
}

export async function getContextFile(id: string): Promise<AttachedFile | null> {
  if (!id) return null
  const cached = memoryStore.get(id)
  if (cached) {
    return cached
  }

  const db = await openDb()
  if (!db) return null

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly")
      const store = tx.objectStore(STORE_NAME)
      const request = store.get(id)
      request.onsuccess = () => {
        const result = (request.result as AttachedFile | undefined) || null
        if (result) {
          memoryStore.set(result.id, result)
        }
        db.close()
        resolve(result)
      }
      request.onerror = () => {
        db.close()
        resolve(null)
      }
    } catch {
      db.close()
      resolve(null)
    }
  })
}

export async function getStoredContextFileIds(): Promise<Set<string>> {
  const ids = new Set<string>(memoryStore.keys())
  const db = await openDb()
  if (!db) return ids

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly")
      const store = tx.objectStore(STORE_NAME)
      const request = store.getAllKeys()
      request.onsuccess = () => {
        for (const key of request.result || []) {
          if (typeof key === "string") {
            ids.add(key)
          }
        }
        db.close()
        resolve(ids)
      }
      request.onerror = () => {
        db.close()
        resolve(ids)
      }
    } catch {
      db.close()
      resolve(ids)
    }
  })
}

export async function retainOnlyContextFiles(
  referencedIds: Set<string>,
): Promise<void> {
  for (const key of Array.from(memoryStore.keys())) {
    if (!referencedIds.has(key)) {
      memoryStore.delete(key)
    }
  }

  const db = await openDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite")
      const store = tx.objectStore(STORE_NAME)
      const keysReq = store.getAllKeys()
      keysReq.onsuccess = () => {
        for (const key of keysReq.result || []) {
          if (typeof key === "string" && !referencedIds.has(key)) {
            store.delete(key)
          }
        }
      }
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        resolve()
      }
      tx.onabort = () => {
        db.close()
        resolve()
      }
    } catch {
      db.close()
      resolve()
    }
  })
}

export function clearMemoryContextStore(): void {
  memoryStore.clear()
}

export function sanitizeDownloadFilename(name: string): string {
  // Strip path segments and unsafe/control characters before setting download attribute
  const baseName = name.split(/[/\\]/).pop() || ""
  const cleaned = Array.from(baseName)
    .map((ch) => {
      const code = ch.charCodeAt(0)
      if (code < 32 || code === 127 || /[<>:"|?*]/.test(ch)) {
        return "_"
      }
      return ch
    })
    .join("")
    .replace(/^\.+/, "")
    .trim()
  return cleaned || "context-file.txt"
}

export function downloadTextFile(name: string, content: string): void {
  const safeName = sanitizeDownloadFilename(name)
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" })
  const objectUrl = URL.createObjectURL(blob)
  try {
    const link = document.createElement("a")
    link.href = objectUrl
    link.download = safeName
    link.rel = "noopener"
    link.style.display = "none"
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
