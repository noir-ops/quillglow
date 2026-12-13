const assert = require("node:assert/strict")
const { existsSync, readFileSync } = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const ts = require("typescript")

const root = path.resolve(__dirname, "..")
const question = { question: "What causes acceleration?", options: ["Force", "Colour"], correctAnswer: "A" }
const card = { question: "Unit of force?", answer: "Newton" }
const studyPlan = { title: "Mechanics", duration: "2 hours", goals: ["Recall Newton's laws"], tips: [],
  schedule: [{ day: "Monday", timeSlot: "8:00", subject: "Physics", topic: "Force", duration: "2 hours", activities: ["Recall"] }] }
const mockReplies = {
  tutor: "A net force causes acceleration.",
  "study-plan": { plan: studyPlan },
  "study-pilot": { mainTopics: ["Mechanics"], subject: "Physics", schedule: [{ topic: "Force" }], sections: [{ title: "Mechanics" }],
    cards: [], mcqs: [{ ...question, correctIndex: 0 }], suggestions: [] },
  "revision-notes": { title: "Mechanics", sections: [{ title: "Newton's laws" }], highlights: ["Force"] },
  flashcards: { flashcards: [card] },
  mindmap: { root: { id: "root", label: "Mechanics", children: [] } },
  pdf: { summary: "Net force causes acceleration.", mcq: [{ ...question, answer: "A" }] },
  exam: { questions: [question] },
}

const tables = new Map()
const used = new Map()
const table = (name) => {
  if (!tables.has(name)) tables.set(name, [])
  return tables.get(name)
}
let user, plan, modelOutput, modelError, writeFailure, modelCalls = 0, nextId = 0
const addRow = (name, entry) => {
  const row = { id: `record-${++nextId}`, updated_at: new Date().toISOString(), ...entry }
  table(name).push(row)
  return row
}

function from(name) {
  const matches = []
  let operation, value
  const run = (single) => {
    if (operation && writeFailure === name) return { data: null, error: { code: "fixture_write_failure" } }
    let rows = table(name).filter((row) => matches.every((predicate) => predicate(row)))
    if (operation === "insert") rows = (Array.isArray(value) ? value : [value]).map((input) => addRow(name, input))
    if (operation === "update") rows.forEach((row) => Object.assign(row, value))
    return { data: single ? rows[0] ?? null : rows, error: null }
  }
  return {
    select() { return this }, order() { return this }, limit() { return this }, not() { return this },
    eq(key, value) { matches.push((row) => row[key] === value); return this },
    gte(key, value) { matches.push((row) => row[key] >= value); return this },
    insert(input) { operation = "insert"; value = input; return this },
    update(input) { operation = "update"; value = input; return this },
    upsert(input) { return this.insert(input) },
    single() { return Promise.resolve(run(true)) },
    maybeSingle() { return this.single() },
    then(fn) { return Promise.resolve(run(false)).then(fn) },
  }
}
const client = {
  auth: { getUser: async () => ({ data: { user } }) },
  from,
  async rpc(name, input) {
    if (name === "my_plan") return { data: plan, error: null }
    if (name === "save_learner_study_plan") {
      if (writeFailure === "study_plans") return { error: { code: "fixture_write_failure" } }
      const row = addRow("study_plans", { ...input.p_plan, user_id: user.id, goals: input.p_goals })
      return { data: row.id }
    }
    const feature = input.p_feature
    const limit = plan === "scholar" ? 1 : 2
    const count = used.get(feature) ?? 0
    if (name === "refund_ai_quota") {
      used.set(feature, Math.max(0, count - input.p_amount))
      return { error: null }
    }
    if (name === "consume_ai_quota_v2") {
      const allowed = count + input.p_amount <= limit
      const updated = allowed ? count + input.p_amount : count
      used.set(feature, updated)
      return { data: [{ allowed, plan, used: updated, limit, remaining: limit - updated, blocked_feature: allowed ? null : feature }] }
    }
    throw new Error("Unexpected RPC " + name)
  },
}

