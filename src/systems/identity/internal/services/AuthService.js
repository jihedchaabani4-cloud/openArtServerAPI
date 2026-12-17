/**
 * @owns System 5: Identity & Auth
 * AuthService
 * Handles signup, login, session extraction, and user account provisioning.
 */
import { authClient } from "../db/authClient.js";
import { setAuthCookies, clearAuthCookies } from "./cookies.js";
import { createLogger } from "#shared";
import { IdentityError, IdentityValidationError, IdentityAuthenticationError } from "../errors.js";
import {
  shouldVerifyTokenLocally,
  verifySupabaseJwt,
  warnUnconfiguredFallbackOnce,
} from "./jwtVerifier.js";

const authLogger = createLogger("auth_service");

let _ensureWalletHook = null;
let _ensureDefaultProjectHook = null;
let _getCreditBalanceHook = null;

export function configureIdentityHooks({ ensureWallet, ensureDefaultProject, getCreditBalance } = {}) {
  if (ensureWallet !== undefined) _ensureWalletHook = ensureWallet;
  if (ensureDefaultProject !== undefined) _ensureDefaultProjectHook = ensureDefaultProject;
  if (getCreditBalance !== undefined) _getCreditBalanceHook = getCreditBalance;
}

export async function fetchUserCreditBalance(userId) {
  if (typeof _getCreditBalanceHook !== "function") {
    return 0;
  }
  const result = await _getCreditBalanceHook({ userId });
  return typeof result === "number" ? result : (result?.balance ?? 0);
}

export function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export function validateAuthInput(body = {}) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!isValidEmail(email)) return { error: "Valid email is required." };
  if (!password || password.length < 6) {
    return { error: "Password must be at least 6 characters long." };
  }

  return { email, password };
}

export function mapSessionUser(user) {
  if (!user) return null;

  const meta = user.user_metadata || {};

  return {
    id: user.id || null,
    name: meta.full_name || meta.name || meta.user_name || user.email?.split("@")[0] || null,
    email: user.email || null,
    avatar_url: meta.avatar_url || meta.picture || null,
  };
}

export const AuthService = {
  /**
   * Resolves authenticated user from an explicit Bearer token (never falls back to cookies).
   */
  async resolveUserFromBearerToken(token) {
    if (!token || typeof token !== "string") return null;

    if (shouldVerifyTokenLocally(token)) {
      const verification = await verifySupabaseJwt(token);
      return verification.valid ? verification.user : null;
    }

    warnUnconfiguredFallbackOnce();
    const { data, error } = await authClient.getUser(token);
    if (!error && data?.user) {
      return data.user;
    }
    return null;
  },

  /**
   * Resolves authenticated user from request cookies, refreshing the session if necessary.
   */
  async resolveUserFromCookies(req, res) {
    const accessToken = req.cookies?.access_token;
    const refreshToken = req.cookies?.refresh_token;

    if (accessToken) {
      const { data, error } = await authClient.getUser(accessToken);
      if (!error && data?.user) {
        return data.user;
      }
    }

    if (!refreshToken) {
      clearAuthCookies(res);
      return null;
    }

    const { data: refreshData, error: refreshError } = await authClient.refreshSession(refreshToken);

    if (refreshError || !refreshData?.session || !refreshData?.user) {
      clearAuthCookies(res);
      return null;
    }

    setAuthCookies(res, refreshData.session);
    return refreshData.user;
  },

  /**
   * Initializes user wallet and default project eagerly (both hooks are non-fatal).
   */
  async ensureUserAccount(userId) {
    if (!userId) return;

    if (typeof _ensureWalletHook === "function") {
      try {
        await Promise.resolve(_ensureWalletHook(userId));
      } catch (err) {
        authLogger.warn(
          { event: "auth.ensure_wallet_failed", userId, err: err?.message || String(err) },
          "Non-fatal error ensuring user wallet"
        );
      }
    }

    if (typeof _ensureDefaultProjectHook === "function") {
      try {
        await Promise.resolve(_ensureDefaultProjectHook(userId));
      } catch (err) {
        authLogger.warn(
          { event: "auth.ensure_default_project_failed", userId, err: err?.message || String(err) },
          "Non-fatal error ensuring default project"
        );
      }
    }
  },

  /**
   * Registers a new user.
   */
  async signup({ email, password, res }) {
    const { email: cleanEmail, password: cleanPassword, error } = validateAuthInput({ email, password });
    if (error) {
      throw new IdentityValidationError(error);
    }

    const { data, error: signUpError } = await authClient.signUp({ email: cleanEmail, password: cleanPassword });
    if (signUpError) {
      throw new IdentityValidationError(signUpError.message);
    }

    if (!data.user?.id) {
      throw new IdentityError("IDENTITY_SIGNUP_FAILED", "Signup succeeded but no user was returned.", {
        statusCode: 500,
      });
    }

    await this.ensureUserAccount(data.user.id);

    const userDto = {
      id: data.user.id,
      email: data.user.email ?? cleanEmail,
    };

    if (!data.session) {
      return {
        requiresEmailConfirmation: true,
        user: userDto,
      };
    }

    if (res) {
      setAuthCookies(res, data.session);
    }

    return {
      requiresEmailConfirmation: false,
      user: userDto,
    };
  },

  /**
   * Logs in a user with password.
   */
  async login({ email, password, res }) {
    const { email: cleanEmail, password: cleanPassword, error } = validateAuthInput({ email, password });
    if (error) {
      throw new IdentityValidationError(error);
    }

    const { data, error: loginError } = await authClient.signInWithPassword({
      email: cleanEmail,
      password: cleanPassword,
    });

    if (loginError) {
      throw new IdentityAuthenticationError(loginError.message);
    }

    if (!data.session || !data.user?.id) {
      throw new IdentityAuthenticationError("Invalid credentials.");
    }

    if (res) {
      clearAuthCookies(res);
      setAuthCookies(res, data.session);
    }

    return {
      user: {
        id: data.user.id,
        email: data.user.email ?? cleanEmail,
      },
    };
  },
};

export default AuthService;
