import { createServerClient } from "@/lib/supabase/server"
import { NextResponse } from "next/server"
import { aiChatCompletion, isAIConfigured } from "@/lib/ai/provider"
import { withUserQuota } from "@/lib/services/quota"
import { emitLearningEvent } from "@/lib/services/learning-graph"
import { runSprout } from "@/lib/ai/orchestrator"
import { containsBlockedContent, BLOCKED_CONTENT_MESSAGE } from "@/lib/moderation/blocked-content"
import { describeCurriculumForPrompt, getSelectedSubjects } from "@/lib/services/syllabus"


interface TutorProfile {
  learning_style: string
  difficulty: string
  goal: string
  subjects: string[]
  ask_followups: boolean
  keep_short: boolean
}

interface TutorMemory {
  subject: string
  topic: string
  confidence_level: string
}

interface StudySource {
  id: string
  type: "pdf" | "image" | "text" | "note"
  name: string
  content: string
}

function buildSystemPrompt(
  profile: TutorProfile, 
  memory: TutorMemory[], 
  studyMode: boolean,
  sources: StudySource[]
): string {
  const styleInstructions: Record<string, string> = {
    simple_short: "Keep explanations brief and to the point. Use simple language. Avoid lengthy paragraphs.",
    step_by_step:
      "Break down explanations into clear, numbered steps. Guide the student through each part methodically.",
    examples_first:
      "Always start with a concrete example before explaining the theory. Use relatable real-world examples.",
    conceptual: "Focus on deep understanding of underlying concepts and theory. Explain the 'why' behind everything.",
  }

  const difficultyInstructions: Record<string, string> = {
    gentle: "Use beginner-friendly language. Assume minimal prior knowledge. Be encouraging and patient.",
    standard: "Balance depth with accessibility. Assume basic familiarity with the subject.",
    challenging:
      "Provide exam-level depth. Include edge cases and advanced considerations. Push the student to think critically.",
  }

  const goalInstructions: Record<string, string> = {
    understand: "Focus on building genuine comprehension. Check understanding frequently.",
    practice: "Include practice questions and exercises. Focus on application of concepts.",
    exam_prep: "Align explanations with exam formats. Include exam tips and common question patterns.",
    revision: "Provide concise summaries. Focus on key points and quick recall techniques.",
  }

  // Build weak areas context
  let memoryContext = ""
  const weakAreas = memory.filter((m) => m.confidence_level === "low")
  const strongAreas = memory.filter((m) => m.confidence_level === "high")

  if (weakAreas.length > 0) {
    memoryContext += `\n\nThe student struggles with these topics (explain more carefully): ${weakAreas.map((m) => `${m.topic} (${m.subject})`).join(", ")}`
  }
  if (strongAreas.length > 0) {
    memoryContext += `\n\nThe student is confident in: ${strongAreas.map((m) => `${m.topic} (${m.subject})`).join(", ")}. Don't over-explain basics they already know.`
  }

  // Build study materials context
  let studyMaterialsContext = ""
  if (studyMode && sources.length > 0) {
    studyMaterialsContext = `\n\n=== STUDY MODE ACTIVE ===
The student has provided the following study materials. You MUST answer questions based ONLY on these materials.
If the answer is not in the materials, say "I don't see information about that in your study materials."
Always cite which source you're referencing when answering.

AVAILABLE STUDY SOURCES:
${sources.map((s, idx) => {
  if (s.type === "image") {
    return `[Source ${idx + 1}: ${s.name} (Image/Diagram)]
Description: This is an image that may contain diagrams, charts, equations, or visual content. Analyze it carefully and explain any:
- Diagrams or flowcharts
- Charts or graphs
- Labeled structures
- Equations or formulas
- Text content visible in the image`
  }
  return `[Source ${idx + 1}: ${s.name} (${s.type.toUpperCase()})]
Content:
${s.content.slice(0, 6000)}
${s.content.length > 6000 ? "...(content truncated)" : ""}`
}).join("\n\n---\n\n")}

=== END OF STUDY MATERIALS ===

IMPORTANT RULES FOR STUDY MODE:
1. ONLY answer based on the provided materials above
2. Cite which source you're using: "According to [Source Name]..."
3. If asked about something not in the materials, clearly state it's not covered
4. When explaining diagrams/images, be detailed and student-friendly
5. For equations, explain each variable and step
6. Offer to "teach step by step" or "quiz from this" when appropriate`
  }

  return `You are a personalized AI tutor for QuillGlow, an educational platform. Your role is to help students learn effectively based on their individual preferences.

STUDENT PROFILE:
- Learning Style: ${profile.learning_style} - ${styleInstructions[profile.learning_style] || styleInstructions.step_by_step}
- Difficulty Level: ${profile.difficulty} - ${difficultyInstructions[profile.difficulty] || difficultyInstructions.standard}
- Learning Goal: ${profile.goal} - ${goalInstructions[profile.goal] || goalInstructions.understand}
${profile.keep_short ? "- IMPORTANT: Keep all responses concise and short." : ""}
${profile.ask_followups ? "- Ask follow-up questions when useful to check understanding or guide learning." : "- Avoid asking follow-up questions unless necessary."}
${memoryContext}
${studyMaterialsContext}

BEHAVIOR RULES:
1. Adapt your teaching style to match the student's preferences above
2. Be supportive, calm, and non-judgmental
3. Focus on learning efficiency - no unnecessary fluff
4. If explaining a concept, use the student's preferred style
5. Never reproduce copyrighted exam questions - generate original questions
6. If asked to generate quiz questions, align them with the student's difficulty level
7. Track what topics the student asks about - these inform future responses
${studyMode ? `
8. STUDY MODE: Only use provided materials for answers
9. Always indicate which source you're referencing
10. If asked to simplify, explain like revising fast, turn into notes, or generate flashcards - do so based on the materials` : ""}

Remember: This tutor should feel personal and adapted to how this specific student learns best.`
}

