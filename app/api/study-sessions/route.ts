import { createClient } from "@/lib/supabase/server"
import { NextResponse } from "next/server"
import { z } from "zod"

const completedSession = z.object({
  session_name: z.string().nullish(),
  task_reference: z.string().nullish(),
  start_time: z.iso.datetime({ offset: true }),
  end_time: z.iso.datetime({ offset: true }).nullish(),
  duration_seconds: z.number().int().positive().max(86400),
}).refine((entry) => !entry.end_time || Date.parse(entry.end_time) >= Date.parse(entry.start_time))

// GET: Fetch today's study sessions for the user
export async function GET(request: Request) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  // "Today" is the LEARNER's day: the page sends its own local midnight
  // (?since=…). The server's midnight is UTC, which reset a Colombo
  // learner's daily total at 5:30am and counted early study as yesterday.
  let today = new Date()
  today.setHours(0, 0, 0, 0)
  const since = new URL(request.url).searchParams.get("since")
  const sinceDate = since ? new Date(since) : null
  if (sinceDate && !Number.isNaN(sinceDate.getTime()) && Math.abs(Date.now() - sinceDate.getTime()) <= 36 * 3600 * 1000) {
    today = sinceDate
  }

  const { data, error } = await supabase
    .from("study_sessions")
    .select("*")
    .eq("user_id", user.id)
    .gte("start_time", today.toISOString())
    .order("start_time", { ascending: false })

  if (error) {
    return NextResponse.json({ error: "Study progress unavailable. Please retry." }, { status: 503 })
  }

  // Calculate daily total
  const totalSeconds = (data || []).reduce((sum, s) => sum + (s.duration_seconds || 0), 0)

  return NextResponse.json({
    sessions: data || [],
    todayTotal: totalSeconds,
    sessionCount: data?.length || 0,
  })
}

// POST: Save a completed study session
export async function POST(request: Request) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const input = completedSession.safeParse(await request.json().catch(() => null))
  if (!input.success) return NextResponse.json({ error: "Check the study session dates and duration." }, { status: 400 })
  const { session_name, task_reference, start_time, end_time, duration_seconds } = input.data

  const { data, error } = await supabase
    .from("study_sessions")
    .insert({
      user_id: user.id,
      session_name: session_name?.trim() || null,
      task_reference: task_reference || null,
      start_time,
      end_time: end_time || new Date().toISOString(),
      duration_seconds,
    })
    .select()
    .single()

  if (error) {
    return NextResponse.json({ error: "Could not save the study session. Please retry." }, { status: 503 })
  }

  return NextResponse.json({ session: data })
}
