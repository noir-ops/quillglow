import { type NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { aiChatCompletion, isAIConfigured } from "@/lib/ai/provider"
import { enforceQuota, refundQuota } from "@/lib/services/quota"
import { emitLearningEvent } from "@/lib/services/learning-graph"
import { describeCurriculumForPrompt, buildSyllabusContentFromCurriculum } from "@/lib/services/syllabus"

function truncateContent(content: string, maxChars = 8000): string {
  if (content.length <= maxChars) return content
  return content.slice(0, maxChars) + "\n\n[Content truncated for processing...]"
}

function buildSystemPrompt(mode: string, cardTypes: string[]): string {
  const modeInstructions = {
    quick: "Focus only on the most important, high-yield concepts. Prioritize definitions and key facts. Generate fewer but highly impactful cards.",
    full: "Cover as many distinct concepts as possible. Include definitions, relationships, processes, and key facts comprehensively.",
    exam: "Focus exclusively on facts most likely to appear in exams: definitions, specific numbers/dates, cause-effect relationships, and commonly tested distinctions.",
  }[mode] || "Cover key concepts thoroughly."

  const typeInstructions = cardTypes.map((t) => ({
    qa: "Q&A cards: a clear question on the front, a concise direct answer on the back.",
    definition: "Definition cards: the term on the front, full definition on the back.",
    cloze: `Cloze/fill-in-blank cards: set question to "Cloze Card", leave answer empty, and write the cloze_text using {{c1::answer}} syntax (e.g. "The {{c1::mitochondria}} is the powerhouse of the cell").`,
  })[t]).join(" ")

  return `You are an expert educational flashcard creator. ${modeInstructions} Card type instructions: ${typeInstructions} Always return valid JSON only, no markdown or code blocks.`
}

function buildUserPrompt(content: string, requestedCount: number, cardTypes: string[], subject: string, isImage: boolean): string {
  const typeList = cardTypes.join(", ")
  const imageNote = isImage ? "The content below is a base64 image. Describe the key concepts, labels, structures, and relationships visible in the image, then generate flashcards from them." : ""

  return `${imageNote}
Generate exactly ${requestedCount} high-quality flashcards from this content.
Mix these card types proportionally: ${typeList}.
Subject: ${subject || "General"}

Content:
${content}

Return ONLY a valid JSON object with this exact structure:
{
  "flashcards": [
    {
      "question": "string",
      "answer": "string",
      "cloze_text": "string or null",
      "card_type": "qa | definition | cloze",
      "difficulty": 3,
      "tags": ["tag1", "tag2"]
    }
  ]
}

Rules:
- Generate exactly ${requestedCount} cards, no more, no less.
- For cloze cards: set question to "Cloze Card", answer to "", and cloze_text to text with {{c1::blank}} syntax.
- For qa/definition cards: set cloze_text to null.
- difficulty is 1-5 (1=easiest, 5=hardest).
- tags should be 1-3 relevant topic tags.
- Questions must be clear and unambiguous.`
}

async function handlePost(req: NextRequest, onCharge: (userId: string, cards: number) => void) {
  try {
    // Authenticate BEFORE any model call. This previously happened after
    // generation, so unauthenticated requests still incurred AI cost.
    const authClient = await createClient()
    const {
      data: { user: authedUser },
    } = await authClient.auth.getUser()
    if (!authedUser) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const {
      content: rawContent,
      deckId,
      subject,
      cardCount = 10,
      mode = "full",
      cardTypes = ["qa", "definition", "cloze"],
      isImage = false,
      fromSyllabus = false,
      syllabus,
      topicFocus,
    } = await req.json()

    // Two valid sources: pasted/uploaded content, or the learner's syllabus —
    // same pattern as Practice Exams, Mock Exam, Essay and Study Agent.
    let content = rawContent
    if (fromSyllabus && (!content || !content.trim()) && subject) {
      content = await buildSyllabusContentFromCurriculum(syllabus, subject, topicFocus).catch(() => null)
      if (!content) {
        return NextResponse.json({ error: "Could not find curriculum for that subject" }, { status: 400 })
      }
    }

    if (typeof content !== "string" || !content.trim() || typeof deckId !== "string" || !deckId) {
      return NextResponse.json({ error: "Content and deck ID are required" }, { status: 400 })
    }

    const { data: deck, error: deckError } = await authClient.from("flashcard_decks")
      .select("id").eq("id", deckId).eq("user_id", authedUser.id).maybeSingle()
    if (deckError) return NextResponse.json({ error: "Could not load the flashcard deck. Please retry." }, { status: 503 })
    if (!deck) return NextResponse.json({ error: "Flashcard deck not found" }, { status: 404 })

    const requestedCount = Math.max(1, Math.min(50, Number.parseInt(cardCount) || 10))

    // plan_limits.flashcards counts CARDS (Scholar 100 a month). Charged for
    // the cards requested, only once the request is valid; the wrapper below
    // refunds any the AI didn't produce, or all of them on failure. It used
    // to charge 1 per request, so 100 requests of 50 cards = 5,000 cards.
    const quotaDenied = await enforceQuota(authedUser.id, "flashcards", requestedCount)
    if (quotaDenied) return quotaDenied
    onCharge(authedUser.id, requestedCount)

    if (!(await isAIConfigured())) {
      return NextResponse.json({ error: "AI provider API key not configured" }, { status: 500 })
    }

    // Scope cards to the learner's syllabus and subjects — same prompt for
    // both the vision and text paths below.
    const curriculum = await describeCurriculumForPrompt(authedUser.id).catch(() => null)
    const scopedSystemPrompt = `${curriculum ? curriculum + "\n\n" : ""}${buildSystemPrompt(mode, cardTypes)}`

    let messages: any[]

    if (isImage && content.startsWith("data:image")) {
      // Vision: send image as multimodal message
      messages = [
        {
          role: "system",
          content: scopedSystemPrompt,
        },
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: content },
            },
            {
              type: "text",
              text: buildUserPrompt(
                "Analyze this image carefully — identify all labels, structures, diagrams, charts, equations, and key information visible.",
                requestedCount,
                cardTypes,
                subject,
                false,
              ),
            },
          ],
        },
      ]
    } else {
      const truncated = truncateContent(content, 8000)
      messages = [
        { role: "system", content: scopedSystemPrompt },
        { role: "user", content: buildUserPrompt(truncated, requestedCount, cardTypes, subject, false) },
      ]
    }

    const response = await aiChatCompletion(
      {
        messages,
        temperature: 0.6,
        max_tokens: 6000,
      },
      {
        needsVision: isImage,
        task: "flashcards",
        agent: "study_ai",
        // "flashcards" is in CACHEABLE_TASKS with a 7-DAY TTL. The semantic
        // cache only embeds the first ~2000 characters of the prompt, and
        // with this prompt that window is dominated by shared boilerplate
        // ("Generate exactly N flashcards... Mix these card types...") —
        // the actual subject-specific content sits further down. Two
        // requests for genuinely different subjects were landing close
        // enough in that embedding to collide, so every syllabus-based
        // generation kept returning whichever subject's deck got cached
        // first (Agricultural Science, in this case) regardless of what was
        // actually selected. Same bug already found and fixed in
        // app/api/audio-overview/route.ts.
        cacheable: false,
      },
    )

    if (!response.ok) {
      const errorText = await response.text()
      console.error("AI provider error:", errorText)
      return NextResponse.json({ error: "AI provider error", details: errorText }, { status: response.status })
    }

    const data = await response.json()
    const text = data.choices?.[0]?.message?.content

    if (!text) {
      return NextResponse.json({ error: "No response from AI" }, { status: 500 })
    }

    // Strip any accidental markdown code fences
    let jsonText = text.trim()
    jsonText = jsonText.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "")

    let result: { flashcards: any[] }
    try {
      result = JSON.parse(jsonText)
    } catch {
      // Attempt to extract JSON object from response
      const match = jsonText.match(/\{[\s\S]*\}/)
      if (!match) return NextResponse.json({ error: "Invalid AI response format" }, { status: 500 })
      result = JSON.parse(match[0])
    }

    if (!result.flashcards || !Array.isArray(result.flashcards)) {
      return NextResponse.json({ error: "AI returned unexpected structure" }, { status: 500 })
    }

    const cards = result.flashcards.filter((card: any) =>
      typeof card?.question === "string" && card.question.trim() &&
      typeof card.answer === "string" && card.answer.trim(),
    ).slice(0, requestedCount)
    if (!cards.length) return NextResponse.json({ error: "No flashcards were generated. Please retry." }, { status: 502 })

    const flashcardsToInsert = cards.map((card: any) => ({
      deck_id: deckId,
      question: card.question,
      answer: card.answer,
      cloze_text: card.cloze_text || null,
      difficulty: typeof card.difficulty === "number" ? card.difficulty : 3,
      tags: Array.isArray(card.tags) ? card.tags : [],
      priority: "medium",
    }))

    const { data: savedCards, error } = await authClient.from("flashcards").insert(flashcardsToInsert).select()

    if (error || !savedCards?.length) {
      console.error("[flashcards] save unavailable", error?.code)
      return NextResponse.json({ error: "Failed to save flashcards. Please retry." }, { status: 503 })
    }

    // Record progress after saving the generated cards.
    emitLearningEvent({
      userId: authedUser.id,
      eventType: "flashcard_review",
      source: "generate-flashcards",
      rawTopic: subject || null,
      subject: subject || null,
      outcome: "completed",
      payload: { deckId, cardCount: savedCards.length, mode },
    })

    return NextResponse.json({ flashcards: savedCards, count: savedCards.length })
  } catch (error) {
    console.error("Error generating flashcards:", error)
    return NextResponse.json(
      { error: "Failed to generate flashcards", details: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  let charged: { userId: string; cards: number } | null = null
  const res = await handlePost(req, (userId, cards) => {
    charged = { userId, cards }
  })
  if (!charged) return res
  const { userId, cards } = charged as { userId: string; cards: number }
  if (res.status >= 400) {
    await refundQuota(userId, "flashcards", cards)
  } else if (res.ok) {
    // Charge only for cards actually saved.
    const saved = Number((await res.clone().json().catch(() => ({})))?.count ?? cards)
    if (saved < cards) await refundQuota(userId, "flashcards", cards - saved)
  }
  return res
}
