import { NextResponse } from "next/server"
import { aiChatCompletion, isAIConfigured } from "@/lib/ai/provider"
import { z } from "zod"
import { withQuota } from "@/lib/services/quota"

const generatedPlan = z.object({
  plan: z.object({
    title: z.string().trim().min(1),
    duration: z.string().min(1),
    goals: z.array(z.string()),
    tips: z.array(z.string()),
    schedule: z.array(z.object({
      day: z.string(), timeSlot: z.string(), subject: z.string(), topic: z.string().trim().min(1),
      duration: z.string().min(1), activities: z.array(z.string()),
    })).min(1).max(365),
  }),
})

async function handlePost(req: Request) {
  try {
    const { subjects, examDate, hoursPerDay, goals } = await req.json()


    if (!subjects || !examDate || !hoursPerDay) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 })
    }

    if (!(await isAIConfigured())) {
      return NextResponse.json({ error: "AI provider API key not configured" }, { status: 500 })
    }


    const response = await aiChatCompletion({
      messages: [
        {
          role: "system",
          content:
            "You are an expert study planner. Generate comprehensive study schedules in valid JSON format only. Do not include markdown code blocks or any extra text.",
        },
        {
          role: "user",
          content: `Create a comprehensive study plan with the following details:
      
    Subjects: ${subjects}
    Exam Date: ${examDate}
    Available Study Hours Per Day: ${hoursPerDay}
    Goals: ${goals || "General exam preparation"}
      
    Generate a detailed weekly study schedule that:
    1. Distributes study time effectively across all subjects
    2. Includes specific topics to cover each day
    3. Incorporates breaks and review sessions
    4. Provides actionable study activities (reading, practice problems, flashcards, etc.)
    5. Includes study tips and strategies
      
    Return ONLY a valid JSON object (no markdown, no code blocks) with this structure:
    {
      "plan": {
        "title": "string",
        "duration": "string",
        "goals": ["string"],
        "schedule": [
          {
            "day": "string",
            "timeSlot": "string",
            "subject": "string",
            "topic": "string",
            "duration": "string",
            "activities": ["string"]
          }
        ],
        "tips": ["string"]
      }
    }
      
    Make the plan realistic and achievable for a student.`,
        },
      ],
      temperature: 0.7,
      max_tokens: 4096,
    }, { task: "study_plan", agent: "sprout_ai" })

    if (!response.ok) {
      console.error("[planner] provider unavailable", response.status)
      return NextResponse.json({ error: "Study Planner is temporarily unavailable. Please retry." }, { status: 502 })
    }

    const data = await response.json()

    const text = data.choices?.[0]?.message?.content
    if (!text) {
      return NextResponse.json({ error: "No text in AI response" }, { status: 500 })
    }


    // Remove markdown code blocks if present
    let jsonText = text.trim()
    if (jsonText.startsWith("```json")) {
      jsonText = jsonText.replace(/```json\n?/g, "").replace(/```\n?/g, "")
    } else if (jsonText.startsWith("```")) {
      jsonText = jsonText.replace(/```\n?/g, "")
    }

    const result = generatedPlan.safeParse(JSON.parse(jsonText))
    if (!result.success)
      return NextResponse.json({ error: "Could not generate a complete study plan. Please retry." }, { status: 502 })
    return NextResponse.json(result.data)
  } catch {
    console.error("[planner] generation failed")
    return NextResponse.json({ error: "Could not generate a study plan. Please retry." }, { status: 500 })
  }
}

/**
 * Was public: no login and no limit, so anyone could use QuillGlow's AI budget.
 * Now requires a signed-in learner and takes one unit of plan_limits.study_plan;
 * refunded if the request is rejected or the AI call fails.
 */
export const POST = withQuota("study_plan", handlePost, { refundOnClientError: true })
