import { expect, test } from "vitest"
import { createApp } from "vue"

import PlanNodeDetail from "@/components/PlanNodeDetail.vue"
import { HighlightType, Property } from "@/enums"
import { PlanService } from "@/services/plan-service"
import { ViewOptionsKey } from "@/symbols"

function assertPartitions(source: string, count?: number) {
  const node = new PlanService().fromSource(source).Plan
  expect(node[Property.PLANNED_PARTITIONS]).toBe(count)
  const host = document.createElement("div")
  const app = createApp(PlanNodeDetail, { node })
  app.provide(ViewOptionsKey, {
    showHighlightBar: false,
    showPlanStats: true,
    highlightType: HighlightType.NONE,
    diagramWidth: 20,
  })
  app.mount(host)
  try {
    const general = host.querySelector(".tab-pane.show.active")
    expect(general).not.toBeNull()
    if (count === undefined) {
      expect(host.textContent).not.toContain("Planned Partitions")
    } else {
      expect(general?.textContent).toMatch(
        new RegExp(`Planned Partitions:\\s*${count}\\b`),
      )
      expect(host.textContent?.match(/Planned Partitions/g)).toHaveLength(1)
    }
  } finally {
    app.unmount()
  }
}

test.each([
  ["HashAggregate", 128],
  ["HashAggregate", 0],
  ["HashAggregate", undefined],
  ["MixedAggregate", 32],
  ["Seq Scan on sample", undefined],
] as const)(
  "shows only present text plan partitions (%s, %s)",
  (kind, count) => {
    const detail = count === undefined ? "" : `\n  Planned Partitions: ${count}`
    assertPartitions(
      `${kind}  (cost=170.00..270.00 rows=10000 width=4)${detail}`,
      count,
    )
  },
)

test.each([128, 0, undefined])(
  "shows only present JSON plan partitions (%s)",
  (count) => {
    assertPartitions(
      JSON.stringify({
        Plan: {
          "Node Type": "Aggregate",
          Strategy: "Hashed",
          "Planned Partitions": count,
        },
      }),
      count,
    )
  },
)
