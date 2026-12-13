import { type NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { aiChatCompletion, isAIConfigured } from "@/lib/ai/provider"
import { studyPilotQuestions } from "@/lib/study-pilot-questions"
import { withUserQuota } from "@/lib/services/quota"
import { emitLearningEvent, recordLearningEvents, refreshScores } from "@/lib/services/learning-graph"

// ==========================
// POST - Generate Mock Exam
// ==========================
export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }


    const body = await req.json()

    if (body.retake === true) return await gradeExam(supabase, user.id, body, true)

    // ==========================
    // VALIDATION
    // ==========================
    const {
      documentText,
      documentIds,
      questionCount = 10,
      difficulty = "medium",
      timeLimit = null,
      mcqType = "mixed",
      fromSyllabus = false,
      subject,
      syllabus,
      topicFocus,
    } = body

    // Two valid sources: an uploaded document, or the learner's syllabus.
    if (!fromSyllabus && (!documentText || documentText.trim().length === 0)) {
      return NextResponse.json({ error: "No document content provided" }, { status: 400 })
    }
    if (fromSyllabus && !subject) {
      return NextResponse.json({ error: "A subject is required to generate from your syllabus" }, { status: 400 })
    }

    if (!(await isAIConfigured())) {
      return NextResponse.json({ error: "AI provider API key not configured" }, { status: 500 })
    }

    return await withUserQuota(user.id, "mock_exam", async () => {
      // ==========================
      // PROMPT ENGINEERING
      // ==========================
      const difficultyInstruction: Record<string, string> = {
        easy: "Focus on basic recall.",
        medium: "Focus on application.",
        hard: "Focus on analysis.",
        exam: "Simulate real exam difficulty.",
        mixed: "Mix easy, medium, hard.",
      }

      const singleRatio =
        mcqType === "single"
          ? questionCount
          : mcqType === "multiple"
            ? 0
            : Math.round(questionCount * 0.6)

      const multipleRatio = questionCount - singleRatio

      const mcqTypeInstruction =
        mcqType === "single"
          ? `All ${questionCount} questions are single-answer.`
          : mcqType === "multiple"
            ? `All ${questionCount} questions are multiple-answer.`
            : `Mix ${singleRatio} single and ${multipleRatio} multiple questions.`

      // When generating from the syllabus there's no source document — the
      // curriculum itself is the grounding, so the model is told what to cover
      // rather than given text to draw from.
      const contentBlock = fromSyllabus
        ? `SYLLABUS: ${syllabus ?? "the learner's syllabus"}
  SUBJECT: ${subject}
  ${topicFocus ? `TOPIC FOCUS: ${topicFocus}` : "Cover a representative spread of the subject's topics."}

  Write questions in the style, terminology, notation and marking conventions of this syllabus. Match the difficulty and phrasing a student would meet in a real ${syllabus ?? ""} ${subject} paper.`
        : `CONTENT:
  ${(documentText ?? "").substring(0, 12000)}`

      const prompt = `
  Generate ${questionCount} MCQ questions.

  ${contentBlock}

  ${difficultyInstruction[difficulty]}

  ${mcqTypeInstruction}

  Return ONLY JSON in exactly this shape:
  {
    "questions": [
      {
        "question": "A leaf is adapted for photosynthesis. Which feature helps gases diffuse rapidly into the leaf?",
        "options": [
          "A thin, flat blade giving a short diffusion path",
          "A thick waxy cuticle on the upper surface",
          "Densely packed palisade cells",
          "A deep layer of xylem in the midrib"
        ],
        "type": "single",
        "correctAnswer": "A",
        "explanation": "A thin blade shortens the diffusion distance, so gases reach the mesophyll faster.",
        "difficulty": "easy"
      }
    ]
  }

  CRITICAL rules for "options":
  - Each entry MUST be the full answer text a student reads and chooses between.
  - Do NOT return letters ("A", "B", "C", "D") as the option values, and do NOT
    prefix the text with a letter or number — the interface adds the A/B/C/D
    labels itself from position.
  - Provide exactly 4 options unless the question type requires otherwise.
  - "correctAnswer" is the LETTER of the correct option by position, where the
    first option is "A", the second "B", and so on.
  `

      // ==========================
      // AI PROVIDER CALL
      // ==========================
      const response = await aiChatCompletion({
        messages: [
          {
            role: "system",
            content: "Return ONLY valid JSON. No markdown.",
          },
          { role: "user", content: prompt },
        ],
        temperature: difficulty === "exam" ? 0.5 : 0.7,
        max_tokens: 6000,
      }, { task: "exam_generation", agent: "study_ai" })

      if (!response.ok) {
        const err = await response.text()
        console.error("[AI PROVIDER ERROR]", err)
        return NextResponse.json({ error: "AI API error" }, { status: 500 })
      }

      const data = await response.json()
      const textResponse = data?.choices?.[0]?.message?.content

      if (!textResponse || textResponse.trim().length === 0) {
        console.error("[EMPTY AI RESPONSE]", data)
        return NextResponse.json({ error: "Empty AI response" }, { status: 500 })
      }

      // ==========================
      // SAFE JSON PARSE
      // ==========================
      let result
      try {
        let cleaned = textResponse.trim()
        cleaned = cleaned.replace(/```json/g, "").replace(/```/g, "")
        result = JSON.parse(cleaned)
      } catch (e) {
        console.error("[JSON PARSE FAILED]", textResponse)
        return NextResponse.json(
          {
            error: "Invalid AI JSON",
            debug: textResponse.slice(0, 500),
          },
          { status: 500 },
        )
      }

      if (!Array.isArray(result.questions) || !result.questions.length) {
        return NextResponse.json({ error: "Invalid question format" }, { status: 500 })
      }

      // ==========================
      // CREATE ATTEMPT
      // ==========================
      const { data: attempt, error: attemptError } = await supabase
        .from("mock_exam_attempts")
        .insert({
          user_id: user.id,
          document_ids: documentIds || [],
          total_questions: result.questions.length,
          difficulty,
          time_limit_minutes: timeLimit,
          // Null for document-generated papers; set when built from curriculum.
          subject: fromSyllabus ? subject : null,
          syllabus: fromSyllabus ? (syllabus ?? null) : null,
          questions: result.questions,
          user_answers: [],
          status: "in_progress",
          started_at: new Date().toISOString(),
        })
        .select("id")
        .single()

      if (attemptError) {
        console.error("[INSERT ERROR]", attemptError)
        return NextResponse.json(
          { error: "Failed to create attempt", detail: attemptError.message },
          { status: 500 },
        )
      }

      return NextResponse.json({
        attemptId: attempt.id,
        questions: result.questions.map((q: any, i: number) => ({
          id: i,
          question: q.question,
          options: q.options,
          type: q.type || "single",
          difficulty: q.difficulty,
        })),
        totalQuestions: result.questions.length,
        timeLimit,
      })
    }, { refundOnClientError: true })
  } catch (error) {
    console.error("[POST CRASH]", error)
    return NextResponse.json(
      {
        error: "Failed to generate exam",
        details: error instanceof Error ? error.message : "unknown",
      },
      { status: 500 },
    )
  }
}

