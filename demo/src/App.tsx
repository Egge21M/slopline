import { useState, type FormEvent } from "react"
import { CircleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { Toaster } from "@/components/ui/sonner"
import { sendReport, type BugReportV1 } from "@/lib/send-report"

const DEFAULT_SUMMARY = "Do awesome stuff is broken"
const DEFAULT_DESCRIPTION =
  'I clicked "Do awesome stuff" and the app showed an error instead of completing the action.'

export function App() {
  const [isBroken, setIsBroken] = useState(false)
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [hasSubmitted, setHasSubmitted] = useState(false)
  const [summary, setSummary] = useState(DEFAULT_SUMMARY)
  const [description, setDescription] = useState(DEFAULT_DESCRIPTION)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const summaryIsInvalid = hasSubmitted && !summary.trim()
  const descriptionIsInvalid = hasSubmitted && !description.trim()

  function openReportDialog() {
    setHasSubmitted(false)
    setSubmitError(null)
    setIsDialogOpen(true)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setHasSubmitted(true)
    setSubmitError(null)

    if (!summary.trim() || !description.trim()) {
      return
    }

    const report: BugReportV1 = {
      schema: "slopline.report.v1",
      id: crypto.randomUUID(),
      summary: summary.trim(),
      description: description.trim(),
      observedBehavior:
        "The app displayed: Oh, something is broken. Please report this issue.",
      expectedBehavior:
        "The awesome operation should complete without showing an error.",
      reproductionSteps: [
        "Open the Slopline demo app.",
        'Click "Do awesome stuff".',
        "Observe the error message.",
      ],
      app: {
        version: "demo",
        build: import.meta.env.MODE,
      },
      environment: {
        userAgent: navigator.userAgent,
        pageUrl: window.location.href,
      },
    }

    setIsSubmitting(true)

    try {
      await sendReport(report)
      setIsDialogOpen(false)
      setSummary(DEFAULT_SUMMARY)
      setDescription(DEFAULT_DESCRIPTION)
      toast.success("Report sent to Slopline.")
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "The report could not be sent."
      setSubmitError(message)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <div className="flex w-full max-w-lg flex-col items-center gap-6">
        <Button size="lg" onClick={() => setIsBroken(true)}>
          Do awesome stuff
        </Button>

        {isBroken && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertTitle>Oh, something is broken.</AlertTitle>
            <AlertDescription>Please report this issue.</AlertDescription>
            <AlertAction>
              <Button
                variant="destructive"
                size="xs"
                onClick={openReportDialog}
              >
                Report this issue
              </Button>
            </AlertAction>
          </Alert>
        )}
      </div>

      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent>
          <form className="contents" onSubmit={handleSubmit}>
            <DialogHeader>
              <DialogTitle>Report this issue</DialogTitle>
              <DialogDescription>
                Tell us what happened. The report will be sent privately to
                Slopline for investigation.
              </DialogDescription>
            </DialogHeader>

            <FieldGroup>
              <Field data-invalid={summaryIsInvalid || undefined}>
                <FieldLabel htmlFor="report-summary">Summary</FieldLabel>
                <Input
                  id="report-summary"
                  value={summary}
                  maxLength={500}
                  aria-invalid={summaryIsInvalid || undefined}
                  onChange={(event) => setSummary(event.target.value)}
                />
                {summaryIsInvalid && <FieldError>Enter a summary.</FieldError>}
              </Field>

              <Field data-invalid={descriptionIsInvalid || undefined}>
                <FieldLabel htmlFor="report-description">
                  What happened?
                </FieldLabel>
                <Textarea
                  id="report-description"
                  value={description}
                  maxLength={10_000}
                  rows={5}
                  aria-invalid={descriptionIsInvalid || undefined}
                  onChange={(event) => setDescription(event.target.value)}
                />
                {descriptionIsInvalid && (
                  <FieldError>Describe what happened.</FieldError>
                )}
              </Field>

              {submitError && (
                <Alert variant="destructive">
                  <CircleAlertIcon />
                  <AlertTitle>Could not send the report</AlertTitle>
                  <AlertDescription>{submitError}</AlertDescription>
                </Alert>
              )}
            </FieldGroup>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={isSubmitting}
                onClick={() => setIsDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isSubmitting}>
                {isSubmitting && <Spinner data-icon="inline-start" />}
                {isSubmitting ? "Sending..." : "Submit report"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Toaster position="bottom-center" />
    </main>
  )
}

export default App
