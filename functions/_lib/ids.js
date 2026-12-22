/**
 * Request-body id hygiene. An id is a non-empty string or a finite number (kept as a string);
 * null/""/absent means "no id". Anything else (objects, arrays, booleans) used to reach SQL binds and
 * 500; it is now a 400.
 */
export function coerceId(value) {
  if (value === null || value === undefined || value === "") return { ok: true, value: null };
  if (typeof value === "string") return { ok: true, value: value.slice(0, 200) };
  if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value: String(value) };
  return { ok: false };
}

/**
 * Validate and normalise the id fields of a JSON body in place.
 * Returns an error message for the first bad field, or null when the body is fine.
 */
export function normalizeBodyIds(body, fields) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "A JSON object body is required";
  for (const key of fields) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const r = coerceId(body[key]);
    if (!r.ok) return `${key} must be a string or number`;
    body[key] = r.value;
  }
  return null;
}
