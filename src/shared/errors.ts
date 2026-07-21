export type ErrorKind = "configuration" | "validation" | "retryable" | "terminal";

export class SloplineError extends Error {
  constructor(message: string, readonly kind: ErrorKind, options?: ErrorOptions) {
    super(message, options);
    this.name = "SloplineError";
  }
}

export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function isRetryable(value: unknown): boolean {
  return !(value instanceof SloplineError) || value.kind === "retryable";
}
