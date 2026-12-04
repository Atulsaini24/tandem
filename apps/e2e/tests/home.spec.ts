import { expect, test } from "@playwright/test";

test("the landing page plays the demo video from the CDN", async ({ page, request }) => {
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
  await expect(page.locator("#demo video").first()).toHaveAttribute("poster", "/demo/tandem-demo.jpg");
  await expect(page.getByRole("button", { name: /Play the demo video/ })).toBeVisible();

  // Chapters jump straight to a feature; Hindi subtitles are a track.
  const chapters = page.getByRole("navigation", { name: "Chapters" });
  await expect(chapters.getByRole("button")).toHaveCount(11);
  await chapters.getByRole("button", { name: /Offline/i }).click();
  const section = page.locator("#demo video").first();
  await expect.poll(() => section.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 20_000 }).toBeGreaterThan(30);
  await section.evaluate((v: HTMLVideoElement) => v.pause());
  await expect(section.locator("track[srclang=hi]")).toHaveAttribute("src", "/demo/tandem-demo.hi.vtt");
  const vtt = await request.get("/demo/tandem-demo.hi.vtt");
  expect(vtt.headers()["content-type"]).toContain("text/vtt");
  expect(await vtt.text()).toMatch(/^WEBVTT/);
  // The videos stream from the CDN (they're not in git); the page points at it.
  await expect(section.locator("source")).toHaveAttribute("src", /^https:\/\/res\.cloudinary\.com\/.+\/tandem-demo(-720)?\.mp4$/);

  // The poster stays with the app, same-origin.
  const poster = await request.get("/demo/tandem-demo.jpg");
  expect(poster.status()).toBe(200);
  expect(poster.headers()["content-type"]).toBe("image/jpeg");
});
