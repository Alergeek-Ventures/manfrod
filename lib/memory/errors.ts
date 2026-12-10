const MAX_LENGTH = 300;

const QUERY_FAILED = "database query failed";

function describe(error: unknown): { name: string; message: string; code: string | null } {
  if (!(error instanceof Error)) return { name: "Error", message: "unknown error", code: null };
  const cause = error.cause instanceof Error ? error.cause : null;
  const source = cause ?? error;
  const code = (source as { code?: unknown }).code;
  const message = !cause && /^\s*Failed query/i.test(source.message) ? QUERY_FAILED : source.message;
  return { name: source.name, message, code: typeof code === "string" || typeof code === "number" ? String(code) : null };
}

export function safeErrorSummary(error: unknown): string {
  const { name, message, code } = describe(error);
  const firstLine = message.split("\n")[0].trim();
  const text = `${name}: ${firstLine}${code ? ` (code ${code})` : ""}`;
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 3)}...` : text;
}
