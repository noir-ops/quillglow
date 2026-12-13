import { NextResponse } from "next/server"
import { z } from "zod"
import { createClient } from "@/lib/supabase/server"

const plan = z.object({
  title: z.string().trim().min(1),
  subject: z.string().nullish(),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  duration: z.string().nullish(),
  goals: z.array(z.string()).optional(),
  tips: z.array(z.string()).optional(),
}).refine((value) => value.startDate <= value.endDate)
const goal = z.object({
  title: z.string().trim().min(1),
  description: z.string().nullish(),
  priority: z.enum(["low", "medium", "high"]).optional(),
  dueDate: z.iso.date().nullish(),
  estimatedHours: z.number().int().nonnegative().nullish(),
})
const body = z.object({
  plan,
  goals: z.array(goal).max(365).default([]),
  requestId: z.uuid().optional(),
})

export async function POST(request: Request) {
  const client = await createClient()
  const { data: { user } } = await client.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const input = body.safeParse(await request.json().catch(() => null))
  if (!input.success) return NextResponse.json({ error: "Check the plan dates and goal details before saving." }, { status: 400 })

  const { data, error } = await client.rpc("save_learner_study_plan", {
    p_plan: input.data.plan, p_goals: input.data.goals, p_request_id: input.data.requestId ?? null,
  })
  if (error || typeof data !== "string") {
    console.error("[planner] save unavailable", error?.code)
    return NextResponse.json({ error: "The study plan could not be saved. Please retry." }, { status: 503 })
  }
  return NextResponse.json({ success: true, planId: data })
}
