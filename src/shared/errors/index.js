/**
 * Shared Error Hierarchy Entrypoint.
 */
export {
  AppError,
  ProviderError,
  ValidationError,
  BillingError,
  SystemError,
  InsufficientCreditsError,
  ReservationExpiredError,
} from "./AppError.js";

export { CrudServiceError } from "./CrudServiceError.js";
export { safePublicRouteError } from "./safePublicRouteError.js";
export { ERROR_POLICY } from "./errorPolicy.js";
export { ErrorSystem } from "./ErrorSystem.js";
export { scrubSensitiveText, sanitizePublicError } from "./sanitizeError.js";
export {
  V1_ERROR_TYPES,
  V1_ERROR_DETAILS_ALLOWLIST,
  normalizeErrorCode,
  toV1ErrorResponse,
} from "./v1ErrorMapper.js";
