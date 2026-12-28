import type { PracticeBatchCourseContext, QuizTarget, RunSession } from "./types";
import { quizKey } from "./answer-memory";
import { isSupportedQuizTarget, quizModuleId } from "./quiz-navigation";

export interface PracticeBatchGroup {
  courseId: string;
  courseName: string;
  targets: QuizTarget[];
}

export function practiceBatchIssue(targets: QuizTarget[]): string | undefined {
  if (!targets.length) return "Chưa chọn bài luyện tập nào.";
  if (targets.some((target) => target.assessmentKind !== "practice")) return "Chuỗi chỉ nhận bài luyện tập.";
  if (targets.some((target) => !target.courseId.trim() || !isSupportedQuizTarget(target.url))) return "Có bài luyện tập thiếu học phần hoặc URL không hợp lệ.";
  if (new Set(targets.map(target => target.id)).size !== targets.length || new Set(targets.map(target => quizModuleId(target.url))).size !== targets.length) return "Chuỗi có bài luyện tập bị trùng.";
  return undefined;
}

export function groupPracticeTargets(targets: QuizTarget[]): PracticeBatchGroup[] {
  const groups = new Map<string, PracticeBatchGroup>();
  for (const target of targets) {
    if (target.assessmentKind !== "practice") continue;
    const courseId = target.courseId.trim();
    if (!courseId) continue;
    const group = groups.get(courseId) ?? { courseId, courseName: target.courseName, targets: [] };
    group.targets.push(target);
    groups.set(courseId, group);
  }
  return [...groups.values()];
}

export function togglePracticeGroup(selectedIds: string[], targets: QuizTarget[]): string[] {
  const ids = targets.filter(target => target.assessmentKind === "practice").map(target => target.id);
  const group = new Set(ids);
  return ids.every(id => selectedIds.includes(id))
    ? selectedIds.filter(id => !group.has(id))
    : [...new Set([...selectedIds, ...ids])];
}

// Keep learned answers and chosen materials scoped to the current course.
export function practiceBatchNextCourseContext(run: RunSession, nextTarget: QuizTarget): { courseContexts: PracticeBatchCourseContext[]; context: PracticeBatchCourseContext } {
  const current: PracticeBatchCourseContext = {
    courseId: run.target.courseId,
    memorySourceQuizKeys: [...new Set([...(run.memorySourceQuizKeys ?? (run.memorySourceQuizKey ? [run.memorySourceQuizKey] : [])), quizKey(run.target)])],
    knowledgeMaterialIds: [...(run.knowledgeMaterialIds ?? [])]
  };
  const courseContexts = [...(run.practiceBatch?.courseContexts ?? []).filter(item => item.courseId !== current.courseId), current];
  const context = courseContexts.find(item => item.courseId === nextTarget.courseId)
    ?? { courseId: nextTarget.courseId, memorySourceQuizKeys: [], knowledgeMaterialIds: [] };
  return { courseContexts, context };
}
