import { expect, test } from "@playwright/test";

test("the landing page plays the demo video, streamed in ranges", async ({ page, request }) => {
  await page.goto("/");
  // The hero's button opens it full screen; Esc closes it.
  await page.getByRole("button", { name: "Watch the video" }).click();
  const dialog = page.getByRole("dialog", { name: "Tandem demo video" });
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.locator("video").evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
  expect(await dialog.locator("video").evaluate((v: HTMLVideoElement) => Math.round(v.duration))).toBeGreaterThan(60);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // The section on the page has a poster and a play button.
  await expect(page.locator("#demo video")).toHaveAttribute("poster", "/demo/tandem-demo.jpg");
  await expect(page.getByRole("button", { name: /Play the demo video/ })).toBeVisible();

  const part = await request.get("/demo/tandem-demo.mp4", { headers: { range: "bytes=0-1023" } });
  expect(part.status()).toBe(206);
  expect(part.headers()["content-type"]).toBe("video/mp4");
  expect((await part.body()).length).toBe(1024);
});
