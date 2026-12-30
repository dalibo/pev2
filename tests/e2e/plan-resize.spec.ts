import { expect, test } from "@playwright/test"

const FIXTURE = "http://localhost:5173/tests/e2e/fixtures/reactive-plan.html"

test("refits the plan diagram when its container is resized", async ({
  page,
}) => {
  await page.goto(FIXTURE)
  await expect(page.getByRole("heading", { name: "Result" })).toBeInViewport()

  const tree = page.locator(".plan > svg > g")
  await expect.poll(() => tree.getAttribute("transform")).toBeTruthy()
  const initialTransform = await tree.getAttribute("transform")

  await page.setViewportSize({ width: 1600, height: 900 })

  // The 500ms transition must carry the diagram to its new fit.
  await expect
    .poll(() => tree.getAttribute("transform"), { timeout: 5000 })
    .not.toBe(initialTransform)
})

test("does not refit after the user zoomed manually", async ({ page }) => {
  await page.goto(FIXTURE)
  const heading = page.getByRole("heading", { name: "Result" })
  await expect(heading).toBeInViewport()

  const tree = page.locator(".plan > svg > g")
  await expect.poll(() => tree.getAttribute("transform")).toBeTruthy()
  const initialTransform = await tree.getAttribute("transform")

  const planBox = await page.locator(".plan").boundingBox()
  expect(planBox).not.toBeNull()
  await page.mouse.move(
    planBox!.x + planBox!.width / 2,
    planBox!.y + planBox!.height / 2,
  )
  await page.mouse.wheel(0, -600)
  await expect
    .poll(() => tree.getAttribute("transform"), { timeout: 5000 })
    .not.toBe(initialTransform)
  const userTransform = await tree.getAttribute("transform")

  await page.setViewportSize({ width: 1600, height: 900 })
  // Give a (would-be) 500ms refit transition time to run, then check the
  // user's zoom was left alone.
  await page.waitForTimeout(1200)
  await expect(tree).toHaveAttribute("transform", userTransform!)
})

test("keeps the selected node centered when the container is resized", async ({
  page,
}) => {
  // Selecting a node goes through the URL hash (#plan/node/<id>), as in
  // shared links; clicking a node only expands its details.
  await page.goto(`${FIXTURE}#plan/node/1`)
  const node = page.locator(".plan-node")
  await expect(node).toHaveClass(/selected/)
  await expect(node).toBeInViewport()
  await page.waitForTimeout(600) // let the initial centering transition finish

  await page.setViewportSize({ width: 1600, height: 900 })
  await page.waitForTimeout(1200) // let the 500ms refit transition finish

  const planBox = await page.locator(".plan").boundingBox()
  const nodeBox = await node.boundingBox()
  expect(planBox).not.toBeNull()
  expect(nodeBox).not.toBeNull()
  const planCenterX = planBox!.x + planBox!.width / 2
  const nodeCenterX = nodeBox!.x + nodeBox!.width / 2
  expect(Math.abs(nodeCenterX - planCenterX)).toBeLessThan(40)
})
