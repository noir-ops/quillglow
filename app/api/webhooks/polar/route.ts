import { NextResponse } from "next/server"
import { z } from "zod"
import { createAdminClient } from "@/lib/supabase/admin"
import { verifyPolarWebhook } from "@/lib/billing/polar-webhook"
import { applyPolarSubscription } from "@/lib/billing/polar-sync"
import { getPolarOrder, getPolarSubscription } from "@/lib/polar"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const maxBodyBytes = 256 * 1024
const headers = { "Cache-Control": "private, no-store" }
const ref = z.string().min(1).max(200).regex(/^[\w-]+$/)
const envelope = z.object({
  type: z.string().min(1).max(80).regex(/^[a-z_]+\.[a-z_]+$/),
  data: z.object({ id: ref, subscription_id: ref.nullable().optional() }).passthrough(),
})
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers })

async function readBody(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let size = 0
  let raw = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return raw + decoder.decode()
      size += value.byteLength
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => {})
        return null
      }
      raw += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export async function POST(request: Request) {
  const secret = process.env.POLAR_WEBHOOK_SECRET
  if (!secret) return reply({ error: "Webhook configuration unavailable" }, 503)
  if (Number(request.headers.get("content-length") ?? 0) > maxBodyBytes)
    return reply({ error: "Webhook body is too large" }, 413)
  let raw
  try {
    raw = await readBody(request)
  } catch {
    return reply({ error: "Invalid webhook body" }, 400)
  }
  if (raw === null) return reply({ error: "Webhook body is too large" }, 413)
  const id = ref.safeParse(request.headers.get("webhook-id"))
  try {
    if (!id.success) return reply({ error: "Invalid webhook signature" }, 401)
    verifyPolarWebhook(raw, request.headers, secret)
  } catch {
    return reply({ error: "Invalid webhook signature" }, 401)
  }

  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return reply({ error: "Invalid JSON" }, 400)
  }
  const parsed = envelope.safeParse(body)
  if (!parsed.success) return reply({ error: "Invalid webhook event" }, 400)
  const event = parsed.data
  const webhookId = id.data

  try {
    const admin = createAdminClient()
    const { data: seen, error: readError } = await admin.from("polar_webhook_events")
      .select("webhook_id").eq("webhook_id", webhookId).maybeSingle()
    if (readError) throw new Error("Event log unavailable")
    if (seen) return reply({ ok: true, duplicate: true })

    async function record(outcome: "ignored" | "other_product") {
      const { error } = await admin.from("polar_webhook_events").upsert({
        webhook_id: webhookId, event_type: event.type, outcome,
      }, { onConflict: "webhook_id", ignoreDuplicates: true })
      if (error) throw new Error("Event log unavailable")
      return reply({ ok: true, outcome })
    }

    let subscriptionId: string
    let orderEvidence: { id: string; status: "refunded" | "partially_refunded" } | undefined
    if (event.type.startsWith("subscription.")) {
      subscriptionId = event.data.id
    } else if (event.type === "order.refunded") {
      if (event.data.subscription_id === null) return await record("ignored")
      const order = await getPolarOrder(event.data.id)
      if (order.id !== event.data.id || order.subscription_id === undefined)
        throw new Error("Provider order identity unavailable")
      if (order.subscription_id === null) return await record("ignored")
      if (!ref.safeParse(order.subscription_id).success ||
          (order.status !== "refunded" && order.status !== "partially_refunded"))
        throw new Error("Refund evidence is unavailable")
      subscriptionId = order.subscription_id
      orderEvidence = { id: order.id, status: order.status }
    } else {
      return await record("ignored")
    }

    const snapshot = await getPolarSubscription(subscriptionId)
    if (snapshot.id !== subscriptionId) throw new Error("Provider subscription identity unavailable")
    const result = await applyPolarSubscription(admin, snapshot, {
      webhookId, eventType: event.type, orderEvidence,
    })
    if (result.outcome === "unmatched") {
      console.warn("[billing-webhook] subscription owner unmatched", { webhookId, type: event.type })
      return reply({ error: "Subscription owner not yet matched" }, 503)
    }
    if (result.outcome === "other_product") return await record("other_product")
    console.info("[billing-webhook] observed", { webhookId, type: event.type, outcome: result.outcome })
    return reply({ ok: true, outcome: result.outcome })
  } catch {
    console.error("[billing-webhook] retry required", { webhookId, type: event.type })
    return reply({ error: "Billing sync temporarily unavailable" }, 503)
  }
}