// ==========================
// PUT - Grade Exam
// ==========================
export async function PUT(req: NextRequest) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    return await gradeExam(supabase, user.id, await req.json())
  } catch (error) {
    console.error("[mock-exam] grading failed", error)
    return NextResponse.json({ error: "Failed to grade exam" }, { status: 500 })
  }
}

async function gradeExam(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  body: Record<string, unknown>,
  newAttempt = false,
) {
  const { attemptId, userAnswers = [], timeTaken = 0, source } = body
  if (typeof attemptId !== "string" || !attemptId || !Array.isArray(userAnswers) ||
      typeof timeTaken !== "number" || !Number.isFinite(timeTaken) || timeTaken < 0)
    return NextResponse.json({ error: "Invalid exam submission" }, { status: 400 })
  if (newAttempt && source !== "mock" && source !== "study-pilot")
    return NextResponse.json({ error: "Invalid saved exam source" }, { status: 400 })

  const attempt = newAttempt && source === "study-pilot"
    ? await loadStudyPilotExam(supabase, userId, attemptId)
    : await supabase.from("mock_exam_attempts")
      .select("id,questions,total_questions,difficulty,subject,syllabus,time_limit_minutes,document_ids")
      .eq("id", attemptId).eq("user_id", userId).maybeSingle()
  if (attempt.error) return NextResponse.json({ error: "Could not load the exam. Please retry." }, { status: 503 })
  if (!attempt.data) return NextResponse.json({ error: "Attempt not found" }, { status: 404 })
  const exam = attempt.data
  const questions = Array.isArray(exam.questions) ? exam.questions : JSON.parse(exam.questions || "[]")
  if (!questions.length) return NextResponse.json({ error: "This exam has no questions." }, { status: 409 })

  let correctCount = 0

  const gradedAnswers = (questions || []).map((q: any, idx: number) => {
    const userAnswer = userAnswers[idx]
    const isMultiple = Array.isArray(q.correctAnswer)

    let isCorrect = false
    let isPartial = false

    if (isMultiple) {
      const correct = q.correctAnswer || []
      const user = Array.isArray(userAnswer) ? userAnswer : userAnswer ? [userAnswer] : []

      const fullMatch =
        correct.every((c: string) => user.includes(c)) &&
        user.every((c: string) => correct.includes(c))

      const partial = !fullMatch && correct.some((c: string) => user.includes(c))

      isCorrect = fullMatch
      isPartial = partial

      if (fullMatch) correctCount++
      else if (partial) correctCount += 0.5
    } else {
      isCorrect = userAnswer === q.correctAnswer
      if (isCorrect) correctCount++
    }

    return {
      questionIndex: idx,
      userAnswer,
      correctAnswer: q.correctAnswer,
      isCorrect,
      isPartial,
      explanation: q.explanation,
    }
  })

  const scorePercentage = (correctCount / questions.length) * 100
  const scores = {
    user_answers: userAnswers,
    correct_answers: Number(correctCount),
    score_percentage: Number(scorePercentage.toFixed(2)),
    time_taken_seconds: Math.floor(timeTaken),
    status: "completed",
    completed_at: new Date().toISOString(),
  }
  const table = supabase.from("mock_exam_attempts")
  const { data: saved, error: saveError } = await (newAttempt
    ? table.insert({
      ...scores, user_id: userId, questions, total_questions: questions.length,
      subject: exam.subject, syllabus: exam.syllabus, difficulty: exam.difficulty,
      time_limit_minutes: exam.time_limit_minutes, document_ids: exam.document_ids || [],
      started_at: new Date(Date.now() - Math.min(timeTaken, 86400) * 1000).toISOString(),
    })
    : table.update(scores).eq("id", attemptId).eq("user_id", userId))
    .select("id").maybeSingle()
  if (saveError || !saved)
    return NextResponse.json({ error: "Failed to save results. Please retry." }, { status: 503 })

  // Publish progress only after the score has been persisted.
  void recordLearningEvents(gradedAnswers.map((grade: { questionIndex: number; isCorrect: boolean; isPartial: boolean }) => {
    const question = questions[grade.questionIndex]
    return {
      userId, eventType: "quiz_answer" as const, source: "mock-exam",
      rawTopic: question.topic || question.concept || null,
      subject: exam.subject || null,
      outcome: grade.isCorrect ? "correct" as const : grade.isPartial ? "partial" as const : "incorrect" as const,
      payload: { attemptId: saved.id, questionIndex: grade.questionIndex, difficulty: exam.difficulty },
    }
  }))
  emitLearningEvent({
    userId, eventType: "exam_attempt", source: "mock-exam",
    subject: exam.subject || null, score: scorePercentage, maxScore: 100,
    durationMs: timeTaken * 1000,
    payload: { attemptId: saved.id, totalQuestions: questions.length },
  })
  refreshScores(userId, undefined, exam.subject || undefined)

  return NextResponse.json({
    correctAnswers: correctCount,
    totalQuestions: questions.length,
    scorePercentage: Number(scorePercentage.toFixed(2)),
    gradedAnswers,
    // Was omitted, so the results screen read undefined and rendered
    // "NaN:NaN" for Time Taken.
    timeTaken: Number(timeTaken) || 0,
  })
}

