import { SubmissionV1Schema } from "../inbox/report-schema.ts";
export function printSubmissionSchema(): void { console.log(JSON.stringify(SubmissionV1Schema, null, 2)); }
if (import.meta.main) printSubmissionSchema();
