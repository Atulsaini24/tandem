import { expect, test } from "@playwright/test";

test("without Ollama, the AI and voice commands run on the server's hosted model", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("canvas:tour-done", "1"));
  // No Ollama here, whatever runs on this machine: its port refuses.
  await page.route(/^http:\/\/(localhost|127\.0\.0\.1):11434\//, (route) => route.abort("connectionrefused"));
  await page.goto(`/b/ai-${Date.now().toString(36)}`);
  await expect(page.getByRole("banner").getByRole("button", { name: "Synced", exact: true })).toBeVisible();

  type Ui = { getState(): { aiModel: string } };
  type Ed = { ai: { voiceCommand(t: string): Promise<string> }; scene: { ordered(): { label?: string }[] } };
  // The app finds no local Ollama and switches to the hosted model by itself.
  await expect.poll(() => page.evaluate(() => (Reflect.get(globalThis, "__ui") as Ui).getState().aiModel)).toBe("hosted:fake-model");

  // What speech recognition heard → the hosted AI → two notes on the board.
  const said = await page.evaluate(() => (Reflect.get(globalThis, "__editor") as Ed).ai.voiceCommand("add two notes about the launch"));
  expect(said).not.toMatch(/couldn't|wrong/i);
  await expect
    .poll(() => page.evaluate(() => (Reflect.get(globalThis, "__editor") as Ed).scene.ordered().map((s) => (s.label ?? "").trim()).filter(Boolean).sort()))
    .toEqual(["Hosted note one", "Hosted note two"]);
});
