# Phase 1 Part 2B — Learner billing and Learning MVP

Scope includes M1-06 Polar hosted verification, M3-06 Scholar/Genius subscriptions, and M3-07 Learning MVP acceptance. The learner application calls the roadmap’s StudyFlow core **StudyPilot**. Admin and Impact Partner use their Part 2A packages for this pass. Use a separately identified learner deployment, its Supabase project, synthetic learner accounts, and Polar sandbox. Record the deployed commit or build ID before collecting evidence.

## Setup and verification

1. Confirm the learner project has the existing billing and Study Planner schema. Apply `20261212151157_learner_billing_delivery_evidence.sql` and `20261212151200_learner_study_plan_atomic_save.sql` in that order. Keep the project’s normal backup and migration process. Verify the new event columns and Planner RPC before deploying. Confirm Planner RLS and that signed-in learners can save and reload their own plans.
2. Set up a Scholar learner, a Genius learner, and separate checkout fixtures for monthly, annual, recovery and refunds. Record the seed allowances and quotas for each account. Exercise the approved pricing configuration per `PHASES_2_3_DEPLOYMENT.md`, including the $4.99 legacy rate and the $5.99 monthly/$59.99 annual launch rules. Keep existing subscriptions on their contracted rates.
3. Keep the learner endpoint at the canonical learner URL’s `/api/webhooks/polar`. Add `order.refunded` alongside the existing subscription lifecycle events. Allow the learner Polar service token to read orders and subscriptions. Use the sandbox endpoint and its own signing secret in the acceptance environment. The separate Impact Partner fund-deposit webhook follows its own finance procedures.
4. Check independent, authenticated scheduler execution of `/api/cron/polar-reconcile` and `/api/cron/subscription-expiry`. Verify a 200 from `/api/cron/billing-health` and fresh, successful runs for `polar-local`, `polar-discovery` and `expiry`. Record the matching monitoring alert and recovery outcome in the release evidence.
5. Run the checks below. For each result record the build, environment, date, tier/role, steps performed, expected and actual result, sanitized record IDs, and one evidence reference. Record a defect and repeat the test after a fix. Obtain product and release-owner sign-off including monitoring, support ownership, and a reviewed rollback procedure.

### Read-only schema confirmation

```sql
select
  to_regprocedure('public.sync_polar_subscription(uuid,jsonb,boolean,text,text)') as subscription_sync,
  to_regprocedure('public.save_learner_study_plan(jsonb,jsonb,uuid)') as planner_save,
  coalesce((
    select array_agg(column_name::text order by column_name)
    from information_schema.columns
    where table_schema = 'public' and table_name = 'polar_webhook_events'
      and column_name in ('polar_order_id', 'polar_order_status')
  ), array[]::text[]) as refund_evidence_columns;
```

## Hosted billing evidence

| Journey | Expected result and evidence |
| --- | --- |
| Scholar baseline and Genius checkout | Signed-out verification is denied. Both approved purchase intervals map the provider checkout, order, user and subscription to the correct product and renewal period. A successful signed delivery and `my_plan` agree. Confirm pending and foreign-account checkout behavior with synthetic users. |
| Renewal, duplicate, delayed delivery | A successful renewal advances the real provider period. Repeated event IDs and stale snapshots leave the entitlement consistent. Compare the provider and database timestamps and receipt IDs. |
| Failure and recovery | Verify `past_due` within the configured three-day window, recovery to Genius on payment, Scholar after grace expiry or terminal `unpaid`, and preservation of valid independent grants. Record provider and effective-plan changes. |
| Scheduled and terminal cancellation | Scheduled cancellation preserves access through the paid period. Terminal subscription state removes paid Genius access. Compare browser access, receipt, provider state, and subscription row. |
| Partial and full refunds | Validate signed refund delivery and both order status values in the durable event log. Compare access to the provider’s current subscription state. For an active subscription the refund is recorded while access follows that active subscription. Test a terminal subscription separately and retain both records. |
| Allowance and reset | Use both tiers to reach a real configured limit. Confirm blocked requests use zero additional quota, failed or unsaved results restore reserved quota under normal database operation, and a new billing-usage month opens the configured allowance. Verify reset using sandbox time or an isolated previous-period fixture with usage snapshots for both periods. |
| Reconciliation and monitoring | Run dry and actual reconciliation using a sandbox subscription with a missing delivery. Match provider and local state, including a fresh expiry run. Capture zero unexplained or unmatched records, alerting and recovery. |

## Hosted Learning MVP evidence

Run each row separately as Scholar and Genius. Confirm persistence after reload or re-sign-in, the configured allowance where applicable, and visible feedback plus successful retry after a controlled failure. Include keyboard navigation, focus, core screen states and usable desktop and mobile layouts.

| Journey | Result to capture |
| --- | --- |
| AI Tutor | Two turns saved to the owned conversation. Failure is recoverable and a failed turn leaves the prior conversation intact. |
| Study Planner | Generate a schedule, save it with goals, retry the same save, toggle a goal and reload. Check a failed goal insertion leaves no partial plan. |
| StudyFlow core / StudyPilot | Generate a study system and reopen it from history. Inspect the plan, notes, cards, exam and review plan. Verify the reserved allowance is restored on a failed generation or save. |
| Notes and revision | Create and edit a manual note, verify autosave, and reload. Generate AI revision notes, confirm their saved structure and validate the limit and retry behavior. |
| Flashcards | Generate into a learner-owned deck and reopen it. Confirm usage counts saved cards and that a failed save leaves the available allowance intact. |
| Mind maps | Generate, save and reopen a map. Check another synthetic learner cannot read the saved map. |
| PDF upload and summary | Upload a sample text PDF, reject an invalid PDF, generate a summary and reopen the saved output. Record the source and output IDs without sensitive content. |
| Practice exams | Generate and complete a mock exam. Reopen its persisted grade, retake an owned saved exam and take a saved StudyPilot exam. Confirm distinct history entries and no additional generation charge for a retake. |
| Basic progress | Log a completed study session, confirm the learner’s local day total and count, and verify retry feedback after a controlled save failure. |

## Local checks

Run the scripts from the Learner/Guide package. Set `QUILLGLOW_ADMIN_SOURCE` to the extracted Part 2A Admin directory for scripts that exercise current admin handlers. Set `PGLITE_MODULE` to the folder for the PGlite dependency and `TEST_NODE_MODULES` to a folder with esbuild and Playwright, then install Playwright Chromium for the browser suites.

- `node scripts/test-learner-closeout-sql.cjs` applies both Part 2B migrations to an embedded PostgreSQL fixture. It tests subscription state and webhook receipt consistency as well as atomic Planner persistence and owner isolation.
- `node scripts/test-learner-closeout-routes.cjs` loads learner routes with synthetic auth, storage and model fixtures for both tiers. It verifies runtime results, allowance checks and failure paths.
- `node scripts/test-learner-closeout-browser.cjs` runs the real Note Editor and PDF upload components in Chromium using synthetic records and an installed PDF.js worker.
- Run `test-revenue-integrity.cjs`, `test-revenue-routes.cjs`, `test-plan-limits.cjs`, `test-pricing-growth-sql.cjs`, `test-pricing-growth-routes.cjs` and `test-pricing-growth-browser.cjs` from `scripts/` with Node for regression coverage.

## Provider references

- [Polar order lookup](https://polar.sh/docs/api-reference/orders/get)
- [Polar refunds](https://polar.sh/docs/features/refunds)
- [Polar subscription lookup](https://polar.sh/docs/api-reference/subscriptions/get)
