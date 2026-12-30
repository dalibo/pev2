import { describe, expect, test } from "vitest"

import { PlanService } from "@/services/plan-service"

// The plans below follow the format of show_memoize_info() in PostgreSQL 19's
// explain.c
const memoizeFromText = (estimates: string) =>
  new PlanService().fromSource(`
 Memoize  (cost=0.43..7.50 rows=1 width=16) (actual time=0.000..0.000 rows=1.00 loops=1000)
   Cache Key: s.user_id
   Cache Mode: logical
   Estimates: ${estimates}
   Hits: 998  Misses: 2  Evictions: 0  Overflows: 0  Memory Usage: 1kB
`).Plan

const memoizeFromJson = (estimates: string) =>
  new PlanService().fromSource(`[
  {
    "Plan": {
      "Node Type": "Memoize",
      "Cache Key": "s.user_id",
      "Cache Mode": "logical",
      ${estimates},
      "Cache Hits": 998,
      "Cache Misses": 2,
      "Cache Evictions": 0,
      "Cache Overflows": 0,
      "Peak Memory Usage": 1
    }
  }
]`).Plan

describe("Memoize planner estimates", () => {
  test.each([
    [
      "capacity=2 distinct keys=3 lookups=1000 hit percent=66.47%",
      `"Estimated Capacity": 2,
      "Estimated Distinct Lookup Keys": 3,
      "Estimated Lookups": 1000,
      "Estimated Hit Percent": 66.47`,
    ],
    [
      "capacity=1 distinct keys=1 lookups=1 hit percent=0.00%",
      `"Estimated Capacity": 1,
      "Estimated Distinct Lookup Keys": 1,
      "Estimated Lookups": 1,
      "Estimated Hit Percent": 0.00`,
    ],
  ])("text and JSON formats give the same result: %s", (text, json) => {
    const fromText = memoizeFromText(text)
    const fromJson = memoizeFromJson(json)
    expect(fromText).toMatchObject(fromJson)
    expect(fromText).not.toHaveProperty("Estimates")
  })
})
