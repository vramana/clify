import { Result, Schema } from "effect";

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });

export const jsonError = (status: number, error: string) => json({ error }, status);

export const text = (body: string, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

export const redirect = (location: string, status = 303) =>
  new Response(null, { status, headers: { Location: location } });

const MAX_JSON_BODY = 64 * 1024;

/** Reads and decodes a JSON request body. An empty body decodes as `{}`. */
export const readJson = async <S extends Schema.ConstraintDecoder<unknown>>(
  request: Request,
  schema: S,
): Promise<Result.Result<S["Type"], string>> => {
  const raw = await request.text();
  if (raw.length > MAX_JSON_BODY) return Result.fail("request body too large");
  let value: unknown;
  try {
    value = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch {
    return Result.fail("request body is not valid JSON");
  }
  return Result.mapError(Schema.decodeUnknownResult(schema)(value), (e) => e.message);
};
