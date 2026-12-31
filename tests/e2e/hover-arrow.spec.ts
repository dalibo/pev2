import { expect, Locator, Page, test } from "@playwright/test"

import { loadPlan } from "./utils/plan"

// Hovers every node row and checks that exactly one arrow is visible, in the
// hovered row, and that the node name stays where it was.
async function checkArrow(page: Page, container: Locator) {
  const rows = container.locator("tr.node")
  await expect(rows.first()).toBeVisible()
  const count = await rows.count()
  expect(count).toBeGreaterThan(1)

  for (let i = 0; i < count; i++) {
    const row = rows.nth(i)
    const name = row.locator("b").first()
    await row.scrollIntoViewIfNeeded()
    await page.mouse.move(0, 0)
    const before = await name.boundingBox()

    await name.hover()
    await expect(row.getByText("▶")).toBeVisible()
    await expect(
      container.getByText("▶").filter({ visible: true }),
    ).toHaveCount(1)
    expect((await name.boundingBox())!.x).toBe(before!.x)
  }
}

test.describe("arrow on the hovered node", () => {
  test.beforeEach(async ({ page }) => {
    await loadPlan(page, "A single CTE")
  })

  test("in the diagram", async ({ page }) => {
    await checkArrow(page, page.locator(".diagram"))
  })

  test("in the grid view", async ({ page }) => {
    await page
      .locator(".nav.nav-pills")
      .getByRole("link", { name: "Grid" })
      .click()
    await checkArrow(page, page.locator(".plan-grid"))
  })
})
