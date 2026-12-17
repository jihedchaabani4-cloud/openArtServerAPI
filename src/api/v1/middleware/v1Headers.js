/**
 * Edge /v1 Response Headers Middleware
 *
 * Sets canonical API version and security headers on every /v1/* response.
 */
import { envConfig } from "#shared";

export function v1Headers(req, res, next) {
  res.setHeader("X-API-Version", envConfig.apiVersion);
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
}

export default v1Headers;
