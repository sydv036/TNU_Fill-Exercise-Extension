import { useEffect, useRef, useState } from "react";
import { batchProgress, type BatchItemStatus } from "../../src/practice-batch-progress";
import type { RunSession } from "../../src/types";

const labels: Record<BatchItemStatus, string> = {
  completed: "Hoàn thành", queued: "Đang chờ", preparing: "Chuẩn bị", running: "Đang chạy",
  retrying: "Đang thử lại", awaiting_user: "Chờ xác nhận", paused: "Tạm dừng", error: "Có lỗi"
};

export default function BatchProgress({ run }: { run: RunSession }) {
  const [now, setNow] = useState(Date.now);
  const listRef = useRef<HTMLOListElement>(null);
  const currentRef = useRef<HTMLLIElement>(null);
  const progress = batchProgress(run, Math.max(now, Date.now()));
  const retryAt = progress?.retry?.retryAt;
  useEffect(() => {
    setNow(Date.now());
    if (retryAt === undefined) return;
    const timer = window.setInterval(() => { setNow(Date.now()); }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  useEffect(() => {
    const list = listRef.current;
    const current = currentRef.current;
    if (!list || !current) return;
    // Scroll only the list, not the whole side panel or its controls.
    const listBounds = list.getBoundingClientRect();
    const itemBounds = current.getBoundingClientRect();
    if (itemBounds.top < listBounds.top || itemBounds.bottom > listBounds.bottom) {
      list.scrollTop += itemBounds.top - listBounds.top;
    }
  }, [run.id, progress?.currentIndex, progress?.finished]);

  if (!progress) return null;
  const retryLabel = progress.retry && (progress.retry.remainingSeconds > 0 ? `Thử lại sau ${progress.retry.remainingSeconds}s` : "Đang thử lại");
  const status = retryLabel || labels[progress.currentStatus];

  return <section className="batch-tracker" aria-label="Tiến độ chuỗi luyện tập">
    <div className="batch-tracker-heading">
      <h2>Tiến độ chuỗi luyện tập</h2>
      <span className={`batch-status ${progress.currentStatus}`}>{status}</span>
    </div>
    <div className="batch-tracker-count"><strong>{progress.completed}<span>/{progress.total}</span></strong><span>{progress.percentage}%</span></div>
    <div className="batch-tracker-bar" role="progressbar" aria-label="Số bài đã hoàn thành" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.completed} aria-valuetext={`${progress.completed}/${progress.total} bài`}><i style={{ width: `${progress.percentage}%` }} /></div>
    <div className="batch-tracker-meta"><span>{progress.courseCount} học phần</span><span>{progress.waiting} bài đang chờ</span></div>
    <ol className="batch-tracker-list" ref={listRef} aria-label="Danh sách bài trong chuỗi" tabIndex={0}>
      {progress.items.map(({target, status: itemStatus, current}, index) => <li key={target.id} ref={current ? currentRef : undefined} className={`batch-tracker-item ${itemStatus}${current ? " current" : ""}`} aria-current={current ? "step" : undefined} data-status={itemStatus}>
        <span className="batch-step-icon" aria-hidden="true">{itemStatus === "completed" ? "✓" : itemStatus === "retrying" ? "↻" : itemStatus === "error" ? "!" : index + 1}</span>
        <div className="batch-step-content"><b>{target.name}</b><span>{target.courseName}</span>
          {current && <small>{[run.totalOnPage > 0 ? `Trang ${run.page} · ${run.currentQuestion}/${run.totalOnPage} câu` : undefined, run.practiceAutomation ? `Lần làm ${run.practiceAutomation.attemptNumber}/${run.practiceAutomation.maxAttempts}` : undefined, progress.retry ? `Retry lần ${progress.retry.attempt}` : undefined].filter(Boolean).join(" · ")}</small>}
        </div>
        <span className={`batch-status ${itemStatus}`}>{current && retryLabel ? retryLabel : labels[itemStatus]}</span>
      </li>)}
    </ol>
    {progress.finished ? <p className="batch-tracker-feedback completed">Đã hoàn thành tất cả {progress.total} bài trong chuỗi.</p> : ["retrying", "paused", "error", "awaiting_user"].includes(progress.currentStatus) && <p className={`batch-tracker-feedback ${progress.currentStatus}`}>{progress.retry?.reason || run.error || run.message}</p>}
  </section>;
}
