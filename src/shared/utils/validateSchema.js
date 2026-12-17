/**
 * Pure Zod Schema Validation Helper (#shared)
 *
 * Uses installed `zod` (v4). Zero Express, DB, or Redis coupling.
 */
import { z } from "zod";
import { ValidationError } from "../errors/AppError.js";

export { z };

/**
 * Validates `data` against a Zod schema using `safeParse`.
 * On failure, throws a ValidationError (400, code: "invalid_parameter") with
 * `param` derived from the first issue path and safe `details: { issues: [{ path, message, code }] }`.
 *
 * @template T
 * @param {import("zod").ZodType<T>} zodSchema
 * @param {unknown} data
 * @param {string} [location="body"]
 * @returns {T}
 */
export function validateSchema(zodSchema, data, location = "body") {
  if (!zodSchema || typeof zodSchema.safeParse !== "function") {
    throw new TypeError("validateSchema requires a valid Zod schema with safeParse()");
  }

  const result = zodSchema.safeParse(data);
  if (result.success) {
    return result.data;
  }

  const rawIssues = Array.isArray(result.error?.issues) ? result.error.issues : [];
  const issues = rawIssues.map((issue) => ({
    path: Array.isArray(issue.path) ? issue.path.map((segment) => String(segment)).join(".") : "",
    message: String(issue.message || "Invalid value"),
    code: String(issue.code || "custom"),
  }));

  const firstIssue = issues[0];
  const param = firstIssue?.path || (typeof location === "string" && location.trim() ? location.trim() : undefined);
  const message = firstIssue
    ? (firstIssue.path ? `${firstIssue.path}: ${firstIssue.message}` : firstIssue.message)
    : `Invalid request ${location || "input"}.`;

  const err = new ValidationError("invalid_parameter", message, {
    statusCode: 400,
    context: {
      location,
      ...(param ? { param } : {}),
      issues,
    },
  });
  if (param) {
    err.param = param;
  }
  err.details = { issues };

  throw err;
}

export default validateSchema;
