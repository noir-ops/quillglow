export function studyPilotQuestions(exam: { mcqs?: unknown } | null) {
  const mcqs: any[] = Array.isArray(exam?.mcqs) ? exam.mcqs : []

  // Also converts correctIndex (0-3, how the Study Agent stores it) into
  // correctAnswer as a LETTER, matching mock_exam_attempts' shape — this
  // is what lets the same retake/grading UI handle both sources.
  return mcqs
    .filter((q: any) => q?.question && Array.isArray(q?.options) && q.options.length > 0)
    .map((q: any) => {
      const idx = Number(q?.correctIndex)
      const safeIdx = Number.isInteger(idx) && idx >= 0 && idx < q.options.length ? idx : 0
      return {
        question: String(q.question),
        options: q.options.map((o: any) => String(o)),
        correctAnswer: String.fromCharCode(65 + safeIdx),
        explanation: q?.explanation ? String(q.explanation) : "",
        difficulty: q?.difficulty ?? "medium",
      }
    })
}