const exportsByPath = new Map()
function load(file) {
  if (exportsByPath.has(file)) return exportsByPath.get(file)
  const full = path.join(root, file)
  const mod = { exports: {} }
  const code = ts.transpileModule(readFileSync(full, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  function req(id) {
    if (id === "next/server") return { NextResponse: { json: (body, opts) => Response.json(body, opts) } }
    if (id === "@/lib/supabase/server") return { createClient: async () => client, createServerClient: async () => client }
    if (id === "@/lib/supabase/admin") return { createAdminClient: () => client }
    if (id === "@/lib/services/learning-graph") return { emitLearningEvent() {}, async recordLearningEvents() {}, refreshScores() {} }
    if (id === "@/lib/ai/orchestrator") return { runSprout: async () => { throw Error("Sprout transport is outside this fixture") } }
    if (id === "@/lib/services/syllabus") return {
      describeCurriculumForPrompt: async () => null, getLearnerSyllabus: async () => ({ primary: null, secondary: null }),
      getSelectedSubjects: async () => [],
    }
    if (id === "@/lib/ai/provider") return {
      isAIConfigured: async () => true,
      aiChatCompletion: async () => {
        modelCalls++
        return Response.json({ choices: [{ message: { content: typeof modelOutput === "string" ? modelOutput : JSON.stringify(modelOutput) } }] },
          { status: modelError ? 500 : 200 })
      },
    }
    if (id.startsWith("@/")) {
      const relative = id.slice(2)
      return load(existsSync(path.join(root, relative + ".ts")) ? relative + ".ts" : relative + "/index.ts")
    }
    return require(id)
  }
  vm.runInThisContext("(function(require,module,exports,setTimeout){" + code + "\n})", { filename: full })(
    req, mod, mod.exports, (callback) => setTimeout(callback, 0),
  )
  exportsByPath.set(file, mod.exports)
  return mod.exports
}
const api = (route) => load(`app/api/${route}/route.ts`)
function request(body, method = "POST", search = "") {
  const url = new URL("https://test.invalid/api/test" + search)
  const req = new Request(url, { method, body: method === "GET" ? undefined : JSON.stringify(body) })
  Object.defineProperty(req, "nextUrl", { value: url })
  return req
}
const get = (route, search) => api(route).GET(request(null, "GET", search))
async function json(response, status = 200) {
  const body = await response.json()
  assert.equal(response.status, status, JSON.stringify(body))
  return body
}

const generators = [
  ["tutor", "tutor/chat", "tutor_chat", { message: "What causes acceleration?", subject: "Physics" }, "tutor_sessions"],
  ["study-plan", "ai/generate-study-plan", "study_plan", { subjects: "Physics", examDate: "2027-01-01", hoursPerDay: 2 }],
  ["study-pilot", "study-agent", "study_agent", { inputText: "Mechanics", subject: "Physics" }, "study_agent_sessions"],
  ["revision-notes", "revision-notes", "revision_notes", { documentText: "Study forces.", topic: "Mechanics" }, "revision_notes"],
  ["flashcards", "ai/generate-flashcards", "flashcards", { content: "Study forces and units.", cardCount: 1 }, "flashcards"],
  ["mindmap", "mind-map", "mind_map", { documentText: "Study forces.", topic: "Mechanics" }, "mind_maps"],
  ["pdf", "pdf/exam-questions", "exam_questions", { text: "Mechanics notes about forces.", pdfFileName: "mechanics.pdf" }, "generated_exams"],
  ["exam", "mock-exam", "mock_exam", { documentText: "Mechanics notes about forces." }, "mock_exam_attempts"],
]

async function exerciseGenerator([name, route, feature, originalBody, persistedTable], account) {
  const handler = api(route).POST
  const body = { ...originalBody }
  if (name === "flashcards") body.deckId = addRow("flashcard_decks", { user_id: account.id }).id
  modelOutput = mockReplies[name]
  let priorModelCount = modelCalls
  user = null
  assert.equal((await handler(request(body))).status, 401, name)
  assert.equal(modelCalls, priorModelCount)
  user = account
  used.set(feature, 0)
  modelError = true
  assert.ok((await handler(request(body))).status >= 400, name)
  assert.equal(used.get(feature), 0, `${name} refunds failed generation`)
  modelError = false
  if (persistedTable) {
    writeFailure = persistedTable
    assert.ok((await handler(request(body))).status >= 400, name)
    assert.equal(used.get(feature), 0, `${name} refunds failed save`)
    writeFailure = null
  }
  const result = await json(await handler(request(body)))
  assert.equal(used.get(feature), 1, `${name} successful generation`)
  used.set(feature, plan === "scholar" ? 1 : 2)
  priorModelCount = modelCalls
  await json(await handler(request(body)), 429)
  assert.equal(modelCalls, priorModelCount, `${name} cap prevents provider calls`)
  used.set(feature, 0)

  if (name === "tutor") {
    const session = table(persistedTable).find((row) => row.id === result.sessionId)
    assert.equal(session.messages.at(-1).content, mockReplies.tutor)
    await json(await handler(request({ ...body, sessionId: result.sessionId })))
    assert.equal(session.messages.length, 4)
  } else if (name === "study-plan") {
    const payload = { plan: { ...result.plan, startDate: "2026-12-12", endDate: "2027-01-01" }, goals: [{ title: "Recall" }] }
    writeFailure = "study_plans"
    await json(await api("study-plans/save").POST(request(payload)), 503)
    writeFailure = null
    const saved = await json(await api("study-plans/save").POST(request(payload)))
    assert.equal((await json(await get("study-plans/list", "?filter=all"))).plans[0].id, saved.planId)
  } else if (name === "study-pilot") {
    const { session } = await json(await get("study-agent/session", "?id=" + result.sessionId))
    assert.equal(session.study_plan.schedule[0].topic, "Force")
    const retake = await json(await api("mock-exam").POST(request({ retake: true, source: "study-pilot", attemptId: session.id, userAnswers: ["A"] })))
    assert.equal(retake.scorePercentage, 100)
  } else if (name === "flashcards") {
    const [saved] = table("flashcards").filter((row) => row.deck_id === body.deckId)
    assert.equal(saved.question, card.question)
    user = { id: "other" }
    await json(await handler(request(body)), 404)
    user = account
  } else if (name === "exam") {
    const exam = result.attemptId
    const grade = { attemptId: exam, userAnswers: ["A"], timeTaken: 20 }
    writeFailure = persistedTable
    await json(await api(route).PUT(request(grade, "PUT")), 503)
    writeFailure = null
    assert.equal((await json(await api(route).PUT(request(grade, "PUT")))).scorePercentage, 100)
    const retake = { retake: true, source: "mock", attemptId: exam, userAnswers: ["B"], scorePercentage: 100 }
    assert.equal((await json(await handler(request(retake)))).scorePercentage, 0)
    assert.equal((await json(await get(route, "?id=" + exam))).score_percentage, 100)
    user = { id: "other" }
    await json(await handler(request(retake)), 404)
    user = account
  } else {
    const id = result.id ?? result.examId
    assert.equal((await json(await get(route, "?id=" + id))).id, id)
    user = { id: "other" }
    await json(await get(route, "?id=" + id), 404)
    user = account
  }
  console.log("PASS", plan, name)
}

async function main() {
  for (plan of ["scholar", "genius"]) {
    const account = { id: plan }
    for (const generator of generators) await exerciseGenerator(generator, account)
    user = account
    const start = Date.now() - 120000
    const payload = { start_time: new Date(start).toISOString(), end_time: new Date(start + 60000).toISOString(), duration_seconds: 60 }
    const handler = api("study-sessions").POST
    await json(await handler(request({ ...payload, duration_seconds: -1 })), 400)
    writeFailure = "study_sessions"
    await json(await handler(request(payload)), 503)
    writeFailure = null
    await json(await handler(request(payload)))
    const results = await json(await get("study-sessions", "?since=" + new Date(start - 1000).toISOString()))
    assert.equal(results.todayTotal, 60)
    assert.equal(results.sessionCount, 1)
    console.log("PASS", plan, "basic progress")
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
