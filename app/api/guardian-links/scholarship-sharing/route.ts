import { createClient } from "@/lib/supabase/server"
import { z } from "zod"

const headers = { "Cache-Control": "private, no-store" }
const change = z.object({ linkId: z.uuid(), share: z.boolean() }).strict()
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers })

export async function GET() {
  const client = await createClient()
  const { data: { user } } = await client.auth.getUser()
  if (!user) return reply({ error: "Sign in to see scholarship sharing." }, 401)
  const [sharing, shared] = await Promise.all([
    client.rpc("learner_scholarship_sharing"),
    client.rpc("guide_shared_scholarship_status"),
  ])
  if (sharing.error || shared.error) return reply({ error: "Scholarship sharing is temporarily unavailable." }, 503)
  return reply({ sharing: sharing.data, shared: shared.data })
}

export async function PATCH(request: Request) {
  const client = await createClient()
  const { data: { user } } = await client.auth.getUser()
  if (!user) return reply({ error: "Sign in to manage scholarship sharing." }, 401)
  const input = change.safeParse(await request.json().catch(() => null))
  if (!input.success) return reply({ error: "Choose an active Guide link." }, 400)
  const { data, error } = await client.rpc("learner_scholarship_sharing", {
    p_link: input.data.linkId, p_share: input.data.share,
  })
  if (error?.code === "PT404") return reply({ error: "Active Guide link not found." }, 404)
  if (error) return reply({ error: "Could not update scholarship sharing. Try again." }, 503)
  return reply({ sharing: data })
}
