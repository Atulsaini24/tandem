import { expect, test, type Browser, type Page } from "@playwright/test";

// Chrome with a fake camera and microphone (a test pattern and a beep), auto-allowed.
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

async function person(browser: Browser, path: string): Promise<Page> {
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  await context.addInitScript(() => localStorage.setItem("canvas:tour-done", "1"));
  const page = await context.newPage();
  await page.goto(path);
  await expect(page.getByRole("banner").getByRole("button", { name: "Synced", exact: true })).toBeVisible();
  return page;
}

/** Remote videos that are actually playing frames (not just present). */
const playingRemote = (page: Page): Promise<number> =>
  page.evaluate(() => [...document.querySelectorAll("video")].filter((v) => !v.muted && v.srcObject && v.readyState >= 2 && v.videoWidth > 0).length);

test("two people start a video call and each sees the other's camera", async ({ browser }) => {
  const path = `/b/call-${Date.now().toString(36)}`;
  const alice = await person(browser, path);
  const bob = await person(browser, path);
  await alice.getByTitle("Start or join a video call on this board").click();
  await bob.getByTitle("Start or join a video call on this board").click();

  await expect.poll(() => playingRemote(alice), { timeout: 30_000 }).toBe(1);
  await expect.poll(() => playingRemote(bob), { timeout: 30_000 }).toBe(1);
  await expect(alice.getByText("Connecting…")).toHaveCount(0);
  await expect(alice.getByText("Can't connect")).toHaveCount(0);

  // Leaving ends it for the other side too.
  await bob.getByTitle("Leave the video call").click();
  await expect.poll(() => playingRemote(alice), { timeout: 15_000 }).toBe(0);
});

test("a 3D scene renders with WebGL (not a blank box or an error)", async ({ browser }) => {
  const page = await person(browser, `/b/3d-${Date.now().toString(36)}?template=explainer3d`);
  await expect.poll(() => page.locator("canvas").count(), { timeout: 30_000 }).toBeGreaterThan(1);
  await expect(page.getByText("3D needs WebGL")).toHaveCount(0);
  await expect(page.getByText("3D paused")).toHaveCount(0);
  const state = await page.evaluate(() => {
    const big = innerWidth * innerHeight * 0.9;
    const c = [...document.querySelectorAll("canvas")].find((x) => x.clientWidth * x.clientHeight < big && x.clientWidth > 50);
    const gl = (c?.getContext("webgl2") ?? c?.getContext("webgl")) as WebGLRenderingContext | null | undefined;
    const r = c?.getBoundingClientRect();
    return { found: Boolean(c), width: c?.clientWidth ?? 0, lost: gl ? gl.isContextLost() : true, rect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : undefined };
  });
  expect(state).toMatchObject({ found: true, lost: false });
  expect(state.width).toBeGreaterThan(100);
  // Something is drawn: a rendered solar system compresses far worse than an empty box.
  await page.waitForTimeout(1500);
  // The 3D view is the WebGL canvas smaller than the page (the board itself is the big one).
  const shot = await page.screenshot(state.rect ? { clip: state.rect } : {});
  expect(shot.length).toBeGreaterThan(8_000);
});
