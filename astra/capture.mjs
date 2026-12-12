import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
const dir = process.argv[2];
if (!dir) throw Error("Provide a screenshot directory");
await mkdir(dir, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const [width, height, screen] of [
    [1440, 900, "desktop"],
    [390, 844, "mobile"],
  ]) {
    const page = await browser.newPage({
      viewport: { width, height },
      offline: true,
    });
    page.on("pageerror", (err) => {
      throw err;
    });
    for (const [id, name] of [
      ["a", "current"],
      ["b", "signal"],
      ["c", "folio"],
      ["", "gallery"],
    ]) {
      await page.goto(new URL("index.html#" + id, import.meta.url).href);
      await page.waitForSelector(id ? ".go" : "main");
      const slug = id
        ? "variation-" + id + "-" + name + "-workspace"
        : "gallery";
      await page.screenshot({
        path:
          dir + "/" + slug + "-" + screen + "-" + width + "x" + height + ".png",
      });
      if (!id) continue;
      if (width === 1440)
        await page.screenshot({ path: "astra/" + id + ".jpg", quality: 85 });
      await page.locator(".save").click();
      assert.equal(await page.locator(".save span").innerText(), "Saved");
      await page.locator(".row").nth(1).click();
      await page.locator(".go").click();
      await page.getByLabel("Zoom in").click();
      await page.getByLabel("Fit route").click();
      assert.equal(await page.locator(".active").count(), 1);
    }
  }
} finally {
  await browser.close();
}
