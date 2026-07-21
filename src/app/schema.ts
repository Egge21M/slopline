import { BugReportV1Schema } from "../inbox/report-schema.ts";
export function printReportSchema(): void { console.log(JSON.stringify(BugReportV1Schema, null, 2)); }
if (import.meta.main) printReportSchema();
