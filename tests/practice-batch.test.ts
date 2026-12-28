import { describe, expect, it } from "vitest";
import { groupPracticeTargets, practiceBatchIssue, togglePracticeGroup } from "../src/practice-batch";
import type { QuizTarget } from "../src/types";

function target(id: string, courseId = "course-1", courseName = "Môn 1", assessmentKind: QuizTarget["assessmentKind"] = "practice"): QuizTarget {
  return {
    id,
    courseId,
    courseName,
    category: "Ngành chung",
    week: `Tuần ${id}`,
    name: `Bài luyện tập ${id}`,
    url: `https://tnu.aum.edu.vn/mod/quiz/view.php?id=${id}`,
    assessmentKind,
    source: "auto"
  };
}

describe("practice batch selection", () => {
  it("accepts more than two practices from the same course", () => {
    expect(practiceBatchIssue([target("1"), target("2"), target("3"), target("4")])).toBeUndefined();
  });

  it("accepts a mixed-course batch", () => {
    expect(practiceBatchIssue([target("1"), target("2", "course-2", "Môn 2")])).toBeUndefined();
  });

  it("adds and removes whole groups without clearing another course", () => {
    const course1 = [target("1"), target("2")];
    const course2 = [target("3", "course-2"), target("4", "course-2")];
    expect(togglePracticeGroup(["1"], course2)).toEqual(["1", "3", "4"]);
    expect(togglePracticeGroup(["1", "3", "4"], course2)).toEqual(["1"]);
    expect(togglePracticeGroup(["1", "3"], course2)).toEqual(["1", "3", "4"]);
    expect(togglePracticeGroup(["1", "2", "3"], course1)).toEqual(["3"]);
  });
  it("rejects duplicate quizzes, missing courses, invalid URLs and graded assessments", () => {
    expect(practiceBatchIssue([target("1"), target("1", "course-2")])).toBeDefined();
    expect(practiceBatchIssue([target("1", "")])).toBeDefined();
    expect(practiceBatchIssue([{ ...target("1"), url: "https://example.com/quiz" }])).toBeDefined();
    expect(practiceBatchIssue([target("1", "course-1", "Môn 1", "graded")])).toBeDefined();
  });
  it("groups every practice by course and excludes graded assessments", () => {
    const groups = groupPracticeTargets([
      target("1"),
      target("2"),
      target("3", "course-2", "Môn 2"),
      target("4", "course-2", "Môn 2"),
      target("5", "course-2", "Môn 2"),
      target("6", "course-2", "Môn 2", "graded")
    ]);
    expect(groups.map((group) => [group.courseName, group.targets.length])).toEqual([["Môn 1", 2], ["Môn 2", 3]]);
  });
});
