export function enableOpenAIFastMode(payload: unknown, provider: string | undefined, enabled: boolean): unknown | undefined {
  if (!enabled || provider !== "openai" || !payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return { ...payload, service_tier: "priority" };
}
