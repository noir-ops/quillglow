import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"

const headers = { "Cache-Control": "private, no-store" }

async function updates(markRead?: number) {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc(
    "learner_scholarship_updates",
    markRead === undefined ? {} : { p_mark_read: markRead },
  )
  if (error?.code === "42501") return NextResponse.json({ error: "Sign in to view application updates." }, { headers, status: 401 })
  if (error) {
    console.error("[scholarship-updates]", error.code)
    return NextResponse.json({ error: "Application updates are temporarily unavailable." }, { headers, status: 503 })
  }
  return NextResponse.json({ updates: data }, { headers })
}

export async function GET() {
  return updates()
}

export async function PATCH(request: Request) {
  const body = await request.json().catch(() => null)
  if (!Number.isSafeInteger(body?.id) || body.id < 1) {
    return NextResponse.json({ error: "Invalid application update." }, { headers, status: 400 })
  }
  return updates(body.id)
}
