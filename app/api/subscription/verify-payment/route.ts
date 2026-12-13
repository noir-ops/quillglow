import { NextResponse } from "next/server"
import { createServerClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { getPolarCheckout, getPolarSubscription } from "@/lib/polar"
import { applyPolarSubscription, getGeniusProductIds } from "@/lib/billing/polar-sync"

const headers = { "Cache-Control": "private, no-store" }

const reply = (data: unknown, status = 200) => NextResponse.json(data, { status, headers })

export async function POST(request: Request) {
  const supabase = await createServerClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return reply({ error: "Unauthorized" }, 401)
  const body = await request.json().catch(() => null)
  const id = body?.checkoutId || body?.sessionId
  if (typeof id !== "string" || !id || id.length > 200) return reply({ error: "Checkout ID is required" }, 400)
  try {
    const admin = createAdminClient()
    const products = await getGeniusProductIds(admin)
    if (!products.length) throw new Error("Genius product allowlist is not configured")
    const checkout = await getPolarCheckout(id)
    const owner = checkout.metadata?.user_id || checkout.external_customer_id || checkout.customer_external_id || checkout.customer?.external_id
    // A legacy local checkout ID is not ownership proof: the old verifier
    // let any learner claim it. Require the provider's identity binding.
    if (owner && owner !== user.id)
      return reply({ error: "Checkout does not belong to this account" }, 403)
    if (checkout.status !== "succeeded" || !checkout.subscription_id)
      return reply({ error: "Subscription payment is not complete" }, 400)
    const sub = await getPolarSubscription(checkout.subscription_id)
    if (!sub.product_id || !products.includes(sub.product_id))
      return reply({ error: "This checkout is not a Genius subscription" }, 400)
    const subOwner = sub.metadata?.user_id || sub.customer?.external_id
    if ((!owner && !subOwner) || (subOwner && subOwner !== user.id))
      return reply({ error: "Subscription owner mismatch" }, 403)
    const result = await applyPolarSubscription(admin, { ...sub, checkout_id: id,
      metadata: { ...sub.metadata, user_id: user.id } }, { expectedUserId: user.id })
    if (!["applied", "stale"].includes(result.outcome))
      return reply({ error: "Subscription could not be activated", outcome: result.outcome }, 409)
    const [subscription, plan] = await Promise.all([
      supabase.from("subscriptions").select("*").eq("user_id", user.id).maybeSingle(),
      supabase.rpc("my_plan"),
    ])
    if (subscription.error || plan.error || !["scholar","genius"].includes(plan.data))
      throw new Error("Entitlement unavailable after checkout")
    const current = subscription.data
    const confirmed = current?.polar_subscription_id === sub.id && current.plan_type === "genius" &&
      ["active", "trialing", "canceling"].includes(current.status) &&
      Date.parse(current.current_period_end ?? "") > Date.now()
    if (!confirmed || plan.data !== "genius")
      return reply({ error: "Genius access has not been confirmed for this checkout. Please retry." }, 409)
    return reply({ success: true, subscription: [current] })
  } catch {
    console.error("[billing/verify] verification unavailable")
    return reply({ error: "Could not verify this payment. Please retry shortly." }, 503)
  }
}