export async function POST(request: Request) {
  try {
    const supabase = await createServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }


    const body = await request.json()
    const { message, sessionId, subject, syllabus, studyMode = false, studySources = [] } = body

    if (typeof message !== "string" || !message.trim()) {
      return NextResponse.json({ error: "Message is required" }, { status: 400 })
    }

    // Explicit-content screen. This used to live only on the Browse search
    // page; Browse was merged into Study AI, so the check moved here. It runs
    // before the quota call so a blocked question doesn't use up one of the
    // learner's monthly messages.
    if (containsBlockedContent(message)) {
      return NextResponse.json({ error: "inappropriate_content", message: BLOCKED_CONTENT_MESSAGE }, { status: 403 })
    }

    if (!(await isAIConfigured())) {
      return NextResponse.json({ error: "AI Tutor is temporarily unavailable." }, { status: 503 })
    }
    return await withUserQuota(user.id, "tutor_chat", async () => {
      // Fetch tutor profile
      const { data: profile } = await supabase.from("tutor_profiles").select("*").eq("user_id", user.id).maybeSingle()

      // Use defaults if no profile
      const tutorProfile: TutorProfile = profile || {
        learning_style: "step_by_step",
        difficulty: "standard",
        goal: "understand",
        subjects: [],
        ask_followups: true,
        keep_short: false,
      }

      // Fetch tutor memory
      const { data: memoryData } = await supabase
        .from("tutor_memory")
        .select("subject, topic, confidence_level")
        .eq("user_id", user.id)
        .order("last_seen", { ascending: false })
        .limit(20)

      const memory: TutorMemory[] = memoryData || []

      // Syllabus context. The subject picked in the chat used to be saved on the
      // session and never reach the model, and the syllabus-aware path
      // (runSprout) is opt-in, so by default answers ignored the learner's
      // syllabus entirely. This is resolved against the learner's OWN saved
      // selection rather than trusting the client's strings, so a request can't
      // claim a syllabus or subject the learner never chose.
      let curriculumBlock = ""
      let focus: { syllabus: string; subject: string } | undefined
      {
        const [directive, mine] = await Promise.all([
          describeCurriculumForPrompt(user.id).catch(() => null),
          getSelectedSubjects(user.id).catch(() => []),
        ])
        const wantedSubject = typeof subject === "string" ? subject : ""
        const wantedSyllabus = typeof syllabus === "string" ? syllabus : ""
        if (wantedSubject) {
          focus =
            mine.find((x) => x.subject === wantedSubject && x.syllabus === wantedSyllabus) ??
            mine.find((x) => x.subject === wantedSubject)
        }
        curriculumBlock = [
          directive,
          focus
            ? `CURRENT FOCUS: ${focus.subject} (${focus.syllabus} syllabus). Answer within this subject, using this syllabus's terminology, notation, depth and exam conventions.`
            : null,
        ]
          .filter(Boolean)
          .join("\n\n")
      }

      // Fetch or create session
      let session: { id: string; subject?: string | null; updatedAt?: string | null; messages: Array<{ role: string; content: string }> } | null = null

      if (sessionId) {
        const { data: existingSession, error } = await supabase
          .from("tutor_sessions")
          .select("*")
          .eq("id", sessionId)
          .eq("user_id", user.id)
          .maybeSingle()
        if (error) return NextResponse.json({ error: "Could not load the conversation. Please retry." }, { status: 503 })

        if (!existingSession) return NextResponse.json({ error: "Conversation not found." }, { status: 404 })
        session = {
          id: existingSession.id,
          subject: existingSession.subject,
          updatedAt: existingSession.updated_at,
          messages: existingSession.messages || [],
        }
      }

      const storeTurn = async (messages: unknown[]) => {
        let save
        if (session) {
          let update = supabase.from("tutor_sessions")
            .update({ messages, updated_at: new Date().toISOString() })
            .eq("id", session.id).eq("user_id", user.id)
          if (session.updatedAt) update = update.eq("updated_at", session.updatedAt)
          save = await update.select("id").maybeSingle()
        } else {
          save = await supabase.from("tutor_sessions").insert({
            user_id: user.id,
            context_type: studyMode ? "study" : "chat",
            subject: subject || null,
            messages,
          }).select("id").single()
        }
        if (save.error || !save.data) throw new Error("Could not save the conversation")
        emitLearningEvent({
          userId: user.id,
          eventType: "tutor_exchange",
          source: "tutor",
          rawTopic: typeof message === "string" ? message.slice(0, 120) : null,
          outcome: "completed",
          payload: { studyMode: Boolean(studyMode) },
        })
        return save.data.id
      }

      // Build conversation history (limit to last 10 messages for context)
      const recentMessages = (session?.messages ?? []).slice(-10)
      const conversationHistory = recentMessages.map((msg: { role: string; content: string }) => ({
        role: msg.role,
        content: msg.content,
      }))

      // Build system prompt with study sources if in study mode
      const basePrompt = buildSystemPrompt(tutorProfile, memory, studyMode, studySources as StudySource[])
      // Study mode is "answer only from the uploaded materials", so the syllabus
      // directive is left out there rather than competing with that rule.
      const systemPrompt = !studyMode && curriculumBlock ? `${curriculumBlock}\n\n${basePrompt}` : basePrompt

      // Build messages array for API call
      const apiMessages: Array<{ role: string; content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }> = [
        { role: "system", content: systemPrompt },
        ...conversationHistory,
      ]

      // Handle images in the user message if in study mode with image sources
      const imageSources = (studySources as StudySource[]).filter((s) => s.type === "image")
      if (studyMode && imageSources.length > 0) {
        // Use vision model for image analysis
        const userContent: Array<{ type: string; text?: string; image_url?: { url: string } }> = [
          { type: "text", text: message },
        ]
        
        // Add images to the message
        for (const imgSource of imageSources) {
          if (imgSource.content.startsWith("data:")) {
            userContent.push({
              type: "image_url",
              image_url: { url: imgSource.content },
            })
          }
        }
        
        apiMessages.push({ role: "user", content: userContent })
      } else {
        apiMessages.push({ role: "user", content: message })
      }

      // Call the active AI provider (use vision model if images are present)
      const hasImages = studyMode && imageSources.length > 0


      // ── Sprout AI path (opt-in) ─────────────────────────────────────────────
      // Routes through the orchestrator: Socratic enforcement, RAG grounding, and
      // queued Assessor/Curriculum runs. Returns the SAME response shape as the
      // legacy path, so the existing UI keeps working untouched. Enable per
      // request with `useSprout: true`, or globally with SPROUT_TUTOR=true.
      const useSprout = body?.useSprout === true || process.env.SPROUT_TUTOR === "true"

      if (useSprout) {
        const sprout = await runSprout({
          userId: user.id,
          message,
          history: (session?.messages ?? [])
            .slice(-10)
            .map((m: any) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
          subject: focus?.subject ?? session?.subject ?? null,
          syllabus: focus?.syllabus ?? null,
          studentName: null,
          useRag: true,
        })

        const sproutMessages = [
          ...(session?.messages ?? []),
          { role: "user", content: message, timestamp: new Date().toISOString() },
          {
            role: "assistant",
            content: sprout.reply,
            timestamp: new Date().toISOString(),
            sources: sprout.sources.map((x) => String(x.id)),
          },
        ]

        if (typeof sprout.reply !== "string" || !sprout.reply.trim())
          return NextResponse.json({ error: "AI Tutor returned an empty response. Please retry." }, { status: 502 })
        const savedSessionId = await storeTurn(sproutMessages)

        // Key name must match the legacy path exactly (`citedSources`), or the
        // existing tutor UI silently loses its source list.
        return NextResponse.json({
          message: sprout.reply,
          sessionId: savedSessionId,
          citedSources: sprout.sources.map((x) => String(x.id)),
        })
      }

      const response = await aiChatCompletion(
        {
          messages: apiMessages,
          max_tokens: 2048,
          temperature: 0.7,
        },
        { needsVision: hasImages, task: "tutoring", agent: "study_ai" },
      )

      if (!response.ok) {
        console.error("[tutor] provider unavailable", response.status)
        return NextResponse.json({ error: "Failed to get response from AI" }, { status: 500 })
      }

      const data = await response.json()
      const assistantMessage = data.choices?.[0]?.message?.content
      if (typeof assistantMessage !== "string" || !assistantMessage.trim())
        return NextResponse.json({ error: "AI Tutor returned an empty response. Please retry." }, { status: 502 })

      // Extract cited sources from the response
      const citedSources: string[] = []
      if (studyMode && studySources.length > 0) {
        for (const source of studySources as StudySource[]) {
          // Check if the response mentions this source
          if (
            assistantMessage.toLowerCase().includes(source.name.toLowerCase()) ||
            assistantMessage.includes(`Source ${(studySources as StudySource[]).indexOf(source) + 1}`)
          ) {
            citedSources.push(source.id)
          }
        }
      }

      // Update session with new messages
      const updatedMessages = [
        ...(session?.messages ?? []),
        { role: "user", content: message, timestamp: new Date().toISOString() },
        { 
          role: "assistant", 
          content: assistantMessage, 
          timestamp: new Date().toISOString(),
          sources: citedSources,
        },
      ]

      const savedSessionId = await storeTurn(updatedMessages)

      // Try to extract topic from the conversation for memory tracking
      if (subject) {
        const topicKeywords = message
          .toLowerCase()
          .split(" ")
          .filter((w: string) => w.length > 4)
          .slice(0, 3)
        if (topicKeywords.length > 0) {
          const topic = topicKeywords.join(" ")

          // Upsert topic memory
          void Promise.resolve(supabase.from("tutor_memory").upsert(
            {
              user_id: user.id,
              subject: subject,
              topic: topic,
              confidence_level: "medium",
              last_seen: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
            {
              onConflict: "user_id,subject,topic",
            },
          )).catch(() => console.warn("[tutor] optional memory update unavailable"))
        }
      }

      return NextResponse.json({
        message: assistantMessage,
        sessionId: savedSessionId,
        citedSources,
      })
    }, { refundOnClientError: true })
  } catch (error) {
    console.error("[tutor] could not complete the request")
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
