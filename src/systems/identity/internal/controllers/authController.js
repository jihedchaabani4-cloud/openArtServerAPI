/**
 * System 5: Identity & Auth — /v1/auth Controller
 */
import { AuthService, mapSessionUser } from "../services/AuthService.js";
import { OAuthService } from "../services/OAuthService.js";
import { clearAuthCookies } from "../services/cookies.js";
import { hasApiKeyQueryParam } from "../middleware/auth.js";
import { IdentityValidationError } from "../errors.js";
import { AppError, createLogger, getContext, toV1ErrorResponse } from "#shared";

const authLogger = createLogger("auth_api");

function sendV1AuthError(err, req, res, logEvent, logLabel) {
  const mapped = toV1ErrorResponse(err, { requestId: req?.id ?? getContext()?.requestId ?? null });
  if (mapped.statusCode >= 500) {
    authLogger.error({ event: logEvent, err: err?.message || String(err) }, logLabel);
  }
  for (const [headerName, headerValue] of Object.entries(mapped.headers || {})) {
    res.setHeader(headerName, headerValue);
  }
  return res.status(mapped.statusCode).json(mapped.body);
}

export async function signup(req, res) {
  try {
    const result = await AuthService.signup({
      email: req.body?.email,
      password: req.body?.password,
      res,
    });

    return res.status(201).json({
      data: {
        user: result.user,
        requires_email_confirmation: Boolean(result.requiresEmailConfirmation),
      },
    });
  } catch (err) {
    return sendV1AuthError(err, req, res, "auth.signup_error", "Signup error");
  }
}

export async function login(req, res) {
  try {
    const result = await AuthService.login({
      email: req.body?.email,
      password: req.body?.password,
      res,
    });

    return res.status(200).json({
      data: {
        user: result.user,
      },
    });
  } catch (err) {
    return sendV1AuthError(err, req, res, "auth.login_error", "Login error");
  }
}

export async function googleRedirect(req, res) {
  try {
    const url = await OAuthService.getGoogleOAuthUrl(req, res);
    return res.redirect(url);
  } catch (err) {
    return sendV1AuthError(err, req, res, "auth.google_redirect_error", "Google redirect error");
  }
}

export async function microsoftRedirect(req, res) {
  try {
    const url = await OAuthService.getMicrosoftOAuthUrl(req, res);
    return res.redirect(url);
  } catch (err) {
    return sendV1AuthError(err, req, res, "auth.microsoft_redirect_error", "Microsoft redirect error");
  }
}

export async function googleCallback(req, res) {
  const { code } = req.query || {};
  if (!code) {
    return sendV1AuthError(
      new IdentityValidationError("Missing authorization code."),
      req,
      res,
      "auth.callback_error",
      "OAuth callback error"
    );
  }

  try {
    const result = await OAuthService.handleCallback(code, req, res);
    return res.redirect(result.frontendUrl);
  } catch (err) {
    return sendV1AuthError(err, req, res, "auth.callback_error", "OAuth callback error");
  }
}

export async function getMe(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (hasApiKeyQueryParam(req)) {
    return sendV1AuthError(
      new AppError(
        "api_key_in_query_forbidden",
        "API keys must not be passed in query parameters. Use the Authorization header.",
        { statusCode: 401, category: "USER_FAULT" }
      ),
      req,
      res,
      "auth.getMe_error",
      "getMe error"
    );
  }

  try {
    let user = null;
    const rawAuthHeader = req.headers?.authorization ?? req.headers?.Authorization;

    if (typeof rawAuthHeader === "string") {
      const trimmed = rawAuthHeader.trim();
      const token = trimmed.toLowerCase().startsWith("bearer ") ? trimmed.slice(7).trim() : "";
      if (!token) {
        return sendV1AuthError(
          new AppError("invalid_token", "Invalid or expired authentication token.", {
            statusCode: 401,
            category: "USER_FAULT",
          }),
          req,
          res,
          "auth.getMe_error",
          "getMe error"
        );
      }

      user = await AuthService.resolveUserFromBearerToken(token);
      if (!user) {
        return sendV1AuthError(
          new AppError("invalid_token", "Invalid or expired authentication token.", {
            statusCode: 401,
            category: "USER_FAULT",
          }),
          req,
          res,
          "auth.getMe_error",
          "getMe error"
        );
      }
    } else {
      user = await AuthService.resolveUserFromCookies(req, res);
      if (!user) {
        return res.status(200).json({ data: { user: null } });
      }
    }

    await AuthService.ensureUserAccount(user.id);

    return res.status(200).json({
      data: {
        user: mapSessionUser(user),
      },
    });
  } catch (err) {
    return sendV1AuthError(err, req, res, "auth.getMe_error", "getMe error");
  }
}

export async function logout(req, res) {
  clearAuthCookies(res);
  return res.status(200).json({
    data: {
      logged_out: true,
    },
  });
}
