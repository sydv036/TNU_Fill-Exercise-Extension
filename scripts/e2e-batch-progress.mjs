import { chromium } from "playwright-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const extension = path.resolve(process.env.TNU_E2E_EXTENSION || "release/production/chrome-mv3");
const browserPath = process.env.TNU_E2E_BROWSER || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const profile = await mkdtemp(path.join(tmpdir(), "tnu-batch-progress-"));
let context;
const targets = Array.from({length:8},(_,i)=>({id:`quiz-${i}`, name:`Bài luyện tập ${i+1}`, courseId:i<3?"a":i<6?"b":"c", courseName:i<3?"Lập trình hướng đối tượng":i<6?"Cơ sở dữ liệu và quản trị hệ thống":"Mạng máy tính", week:"1", category:"Test", url:`https://tnu.aum.edu.vn/mod/quiz/view.php?id=${i+1}`, assessmentKind:"practice", source:"auto"}));
const now = new Date().toISOString();
const run = {id:"ui-progress",executionEpoch:"epoch",target:targets[0],status:"preparing",mode:"from_start",provider:"deepseek_web",startedAt:now,updatedAt:now,page:1,currentQuestion:0,totalOnPage:0,processedQuestionIds:[],startAnchorUsed:false,memorySourceQuizKeys:[],reviewEveryAnswer:false,knowledgeMaterialIds:[],message:"Preparing",practiceBatch:{targets,currentIndex:0}};
try {
  context = await chromium.launchPersistentContext(profile,{executablePath:browserPath,headless:true,viewport:{width:430,height:850},args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker",{timeout:15000});
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html`);
  await panel.locator('button[title="Đang chạy"]').click();
  const setRun = patch => panel.evaluate(runSession=>chrome.storage.session.set({runSession}),{...run,...patch});
  const tracker = panel.locator('.batch-tracker');
  const bar = tracker.getByRole('progressbar');
  const rows = tracker.locator('.batch-tracker-item');
  const current = tracker.locator('[aria-current="step"]');
  const waitForState = async (complete,status) => {
    await panel.waitForFunction(({complete,status})=>document.querySelector('.batch-tracker-bar')?.getAttribute('aria-valuenow')===String(complete) && document.querySelector('.batch-tracker-item[aria-current="step"]')?.getAttribute('data-status')===status,{complete,status});
  };
  await setRun({});
  await waitForState(0,'preparing');
  assert.equal(await rows.count(),8);
  const activeExecution={requestId:'request',executionEpoch:'epoch',questionId:'q',providerId:'deepseek_web',modelId:'',status:'waiting'};
  const progressed={target:targets[3],practiceBatch:{targets,currentIndex:3},status:'answering',page:1,currentQuestion:2,totalOnPage:5};
  await setRun(progressed);
  await waitForState(3,'running');
  assert.match(await tracker.locator('.batch-tracker-count').innerText(),/37\.5%/);
  assert.equal(await tracker.locator('[data-status="completed"]').count(),3);
  assert.equal(await tracker.locator('[data-status="queued"]').count(),4);
  assert.match(await current.innerText(),/Cơ sở dữ liệu/);
  await setRun({...progressed,activeExecution,webRetryProgress:{requestId:'request',executionEpoch:'epoch',attempt:2,retryAt:Date.now()+12000,reason:'Rate limit'}});
  await waitForState(3,'retrying');
  const countdown=()=>current.locator('.batch-status').innerText();
  const first=await countdown();
  assert.match(first,/Thử lại sau \d+s/);
  await panel.waitForFunction(previous=>document.querySelector('.batch-tracker-item.current .batch-status')?.textContent!==previous,first);
  assert.notEqual(await countdown(),first);
  for(const width of [330,430]) {
    await panel.setViewportSize({width,height:850});
    assert.equal(await tracker.evaluate(el=>el.scrollWidth<=el.clientWidth),true,`Tracker overflows at ${width}px`);
    assert.equal(await tracker.locator('.batch-tracker-list').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  }
  if(process.env.TNU_E2E_SCREENSHOT) await panel.screenshot({path:process.env.TNU_E2E_SCREENSHOT});
  await setRun({...progressed,status:'paused',message:'Paused'});
  await waitForState(3,'paused');
  await setRun({...progressed,status:'error',error:'Provider unavailable'});
  await waitForState(3,'error');
  assert.match(await tracker.locator('.batch-tracker-feedback').innerText(),/Provider unavailable/);
  await setRun({...progressed,target:targets[7],practiceBatch:{targets,currentIndex:7},status:'completed'});
  await panel.waitForFunction(()=>document.querySelector('.batch-tracker-bar')?.getAttribute('aria-valuenow')==='8');
  assert.equal(await bar.getAttribute('aria-valuemax'),'8');
  assert.equal(await tracker.locator('[data-status="completed"]').count(),8);
  assert.equal(await current.count(),0);
  await setRun({practiceBatch:undefined});
  await tracker.waitFor({state:'detached'});
  console.log('PASS: batch progress, mixed-course order, live retry countdown, narrow layout, pause/error, completion and single-run isolation.');
} finally {
  await context?.close().catch(()=>undefined);
  await rm(profile,{recursive:true,force:true}).catch(()=>undefined);
}
