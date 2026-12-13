"use client"

import { useEffect, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { CheckCircle, Loader2 } from "lucide-react"

export default function UpgradeSuccessPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  // Support both Polar checkout_id and legacy session_id
  const checkoutId = searchParams.get("checkout_id") || searchParams.get("session_id")
  const [verifying, setVerifying] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!checkoutId) {
      setError("No checkout ID found. Please start from the upgrade page.")
      setVerifying(false)
      return
    }
    const controller = new AbortController()
    setVerifying(true)
    setError(null)
    void (async () => {
      try {
        const response = await fetch("/api/subscription/verify-payment", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ checkoutId }),
          signal: controller.signal,
        })
        const result = await response.json()
        if (!response.ok || result.success !== true)
          throw new Error(result.error || "Could not verify the payment. Please retry.")
      } catch (error) {
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : "Could not verify the payment. Please retry.")
      } finally {
        if (!controller.signal.aborted) setVerifying(false)
      }
    })()
    return () => controller.abort()
  }, [checkoutId, attempt])

  if (verifying) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Card className="w-full max-w-md">
          <CardContent className="pt-6 text-center">
            <Loader2 className="h-12 w-12 animate-spin mx-auto mb-4" />
            <p className="text-lg">Verifying your payment...</p>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center justify-center min-h-screen p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="text-red-500">Payment Verification Failed</CardTitle>
            <CardDescription>{error}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {checkoutId && <Button onClick={() => setAttempt((previous) => previous + 1)} className="w-full">
              Retry verification
            </Button>}
            <Button variant="outline" onClick={() => router.push("/dashboard")} className="w-full">
              Back to Dashboard
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="flex items-center justify-center min-h-screen p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <CheckCircle className="h-16 w-16 text-green-500 mx-auto mb-4" />
          <CardTitle className="text-2xl">Welcome to Genius!</CardTitle>
          <CardDescription>
            Your subscription has been activated successfully. You now have higher limits on every AI tool.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Button onClick={() => router.push("/dashboard")} className="w-full">
            Go to Dashboard
          </Button>
        </CardContent>
      </Card>
    </div>
  )
}
