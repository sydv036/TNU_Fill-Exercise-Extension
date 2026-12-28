import type { QuizTarget, RunSession } from "./types";

export type BatchItemStatus = "completed" | "queued" | "preparing" | "running" | "retrying" | "awaiting_user" | "paused" | "error";

export function batchProgress(run: RunSession, now: number) {
  const batch = run.practiceBatch;
  if (!batch?.targets.length) return undefined;
  const total = batch.targets.length;
  const currentIndex = Math.max(0, Math.min(total - 1, Math.trunc(batch.currentIndex) || 0));
  const finished = run.status === "completed" && currentIndex === total - 1;
  const completed = finished ? total : currentIndex;
  const retry = run.webRetryProgress;
  // A retry from a stopped, previous, or already completed request is not live.
  const activeRetry = retry && retry.executionEpoch === run.executionEpoch && retry.requestId === run.activeExecution?.requestId
    && run.activeExecution.executionEpoch === run.executionEpoch && ["waiting", "dispatching", "in_flight"].includes(run.activeExecution.status)
    && (run.status === "answering" || run.status === "awaiting_user") ? retry : undefined;
  let currentStatus: BatchItemStatus;
  if (run.status === "error") currentStatus = "error";
  else if (run.status === "paused" || run.status === "completed") currentStatus = "paused";
  else if (activeRetry) currentStatus = "retrying";
  else if (run.status === "awaiting_user") currentStatus = run.activeExecution?.executionEpoch === run.executionEpoch
    && run.activeExecution && ["waiting", "dispatching", "in_flight"].includes(run.activeExecution.status) ? "running" : "awaiting_user";
  else if (run.status === "preparing" || run.status === "idle" || run.status === "scanning") currentStatus = "preparing";
  else currentStatus = "running";

  const items: { target: QuizTarget; status: BatchItemStatus; current: boolean }[] = batch.targets.map((target, index) => ({
    target,
    status: index < completed ? "completed" : index === currentIndex ? currentStatus : "queued",
    current: !finished && index === currentIndex
  }));

  return {
    total, completed, currentIndex, finished, items, currentStatus: finished ? "completed" as const : currentStatus,
    percentage: Math.floor(completed / total * 1000) / 10, waiting: finished ? 0 : total - currentIndex - 1,
    courseCount: new Set(batch.targets.map(target => target.courseId)).size,
    retry: activeRetry && !finished ? { ...activeRetry, remainingSeconds: Math.max(0, Math.ceil((activeRetry.retryAt - now) / 1000)) } : undefined
  };
}
