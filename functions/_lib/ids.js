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

/**
 * Require id fields after normalizeBodyIds. Each entry of `required` is a field name, or an array of
 * alternative names of which at least one must hold an id (e.g. ["id", "project_id"]). A missing, null
 * or empty id is the caller's mistake: it must be a 400, not an undefined that SQL binds reject with a 500.
 * Returns an error message, or null when every requirement holds.
 */
export function requireBodyIds(body, required) {
  for (const entry of required) {
    const names = Array.isArray(entry) ? entry : [entry];
    if (!names.some((name) => body[name] !== null && body[name] !== undefined && body[name] !== "")) {
      return `${names.join(" or ")} is required`;
    }
  }
  return null;
}

/** Text fields stored as-is: anything that is not a string (object, array, boolean, number) is treated as absent. */
export function textOrNull(value) {
  return typeof value === "string" && value !== "" ? value : null;
}
