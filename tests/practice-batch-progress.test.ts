import { describe, expect, it } from "vitest";
import { batchProgress } from "../src/practice-batch-progress";
import type { QuizTarget, RunSession } from "../src/types";

const targets: QuizTarget[] = Array.from({ length: 8 }, (_, i) => ({
  id: `quiz-${i}`, name: `Practice ${i}`, courseId: i < 3 ? "A" : "B", courseName: i < 3 ? "Course A" : "Course B",
  week: "1", category: "Test", url: `https://tnu.aum.edu.vn/mod/quiz/view.php?id=${i + 1}`, assessmentKind: "practice", source: "auto"
}));
const run: RunSession = {
  id: "run", executionEpoch: "epoch", target: targets[3]!, mode: "from_start", status: "answering", startedAt: "2026-12-28", updatedAt: "2026-12-28",
  page: 1, currentQuestion: 2, totalOnPage: 5, processedQuestionIds: [], startAnchorUsed: false, memorySourceQuizKeys: [],
  knowledgeMaterialIds: [], reviewEveryAnswer: false, message: "Working", practiceBatch: { targets, currentIndex: 3 }
};
const execution: NonNullable<RunSession["activeExecution"]> = { requestId: "req", executionEpoch: "epoch", questionId: "q", providerId: "deepseek_web", modelId: "", status: "waiting" };
const retry: NonNullable<RunSession["webRetryProgress"]> = { requestId: "req", executionEpoch: "epoch", attempt: 2, retryAt: 35000, reason: "Rate limit" };

describe("batch progress view", () => {
  it("preserves mixed-course order and separates completed, current and waiting items", () => {
    const progress = batchProgress(run, 10000)!;
    expect(progress).toMatchObject({ total: 8, completed: 3, waiting: 4, percentage: 37.5, courseCount: 2, finished: false });
    expect(progress.items.map(item => item.status)).toEqual(["completed", "completed", "completed", "running", "queued", "queued", "queued", "queued"]);
    expect(progress.items.map(item => item.target.id)).toEqual(targets.map(target => target.id));
    expect(progress.items.filter(item => item.current)).toHaveLength(1);
  });
  it.each([ ["preparing", "preparing"], ["navigating", "running"], ["awaiting_user", "awaiting_user"], ["paused", "paused"], ["error", "error"] ] as const)("maps %s accurately", (status, expected) => {
    expect(batchProgress({ ...run, status }, 0)?.currentStatus).toBe(expected);
  });
  it("shows a retry countdown for the correct current execution, then shows retry in progress", () => {
    expect(batchProgress({ ...run, activeExecution: execution, webRetryProgress: retry }, 10900)).toMatchObject({ currentStatus: "retrying", retry: { attempt: 2, remainingSeconds: 25 } });
    expect(batchProgress({ ...run, activeExecution: execution, webRetryProgress: retry }, 35001)?.retry?.remainingSeconds).toBe(0);
  });
  it("does not display stale retries after stop, a new epoch, new request, or completion", () => {
    for (const patch of [{status:"paused" as const}, {executionEpoch:"new"}, {activeExecution:{...execution,requestId:"other"}}, {activeExecution:{...execution,status:"completed" as const}}]) {
      expect(batchProgress({...run, activeExecution:execution,webRetryProgress:retry,...patch},10000)?.retry).toBeUndefined();
    }
  });
  it("does not count the final active item as completed before the run is finished", () => {
    const last = {...run, target: targets[7]!, practiceBatch:{targets,currentIndex:7}};
    expect(batchProgress(last,0)).toMatchObject({completed:7, percentage:87.5, waiting:0, finished:false});
    const finished = batchProgress({...last,status:"completed"},0)!;
    expect(finished).toMatchObject({completed:8, percentage:100, waiting:0, finished:true});
    expect(finished.items.every(item=>item.status === "completed" && !item.current)).toBe(true);
  });
  it("does not render a tracker for a single run or empty batch", () => {
    expect(batchProgress({...run,practiceBatch:undefined},0)).toBeUndefined();
    expect(batchProgress({...run,practiceBatch:{targets:[],currentIndex:0}},0)).toBeUndefined();
  });
});
