import { expect, test, type Browser, type Page } from "@playwright/test";

/** Labels of every shape on this page's board, read from the live editor. */
const labels = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const editor = Reflect.get(globalThis, "__editor") as { scene: { ordered(): { label?: string }[] } };
    return editor.scene.ordered().map((s) => (s.label ?? "").trim()).filter(Boolean).sort();
  });

/** The connection status button in the top bar, found by what it says. */
const status = (page: Page, text: string | RegExp = "Synced") =>
  page.getByRole("banner").getByRole("button", { name: text, exact: true });

/** A fresh browser with its own storage, like a second person (first-visit tour already seen). */
async function newPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem("canvas:tour-done", "1"));
  return context.newPage();
}

/** A new person on `path`, connected. */
async function person(browser: Browser, path: string): Promise<Page> {
  const page = await newPage(browser);
  await page.goto(path);
  await expect(status(page)).toBeVisible();
  return page;
}

/** The open-canvas point nearest (x, y): not under a panel or card. */
async function freePoint(page: Page, x: number, y: number): Promise<[number, number]> {
  return page.evaluate(
    ([x0, y0]) => {
      for (let r = 0; r < 1200; r += 40) {
        for (let a = 0; a < 360; a += 30) {
          const x = Math.round(x0 + r * Math.cos((a * Math.PI) / 180));
          const y = Math.round(y0 + r * Math.sin((a * Math.PI) / 180));
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
          // The click (and a little around it) lands on plain canvas.
          const clear = [[0, 0], [-30, -30], [30, -30], [-30, 30], [30, 30]].every(
            ([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.tagName === "CANVAS",
          );
          if (clear) return [x, y] as [number, number];
        }
      }
      throw new Error("no free canvas");
    },
    [x, y] as [number, number],
  );
}

/** Draw a sticky note through the UI (on open canvas near x, y) and type into it. */
async function addNote(page: Page, text: string, x: number, y: number): Promise<void> {
  await page.getByRole("button", { name: "Sticky note", exact: true }).click();
  const [px, py] = await freePoint(page, x, y);
  await page.mouse.click(px, py);
  // The new note opens for typing; Enter saves it (Esc would put the old text back).
  const box = page.locator("textarea.z-20");
  await expect(box).toBeVisible();
  await box.fill(text);
  await box.press("Enter");
  await expect(box).toHaveCount(0);
}

const board = (): string => `/b/e2e-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

test("two people see each other's notes and presence", async ({ browser }) => {
  const path = board();
  const alice = await person(browser, path);
  const bob = await person(browser, path);
  await expect(alice.getByLabel("2 people here")).toBeVisible();

  await addNote(alice, "from alice", 400, 300);
  await expect.poll(() => labels(bob)).toEqual(["from alice"]);
  await addNote(bob, "from bob", 700, 450);
  await expect.poll(() => labels(alice)).toEqual(["from alice", "from bob"]);
});

test("two people typing in the same note at once both keep their words", async ({ browser }) => {
  const path = board();
  const alice = await person(browser, path);
  const bob = await person(browser, path);
  await addNote(alice, "plan", 400, 300);
  await expect.poll(() => labels(bob)).toEqual(["plan"]);

  // Both open the note and type at the same moment: Alice at the end, Bob at the start.
  const open = (page: Page) =>
    page.evaluate(() => {
      const editor = Reflect.get(globalThis, "__editor") as { scene: { ordered(): { id: string }[] } };
      const ui = Reflect.get(globalThis, "__ui") as { getState(): { setEditing(id: string): void } };
      const note = editor.scene.ordered()[0];
      if (note) ui.getState().setEditing(note.id);
    });
  await Promise.all([open(alice), open(bob)]);
  const aliceBox = alice.locator("textarea.z-20");
  const bobBox = bob.locator("textarea.z-20");
  await aliceBox.press("End");
  await bobBox.press("Home");
  await Promise.all([aliceBox.pressSequentially(" for launch", { delay: 45 }), bobBox.pressSequentially("Our ", { delay: 120 })]);
  await Promise.all([aliceBox.press("Enter"), bobBox.press("Enter")]);

  for (const page of [alice, bob]) await expect.poll(() => labels(page)).toEqual(["Our plan for launch"]);
});

test("edits made offline merge when the browser reconnects", async ({ browser }) => {
  const path = board();
  const alice = await person(browser, path);
  const bob = await person(browser, path);

  // Bob goes offline with the app's own switch (it cuts the server and the peer links).
  await status(bob).click();
  await expect(status(bob, "Offline")).toBeVisible();
  await addNote(alice, "online edit", 400, 300);
  await addNote(bob, "offline edit", 700, 450);
  await expect(status(bob, /^Offline · \d+ queued$/)).toBeVisible();
  await expect.poll(() => labels(alice)).toEqual(["online edit"]);
  expect(await labels(bob)).toEqual(["offline edit"]);

  await status(bob, /^Offline · \d+ queued$/).click();
  const both = ["offline edit", "online edit"];
  await expect.poll(() => labels(alice), { timeout: 30_000 }).toEqual(both);
  await expect.poll(() => labels(bob), { timeout: 30_000 }).toEqual(both);
  await expect(status(bob)).toBeVisible();
});

test("a board survives a reload (stored and replayed)", async ({ browser }) => {
  const path = board();
  const alice = await person(browser, path);
  await addNote(alice, "keep me", 400, 300);
  await expect.poll(() => labels(alice)).toEqual(["keep me"]);
  await expect(status(alice)).toBeVisible();
  const late = await person(browser, path);
  await expect.poll(() => labels(late)).toEqual(["keep me"]);
});

test("a private board syncs with its key and refuses a link without it", async ({ browser }) => {
  const alice = await newPage(browser);
  await alice.goto("/boards");
  await alice.getByRole("button", { name: /Private E2EE/ }).click();
  await expect(alice).toHaveURL(/private=1#k=/);
  await expect(status(alice)).toBeVisible();
  await addNote(alice, "secret", 400, 300);
  await expect(status(alice)).toBeVisible();

  const fullLink = alice.url();
  const bob = await person(browser, new URL(fullLink).pathname + new URL(fullLink).search + new URL(fullLink).hash);
  await expect.poll(() => labels(bob)).toEqual(["secret"]);

  const stranger = await newPage(browser);
  await stranger.goto(new URL(fullLink).pathname);
  await expect(status(stranger, "Needs the key")).toBeVisible();
  expect(await labels(stranger)).toEqual([]);
});
