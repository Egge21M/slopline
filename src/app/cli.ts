import { runWorker } from "./runtime.ts";
import { asError } from "../shared/errors.ts";

const usage = `Usage: slopline <command>\n\nCommands:\n  run     Initialize and run the inbox and triage worker\n  schema  Print the Submission JSON Schema\n`;

export async function main(args: string[]): Promise<void> {
  try {
    const command = args[0];
    if (command === "run") return await runWorker();
    if (command === "schema") return await import("./schema.ts").then((module) => module.printSubmissionSchema());
    if (command === "--help" || command === "-h" || command === "help") { console.log(usage); return; }
    console.error(usage); process.exitCode = command ? 2 : 0;
  } catch (error) { const value = asError(error); console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: "error", event: "fatal", error: { name: value.name, message: value.message } })); process.exitCode = 1; }
}
