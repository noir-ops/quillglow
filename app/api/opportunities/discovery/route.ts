import { z } from "zod"
import { createClient } from "@/lib/supabase/server"

export const dynamic = "force-dynamic"
const headers = { "Cache-Control": "private, no-store" }
const uuid = z.string().uuid()
const change = z.discriminatedUnion("action", [
  z.object({ action: z.literal("share"), program: uuid, subjects: z.array(z.string().min(1).max(120)).max(12) }).strict(),
  z.object({ action: z.literal("withdraw"), program: uuid }).strict(),
  z.object({ action: z.literal("accept"), program: uuid, invite: uuid }).strict(),
  z.object({ action: z.literal("decline"), program: uuid, invite: uuid }).strict(),
])

type Selection = { program: string; action: string; subjects?: string[]; invite?: string }

async function handle(selection: Selection) {
  const client = await createClient()
  const { data: { user } } = await client.auth.getUser()
  if (!user) return Response.json({ error: "Sign in to manage your discovery preferences." }, { status: 401, headers })
  const { data, error } = await client.rpc("learner_discovery", {
    p_program: selection.program, p_action: selection.action,
    p_subjects: selection.subjects ?? [], p_invite: selection.invite ?? null,
  })
  if (error) {
    const status = error.code === "42501" ? 403 : error.code === "22023" ? 400 : error.code === "PT409" ? 409 : 503
    return Response.json({ error: status === 503 ? "Discovery is temporarily unavailable. Please retry." : error.message }, { status, headers })
  }
  return Response.json(data, { headers })
}

export async function GET(request: Request) {
  const program = uuid.safeParse(new URL(request.url).searchParams.get("program"))
  if (!program.success) return Response.json({ error: "Choose a scholarship." }, { status: 400, headers })
  return handle({ program: program.data, action: "read" })
}

export async function POST(request: Request) {
  const parsed = change.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return Response.json({ error: "Review the discovery choice and try again." }, { status: 400, headers })
  return handle(parsed.data)
}
