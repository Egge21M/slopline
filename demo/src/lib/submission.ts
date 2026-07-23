export interface BugReportV1 {
  schema: "slopline.report.v1"
  summary: string
  description: string
  observedBehavior?: string
  expectedBehavior?: string
  reproductionSteps?: string[]
  app?: {
    version?: string
    build?: string
    commit?: string
  }
  environment?: Record<string, string>
  logs?: string
  attachmentReferences?: string[]
}

export interface SubmissionV1 {
  schema: "slopline.submission.v1"
  intakeSecret: string
  report: BugReportV1
}

export function createSubmission(
  report: BugReportV1,
  intakeSecret: string
): SubmissionV1 {
  return { schema: "slopline.submission.v1", intakeSecret, report }
}
