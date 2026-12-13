import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { emptyForm } from "@/lib/applications/form"

export const dynamic = "force-dynamic"

/**
 * Start (or resume) an application for an opportunity, returning its id so
 * the form page can open it.
 *
 * Deliberately NOT the upsert in saveApplication(): that overwrites status
 * and notes on conflict, so clicking "Apply" on a scholarship you'd already
 * submitted would silently turn it back into a draft and erase the essay.
 * Here an existing application is always reused untouched; only a
 * bookmark ('saved') is promoted to 'in_progress'.
 */
export async function POST(req: Request) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const body = await req.json().catch(() => null)
  const opportunityId = body?.opportunityId
  if (typeof opportunityId !== "string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(opportunityId))
    return NextResponse.json({ error: "A valid scholarship is required" }, { status: 400 })

  const findApplication = () => supabase
    .from("opportunity_applications")
    .select("id, status")
    .eq("user_id", user.id)
    .eq("opportunity_id", opportunityId)
    .maybeSingle()
  const { data: existing, error: existingError } = await findApplication()
  if (existingError) return NextResponse.json({ error: "Applications are temporarily unavailable." }, { status: 503 })
  if (existing && existing.status !== "saved") return NextResponse.json({ applicationId: existing.id })

  const { data: opp, error: lookupError } = await supabase.from("opportunities")
    .select("id,status,review_status,opens_at,deadline,is_rolling").eq("id", opportunityId).maybeSingle()
  if (lookupError) return NextResponse.json({ error: "Scholarships are temporarily unavailable." }, { status: 503 })
  const today = new Date().toISOString().slice(0, 10)
  if (!opp || opp.status !== "active" || opp.review_status !== "approved" ||
      (opp.opens_at && opp.opens_at > today) || (!opp.is_rolling && opp.deadline && opp.deadline < today))
    return NextResponse.json({ error: "This scholarship is not accepting applications." }, { status: 409 })

  if (existing) {
    const { error } = await supabase.from("opportunity_applications").update({ status: "in_progress" })
      .eq("id", existing.id).eq("user_id", user.id).eq("status", "saved")
    if (error) return NextResponse.json({ error: "Could not reopen the application. Try again." }, { status: 503 })
    return NextResponse.json({ applicationId: existing.id })
  }

  // Pre-fill what we already know, so the learner isn't retyping it.
  const { data: profile } = await supabase.from("profiles").select("display_name").eq("id", user.id).maybeSingle()
  const form = emptyForm()
  form.personal.fullName = profile?.display_name ?? ""
  form.personal.email = user.email ?? ""

  const { data: created, error } = await supabase
    .from("opportunity_applications")
    .insert({ user_id: user.id, opportunity_id: opportunityId, status: "in_progress", form_data: form })
    .select("id")
    .single()

  if (error?.code === "23505") {
    const { data: winner } = await findApplication()
    if (winner) return NextResponse.json({ applicationId: winner.id })
  }
  if (error || !created) {
    console.error("[applications/start] unavailable:", error?.code)
    return NextResponse.json({ error: "Could not start the application. Try again." }, { status: 503 })
  }

  return NextResponse.json({ applicationId: created.id })
}
