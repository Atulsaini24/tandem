import { devices, expect, test } from "@playwright/test";

// A phone: small touch screen. Chromium everywhere (CI installs only Chromium).
const { defaultBrowserType: _webkit, ...iPhone } = devices["iPhone 13"];
void _webkit;
test.use(iPhone);

const labels = (page: import("@playwright/test").Page): Promise<string[]> =>
  page.evaluate(() => (Reflect.get(globalThis, "__editor") as { scene: { ordered(): { label?: string }[] } }).scene.ordered().map((s) => (s.label ?? "").trim()).filter(Boolean));

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("canvas:tour-done", "1"));
  await page.goto(`/b/phone-${Date.now().toString(36)}`);
  // On a phone the status is only a dot: wait for the connection itself.
  await expect.poll(() => page.evaluate(() => (Reflect.get(globalThis, "__ui") as { getState(): { sync: { status: string } } } | undefined)?.getState().sync.status)).toBe("online");
});

test("the board fits a phone: nothing wider than the screen, the dock fits", async ({ page }) => {
  const sizes = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, screen: innerWidth }));
  expect(sizes.page).toBeLessThanOrEqual(sizes.screen);
  const dock = page.locator("[data-tour=dock]");
  const box = await dock.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= sizes.screen).toBe(true);
  await expect(page.getByRole("button", { name: "More tools" })).toBeVisible();
});

test("tap a tool, tap the board, type: a note", async ({ page }) => {
  await page.getByRole("button", { name: "Sticky note", exact: true }).tap();
  await page.touchscreen.tap(195, 300);
  const box = page.locator("textarea.z-20");
  await expect(box).toBeFocused();
  await box.fill("from a phone");
  await box.press("Enter");
  await expect.poll(() => labels(page)).toEqual(["from a phone"]);
});

test("More holds the other tools, labelled", async ({ page }) => {
  await page.getByRole("button", { name: "More tools" }).tap();
  for (const name of ["Rectangle", "Ellipse", "Frame", "Comment"]) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Rectangle", exact: true }).tap();
  await expect(page.getByRole("button", { name: "More tools" })).toHaveAttribute("aria-expanded", "false");
  expect(await page.evaluate(() => (Reflect.get(globalThis, "__ui") as { getState(): { tool: string } }).getState().tool)).toBe("rect");
});

test("holding a finger on a shape opens its menu", async ({ page }) => {
  await page.getByRole("button", { name: "Sticky note", exact: true }).tap();
  await page.touchscreen.tap(195, 300);
  await page.locator("textarea.z-20").press("Enter");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 195, y: 300 }] });
  await expect.poll(() => page.evaluate(() => Boolean((Reflect.get(globalThis, "__ui") as { getState(): { radial?: unknown } }).getState().radial))).toBe(true);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
});
