const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const path = require("node:path")
const { PGlite } = require(process.env.PGLITE_MODULE || "@electric-sql/pglite")
const { createBillingFixture } = require("./test-billing-fixture.cjs")
const root = path.resolve(__dirname, "..")
const sql = (file) => readFileSync(path.join(root, file), "utf8")
const day = 86400000

async function run() {
  const { db, user, other } = await createBillingFixture(PGlite)
  const query = async (command, args = []) => (await db.query(command, args)).rows
  const row = async (command, args = []) => (await query(command, args))[0]
  const role = async (actor, target = "authenticated") => {
    await db.exec("reset role")
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [actor ?? ""])
    await db.exec("set role " + target)
  }

  try {
    await db.exec(sql("scripts/008_create_study_plans.sql"))
    await db.exec("grant select,insert,update on public.study_plans,public.study_plan_goals to authenticated")
    await db.exec(sql("supabase/migrations/20261212151157_learner_billing_delivery_evidence.sql"))
    await db.exec(sql("supabase/migrations/20261212151200_learner_study_plan_atomic_save.sql"))
    await db.query("update subscriptions set plan_type='scholar',genius_grant_lifetime=false,genius_grant_until=null where user_id=$1", [user])
    const now = Date.now()
    const iso = (offset) => new Date(now + offset).toISOString()
    const base = { id: "sub-1", status: "active", product_id: "monthly-product",
      recurring_interval: "month", modified_at: iso(-20 * day), created_at: iso(-40 * day),
      current_period_start: iso(-20 * day), current_period_end: iso(10 * day) }
    const apply = async (snapshot, id, event = "subscription.updated") => {
      return (await row("select sync_polar_subscription($1,$2,false,$3,$4) result", [user, JSON.stringify(snapshot), id, event])).result
    }
    const effective = async () => (await row("select user_plan($1) as plan", [user])).plan

    await role(null, "service_role")
    assert.equal(await effective(), "scholar")
    assert.equal((await apply(base, "initial")).outcome, "applied")
    assert.equal(await effective(), "genius")
    const renewal = { ...base, modified_at: iso(-10 * day), current_period_start: iso(-10 * day), current_period_end: iso(20 * day) }
    await apply(renewal, "renewal")
    const renewed = await row("select current_period_end from subscriptions where user_id=$1", [user])
    assert.equal(new Date(renewed.current_period_end).toISOString(), renewal.current_period_end)
    assert.equal((await apply(base, "late-snapshot")).outcome, "stale")
    assert.equal((await apply(renewal, "renewal")).outcome, "duplicate")
    await apply({ ...renewal, status: "past_due", modified_at: iso(-4 * day) }, "failed-renewal")
    assert.equal(await effective(), "scholar", "A future billing end does not prolong recovery grace")
    await apply({ ...renewal, status: "active", modified_at: iso(-3 * day) }, "recovered")
    assert.equal(await effective(), "genius")
    await apply({ ...renewal, status: "past_due", modified_at: iso(-2 * day) }, "new-recoverable-failure")
    assert.equal(await effective(), "genius")
    await apply({ ...renewal, status: "unpaid", modified_at: iso(-day) }, "retries-exhausted", "subscription.revoked")
    assert.equal(await effective(), "scholar", "Exhausted retries revoke current provider access")

    const annual = { ...renewal, id: "sub-annual", product_id: "annual-product",
      recurring_interval: "year", created_at: iso(-day / 2), modified_at: iso(-day / 2), current_period_end: iso(364 * day) }
    await apply(annual, "annual")
    assert.equal(await effective(), "genius")
    let result = await apply({ ...annual, cancel_at_period_end: true, modified_at: iso(-5000) }, "scheduled-cancel")
    assert.equal(result.after.status, "canceling")
    assert.equal(await effective(), "genius")
    await apply({ ...annual, cancel_at_period_end: true, modified_at: iso(-4000),
      quillglow_order_evidence: { id: "order-partial", status: "partially_refunded" } }, "partial-refund", "order.refunded")
    assert.equal(await effective(), "genius")
    result = await apply({ ...annual, status: "canceled", ended_at: iso(-3000), modified_at: iso(-3000),
      quillglow_order_evidence: { id: "order-full", status: "refunded" } }, "full-refund", "order.refunded")
    assert.equal(result.after.status, "canceled")
    assert.equal(await effective(), "scholar")
    assert.deepEqual(await query("select polar_order_id,polar_order_status from polar_webhook_events where polar_order_id is not null order by polar_order_id"), [
      { polar_order_id: "order-full", polar_order_status: "refunded" },
      { polar_order_id: "order-partial", polar_order_status: "partially_refunded" },
    ])
    await role(user)
    await assert.rejects(apply(annual, "browser-sync"), /permission denied/)
    await assert.rejects(query("select polar_order_id from polar_webhook_events"), /permission denied/)
    console.log("PASS checkout, renewal, scheduled cancel, grace expiry/recovery, terminal unpaid, refund evidence, ordering and service-only access")

    const plan = { title: "Mechanics", startDate: "2026-12-12", endDate: "2026-12-20", goals: ["Understand forces"], tips: [] }
    const goal = { title: "Describe Newton's Second Law", priority: "high", estimatedHours: 2 }
    const requestId = "11111111-1111-4111-8111-111111111112"
    const save = async (goals, replay = requestId) => (await row(
      "select save_learner_study_plan($1,$2,$3) id", [JSON.stringify(plan), JSON.stringify(goals), replay],
    )).id
    await assert.rejects(save([{ ...goal, priority: "invalid" }]), /check constraint/)
    assert.equal((await query("select id from study_plans")).length, 0, "Invalid goal rolls back the plan")
    const id = await save([goal])
    assert.equal(await save([goal]), id)
    assert.equal((await query("select title from study_plan_goals where plan_id=$1", [id])).length, 1)
    await role(other)
    assert.deepEqual(await query("select id from study_plans where id=$1", [id]), [])
    assert.deepEqual(await query("select id from study_plan_goals where plan_id=$1", [id]), [])
    assert.notEqual(await save([goal]), id, "Replay ID is scoped to the signed-in learner")
    await role(null, "anon")
    await assert.rejects(save([goal]), /permission denied/)
    console.log("PASS planner saves atomically, repeats safely, and scopes plans and goals to their owner")
  } finally {
    await db.close()
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1 })
