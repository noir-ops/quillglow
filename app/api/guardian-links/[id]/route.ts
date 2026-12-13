import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"

export const dynamic = "force-dynamic"

/**
 * A student can revoke a link the same way an adult can — enforced by the
 * same RLS policy on guardian_links (044): either party to a relationship
 * can end it. No family or mentor relationship should be able to trap the
 * other side into association neither wants.
 */
export async function PATCH(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const { data, error } = await supabase
    .from("guardian_links")
    .update({ status: "revoked", revoked_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "active")
    .select("id")
    .maybeSingle()

  if (error) return NextResponse.json({ error: "Could not revoke the Guide link. Try again." }, { status: 503 })
  if (!data) return NextResponse.json({ error: "Active Guide link not found." }, { status: 404 })
  return NextResponse.json({ success: true })
}
