import { describe, expect, test } from "vitest"
import { createApp, h, nextTick, ref } from "vue"

import LevelDivider from "@/components/LevelDivider.vue"
import type { Node } from "@/interfaces"
import type { FlattenedPlanNode } from "@/store"
import { HighlightedNodeIdKey } from "@/symbols"

function mountDivider(row: FlattenedPlanNode, highlightedNodeId: number) {
  const el = document.createElement("div")
  const app = createApp({ render: () => h(LevelDivider, { row }) })
  app.provide(HighlightedNodeIdKey, ref(highlightedNodeId))
  app.mount(el)
  return el
}

const root = { node: { nodeId: 1 } as Node, path: [1], branches: [], level: 0 }
const child = {
  node: { nodeId: 2 } as Node,
  path: [1, 2],
  branches: [false],
  level: 1,
}

describe("LevelDivider", () => {
  test("shows the arrow on a hovered child node", async () => {
    const el = mountDivider(child, 2)
    await nextTick()
    expect(el.textContent).toContain("▶")
  })

  test("shows the arrow on a hovered root node", async () => {
    const el = mountDivider(root, 1)
    await nextTick()
    expect(el.textContent).toContain("▶")
  })

  test("shows nothing on a root node that is not hovered", async () => {
    const el = mountDivider(root, 2)
    await nextTick()
    expect(el.textContent).not.toContain("▶")
  })
})
