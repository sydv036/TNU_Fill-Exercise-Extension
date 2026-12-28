import { chromium } from "playwright-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const extension = path.resolve(process.env.TNU_E2E_EXTENSION || "release/production/chrome-mv3");
const browserPath = process.env.TNU_E2E_BROWSER || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const profile = await mkdtemp(path.join(tmpdir(), "tnu-batch-selection-"));
let context;
const quiz = (id, courseId, name, assessmentKind = "practice") => ({
  id: `${courseId}:${id}`, courseId, courseName: courseId === "a" ? "Course A" : "Course B",
  category: "Test", week: "1", name, url: `https://tnu.aum.edu.vn/mod/quiz/view.php?id=${id}`,
  assessmentKind, source: "auto"
});
try {
  context = await chromium.launchPersistentContext(profile, { executablePath: browserPath, headless: true, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15_000 });
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html`);
  const queue = [quiz(1,"a","Practice A1"),quiz(2,"a","Practice A2"),quiz(3,"b","Practice B1"),quiz(4,"b","Practice B2"),quiz(5,"b","Graded B","graded")];
  const saved = await panel.evaluate(queue => chrome.runtime.sendMessage({ type: "SAVE_QUEUE", queue }), queue);
  assert.equal(saved.ok, true);
  await panel.locator('button[title="Hàng đợi"]').click();
  await panel.locator(".queue-card").last().waitFor();
  const checkbox = name => panel.locator(".queue-card").filter({ hasText: name }).locator(".batch-check input");
  await panel.locator(".batch-course-picker button").filter({ hasText: "Course A" }).click();
  assert.equal(await checkbox("Practice A1").isChecked(), true);
  assert.equal(await checkbox("Practice A2").isChecked(), true);
  assert.equal(await checkbox("Practice B1").isEnabled(), true);
  await checkbox("Practice B1").check();
  assert.equal(await checkbox("Practice A1").isChecked(), true);
  await panel.locator('button[title="Khóa học"]').click();
  await panel.locator('button[title="Hàng đợi"]').click();
  assert.equal(await checkbox("Practice A1").isChecked(), true);
  assert.equal(await checkbox("Practice B1").isChecked(), true);
  await panel.locator(".batch-course-picker button").filter({ hasText: "Course B" }).click();
  assert.equal(await checkbox("Practice B2").isChecked(), true);
  assert.equal(await checkbox("Practice A2").isChecked(), true);
  await panel.locator(".batch-course-picker button").filter({ hasText: "Course B" }).click();
  assert.equal(await checkbox("Practice B1").isChecked(), false);
  assert.equal(await checkbox("Practice A1").isChecked(), true);
  await panel.getByRole("button", { name: "Chọn tất cả", exact: true }).click();
  for (const name of ["Practice A1","Practice A2","Practice B1","Practice B2"]) assert.equal(await checkbox(name).isChecked(), true);
  assert.equal(await checkbox("Graded B").count(), 0);
  await panel.getByRole("button", { name: "Chạy chuỗi 4 bài" }).click();
  await panel.locator(".batch-summary").waitFor();
  const summary = await panel.locator(".batch-summary").innerText();
  assert.match(summary, /Course A.*Practice A1/);
  assert.match(summary, /Course B.*Practice B2/);
  console.log("PASS: multi-course selection, group toggles, navigation persistence, select all, graded exclusion, multi-course batch summary.");
} finally {
  await context?.close().catch(() => undefined);
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}
