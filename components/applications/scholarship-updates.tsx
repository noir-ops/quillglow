"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"

const labels = {
  submitted: "Application submitted",
  shortlisted: "Application shortlisted",
  awarded: "Scholarship awarded",
  rejected: "Application declined",
}
type Update = {
  id: number
  application_id: string
  program_title: string
  status: keyof typeof labels
  created_at: string
  read_at: string | null
}

export function ScholarshipUpdates() {
  const [updates, setUpdates] = useState<Update[] | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  const load = useCallback(async (id?: number, signal?: AbortSignal) => {
    setPending(true)
    setError("")
    try {
      const response = await fetch("/api/opportunities/applications/updates", {
        cache: "no-store",
        signal,
        ...(id === undefined ? {} : {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error || "Application updates could not be loaded.")
      if (!signal?.aborted) setUpdates(body.updates)
    } catch (cause) {
      if (!signal?.aborted) setError(cause instanceof Error ? cause.message : "Please try again.")
    } finally {
      if (!signal?.aborted) setPending(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(undefined, controller.signal)
    return () => controller.abort()
  }, [load])

  const unread = updates?.filter(({ read_at }) => !read_at).length ?? 0
  return (
    <details className="rounded-lg border p-4" open={unread > 0 || undefined}>
      <summary className="cursor-pointer font-semibold">Application updates{unread > 0 ? ` (${unread} unread)` : ""}</summary>
      {pending && !updates && <p role="status" className="mt-2 text-sm">Loading updates…</p>}
      {error && <div className="mt-2 flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-destructive">{error}</p>
        <Button variant="outline" size="sm" disabled={pending} onClick={() => void load()}>Retry</Button>
      </div>}
      {updates?.length === 0 && <p className="mt-2 text-sm text-muted-foreground">No scholarship updates yet.</p>}
      {!!updates?.length && <ul className="mt-2 max-h-80 space-y-1 overflow-y-auto">
        {updates.map((update) => (
          <li key={update.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
            <div>
              <Link className="font-medium hover:underline" href={`/applications/${update.application_id}`}>
                {labels[update.status]} · {update.program_title}
              </Link>
              <p className="text-muted-foreground">{new Date(update.created_at).toLocaleDateString()}{!update.read_at ? " · Unread" : ""}</p>
            </div>
            {!update.read_at && <Button size="sm" variant="outline" disabled={pending} onClick={() => void load(update.id)}>Mark as read</Button>}
          </li>
        ))}
      </ul>}
    </details>
  )
}
