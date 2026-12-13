const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const http = require("node:http")

const root = path.resolve(__dirname, "..")
const dependencies = process.env.TEST_NODE_MODULES
if (!dependencies) throw Error("Set TEST_NODE_MODULES to the folder containing esbuild and playwright.")
const { build } = require(path.join(dependencies, "esbuild"))
const { chromium } = require(path.join(dependencies, "playwright"))

function textPdf() {
  const drawing = "BT /F1 14 Tf 45 700 Td (Mechanics of force and acceleration) Tj ET"
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + drawing.length + " >>\nstream\n" + drawing + "\nendstream",
  ]
  let pdf = "%PDF-1.4\n"
  const offsets = objects.map((value, i) => {
    const offset = pdf.length
    pdf += `${i + 1} 0 obj\n${value}\nendobj\n`
    return offset
  })
  const index = pdf.length
  pdf += "xref\n0 6\n0000000000 65535 f \n" + offsets.map((offset) => String(offset).padStart(10, "0") + " 00000 n \n").join("")
  return Buffer.from(pdf + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + index + "\n%%EOF\n")
}

async function run() {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "qg-learning-browser-"))
  const bundle = path.join(output, "browser.js")
  const component = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { Toaster } from "sonner";
    import { NoteEditor } from "@/components/notes/note-editor";
    import { PDFUpload } from "@/components/flashcards/pdf-upload";
    const note = { id: "owner-note", title: "Mechanics", subject: "Physics", content: "", attachments: [], linked_note_ids: [] };
    function App() {
      const [text, setText] = useState("");
      return <main><Toaster/><NoteEditor note={note}/><PDFUpload onTextExtracted={setText}/><output>{text}</output></main>;
    }
    createRoot(document.getElementById("root")).render(<App/>);
  `
  await build({ stdin: { contents: component, resolveDir: root, loader: "tsx" },
    bundle: true, outfile: bundle, platform: "browser", jsx: "automatic",
    alias: { "@": root }, nodePaths: [path.join(root, "node_modules")], tsconfig: path.join(root, "tsconfig.json"),
    define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_SUPABASE_URL": '"https://fixture.supabase.test"', "process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY": '"fixture-client-key"' },
  })
  const supervisor = http.createServer((req, reply) => {
    const isScript = req.url === "/browser.js"
    reply.setHeader("Content-Type", isScript ? "text/javascript" : "text/html")
    reply.end(isScript ? fs.readFileSync(bundle) : "<!doctype html><html><body><div id='root'></div><script src='/browser.js'></script></body></html>")
  })
  await new Promise((resolve) => supervisor.listen(0, "127.0.0.1", resolve))
  let browser
  try {
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    const writes = []
    page.on("pageerror", (error) => console.error(error.message))
    let persist = false
    await page.route("https://fixture.supabase.test/**", async (route) => {
      const req = route.request()
      const headers = {
        "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,PATCH,OPTIONS",
        "Access-Control-Allow-Headers": req.headers()["access-control-request-headers"] || "*",
      }
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers })
      if (req.method() === "PATCH") {
        writes.push(req.postDataJSON())
        return route.fulfill({ headers, json: persist ? { id: "owner-note" } : null })
      }
      await route.fulfill({ headers, json: [] })
    })
    await page.route("https://unpkg.com/**/pdf.worker.min.mjs", (route) => route.fulfill({
      path: path.join(root, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),
      contentType: "text/javascript", headers: { "Access-Control-Allow-Origin": "*" },
    }))
    await page.goto("http://127.0.0.1:" + supervisor.address().port)
    const editor = page.getByPlaceholder("Start typing your notes...")
    await editor.fill("A note about forces")
    await editor.press("Tab")
    await page.getByText("Could not save the note. Try saving again.", { exact: true }).waitFor()
    persist = true
    await editor.fill("Updated note about acceleration")
    await editor.press("Tab")
    await page.getByText("Note saved!", { exact: true }).waitFor()
    assert.deepEqual(writes.map((write) => write.content), ["A note about forces", "Updated note about acceleration"])

    const input = page.locator('input[accept=".pdf"]')
    await input.setInputFiles({ name: "invalid.pdf", mimeType: "application/pdf", buffer: Buffer.from("invalid test document") })
    await page.getByText(/Failed to extract|Invalid PDF/).first().waitFor()
    await input.setInputFiles({ name: "mechanics.pdf", mimeType: "application/pdf", buffer: textPdf() })
    await page.locator("output").getByText("Mechanics of force and acceleration").waitFor()
    console.log("PASS Chromium with real components at 390px: note autosave failure and successful retry; invalid PDF feedback; uploaded PDF yields extracted text with the installed PDF.js worker.")
  } finally {
    await browser?.close()
    await new Promise((resolve) => supervisor.close(resolve))
    fs.rmSync(output, { recursive: true, force: true })
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1 })
