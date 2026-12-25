import { NextResponse } from "next/server";
import { z } from "zod";
import { ApiError } from "./errors";
import { MAX_JSON_BYTES } from "../validation";

export const json = (value: unknown, status = 200) => NextResponse.json(value, { status });

export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new ApiError(415, "unsupported_media_type", "Use Content-Type: application/json.");
  }
  if (Number(request.headers.get("content-length") || 0) > MAX_JSON_BYTES) {
    throw new ApiError(413, "body_too_large", "JSON requests must not exceed 100,000 bytes.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, "invalid_json", "A JSON body is required.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_JSON_BYTES) {
      await reader.cancel();
      throw new ApiError(413, "body_too_large", "JSON requests must not exceed 100,000 bytes.");
    }
    chunks.push(value);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must be valid UTF-8 JSON.");
  }
  return schema.parse(parsed);
}

export function errorResponse(error: unknown, requestId: string) {
  let failure: ApiError;
  if (error instanceof ApiError) failure = error;
  else if (error instanceof z.ZodError) {
    failure = new ApiError(400, "invalid_input", "Check the indicated request fields.");
    // Field paths and issue codes only; never reflect passwords, tokens, or input values.
    // Messages come from the schema (expected types, our refinements), not from input values.
    failure.fields = error.issues.slice(0, 20).map((issue) => ({
      field: issue.path.join(".") || "$",
      code: issue.code,
      message: issue.message,
    }));
  } else if (error instanceof SyntaxError) {
    failure = new ApiError(400, "invalid_input", "Check the pagination cursor or JSON encoding.");
  } else {
    failure = new ApiError(
      503,
      "service_unavailable",
      "Stellar Relay is not configured or a required service is unavailable.",
    );
  }
  if (failure.status >= 500)
    console.error(JSON.stringify({ request_id: requestId, code: failure.code }));
  const response = json(
    {
      error: {
        code: failure.code,
        message: failure.message,
        request_id: requestId,
        ...(failure.fields ? { fields: failure.fields } : {}),
      },
    },
    failure.status,
  );
  if (failure.retryAfter) response.headers.set("Retry-After", String(failure.retryAfter));
  for (const [name, value] of Object.entries(failure.headers || {}))
    response.headers.set(name, value);
  if (failure.status === 401 && !response.headers.has("WWW-Authenticate"))
    response.headers.set("WWW-Authenticate", 'Bearer realm="stellar-relay"');
  return response;
}

export function responseHeaders(response: NextResponse, requestId: string, head = false) {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("X-Request-ID", requestId);
  return head
    ? new NextResponse(null, {
        status: response.status,
        headers: response.headers,
      })
    : response;
}
