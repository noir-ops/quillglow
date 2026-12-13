"use client"

import { useCallback, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"

interface DiscoveryPreference {
  available: boolean
  shared: boolean
  subjects: string[]
  options: string[]
  invites: { id: string; cohort: string; status: string; expiresAt: string }[]
}

export function DiscoveryConsent({ program }: { program: string }) {
  const [preference, setPreference] = useState<DiscoveryPreference | null>(null)
  const [subjects, setSubjects] = useState<string[]>([])
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [confirmWithdraw, setConfirmWithdraw] = useState(false)
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError("")
    try {
      const response = await fetch("/api/opportunities/discovery?program=" + encodeURIComponent(program), { signal })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error)
      if (!signal?.aborted) {
        setPreference(result)
        setSubjects(result.subjects)
      }
    } catch (failure) {
      if (!signal?.aborted) setError(failure instanceof Error ? failure.message : "Discovery is unavailable.")
    } finally { if (!signal?.aborted) setLoading(false) }
  }, [program])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  async function change(action: "share" | "withdraw" | "accept" | "decline", invite?: string) {
    setBusy(true)
    setNotice("")
    setError("")
    try {
      const response = await fetch("/api/opportunities/discovery", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ program, action, subjects: action === "share" ? subjects : undefined, invite }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? "Could not save your choice.")
      setPreference(result)
      setSubjects(result.subjects)
      setConfirmWithdraw(false)
      setNotice({
        share: "Your sharing preference is saved.", withdraw: "Sharing withdrawn. Your cohort matches have been removed.",
        accept: "You joined the cohort.", decline: "Invitation declined.",
      }[action])
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not save your choice.") }
    finally { setBusy(false) }
  }

  if (preference && !preference.available && !preference.shared && !notice) return null
  return <Card>
    <CardContent className="space-y-3 p-4">
      <h2 className="text-lg font-semibold">Scholarship discovery preferences</h2>
      {loading && <p role="status" className="text-sm">Loading preferences…</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}{" "}
        <button className="underline" type="button" onClick={() => void load()}>Retry</button>
      </p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {preference && <>
        <p className="text-sm text-muted-foreground">
          If you opt in, eligible staff for this scholarship see a random applicant reference and the program subjects you choose.
          Sharing is optional. You decide whether to accept a cohort invitation. You can withdraw sharing at any time.
        </p>
        <p className="text-sm font-medium">{preference.shared ? "Sharing is on" : "Sharing is off"}</p>
        {preference.available && <>
          {!!preference.options.length && <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Subjects to share</legend>
            <div className="flex flex-wrap gap-3">
              {[...new Set(preference.options)].map((subject) => <label className="flex items-center gap-1.5 text-sm" key={subject}>
                <input type="checkbox" checked={subjects.includes(subject)} disabled={busy || (!subjects.includes(subject) && subjects.length >= 12)}
                  onChange={(e) => setSubjects(e.target.checked ? [...subjects, subject] : subjects.filter((item) => item !== subject))} />
                {subject}
              </label>)}
            </div>
          </fieldset>}
          <Button type="button" size="sm" disabled={busy} onClick={() => void change("share")}>
            {preference.shared ? "Update shared subjects" : "Share for this scholarship"}
          </Button>
        </>}
        {preference.shared && <div className="space-y-3">
          {confirmWithdraw ? <div className="rounded-lg border p-3">
            <p className="mb-2 text-sm">Withdraw sharing and remove any cohort memberships created through discovery?</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void change("withdraw")}>Confirm withdrawal</Button>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmWithdraw(false)}>Cancel</Button>
            </div>
          </div> : <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmWithdraw(true)}>Withdraw sharing</Button>}
          <div className="space-y-2">
            <h3 className="text-sm font-medium">Cohort invitations</h3>
            {!preference.invites.length && <p className="text-sm text-muted-foreground">No invitations yet.</p>}
            {preference.invites.map((invite) => <div className="flex flex-wrap items-center gap-2 rounded-lg border p-2 text-sm" key={invite.id}>
              <span className="mr-auto font-medium">{invite.cohort} · <span className="capitalize">{invite.status}</span></span>
              {invite.status === "pending" && preference.available && <>
                <Button type="button" size="sm" disabled={busy} onClick={() => void change("accept", invite.id)}>Accept invitation</Button>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void change("decline", invite.id)}>Decline</Button>
              </>}
            </div>)}
          </div>
        </div>}
      </>}
    </CardContent>
  </Card>
}