async function loadStudyPilotExam(supabase: Awaited<ReturnType<typeof createClient>>, userId: string, id: string) {
  const { data, error } = await supabase.from("study_agent_sessions")
    .select("subject,generated_exam").eq("id", id).eq("user_id", userId).maybeSingle()
  return { error, data: data ? {
    questions: studyPilotQuestions(data.generated_exam), subject: data.subject, syllabus: null,
    difficulty: "mixed", time_limit_minutes: null, document_ids: [],
  } : null }
}

// ==========================
// GET - History
// ==========================
export async function GET(req: NextRequest) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { searchParams } = new URL(req.url)
    const id = searchParams.get("id")

    if (id) {
      const { data, error } = await supabase
        .from("mock_exam_attempts")
        .select("*")
        .eq("id", id)
        .eq("user_id", user.id)
        .single()

      if (error) {
        return NextResponse.json({ error: "Not found" }, { status: 404 })
      }

      return NextResponse.json(data)
    }

    const { data, error } = await supabase
      .from("mock_exam_attempts")
      .select(
        "id, total_questions, difficulty, score_percentage, correct_answers, time_taken_seconds, created_at, status",
      )
      .eq("user_id", user.id)
      .eq("status", "completed")
      .order("created_at", { ascending: false })
      .limit(50)

    if (error) {
      return NextResponse.json({ error: "Failed to fetch" }, { status: 500 })
    }

    return NextResponse.json({ attempts: data })
  } catch (error) {
    console.error("[GET CRASH]", error)
    return NextResponse.json({ error: "Failed to fetch attempts" }, { status: 500 })
  }
}
