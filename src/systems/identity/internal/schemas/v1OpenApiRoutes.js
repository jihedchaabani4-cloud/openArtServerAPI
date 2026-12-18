/**
 * System 5: Identity & Security — OpenAPI 3.1 Route Contracts (`/v1/auth/*`)
 *
 * Pure Zod v4 contract definitions co-located with Identity system.
 * Re-exported via `#identity/api` as `v1OpenApiRoutes`.
 */
import { z } from "#shared";

const SessionUserSchema = z.object({
  id: z.string().uuid().describe("Authenticated user UUID."),
  email: z.string().email().nullable().describe("User email address."),
  created_at: z.string().datetime().nullable().optional().describe("ISO-8601 account creation timestamp."),
});

const SignupBodySchema = z.object({
  email: z.string().email().describe("User email address."),
  password: z.string().min(6).describe("Account password (minimum 6 characters)."),
});

const LoginBodySchema = z.object({
  email: z.string().email().describe("Registered user email address."),
  password: z.string().min(1).describe("Account password."),
});

export const v1OpenApiRoutes = [
  {
    method: "post",
    path: "/v1/auth/signup",
    operationId: "authSignup",
    tags: ["Auth"],
    summary: "Sign up with email and password",
    description:
      "Creates a new user account, sets HTTP-only session cookies when email confirmation is disabled, and eagerly provisions the user's default project.",
    auth: "none",
    requestBody: {
      required: true,
      json: {
        schema: SignupBodySchema,
        example: {
          email: "developer@example.com",
          password: "<your-password>",
        },
      },
    },
    responses: {
      201: {
        description: "Account created.",
        schema: z.object({
          data: z.object({
            user: SessionUserSchema.nullable(),
            requires_email_confirmation: z.boolean(),
          }),
        }),
        example: {
          data: {
            user: {
              id: "11111111-1111-4111-8111-111111111111",
              email: "developer@example.com",
            },
            requires_email_confirmation: false,
          },
        },
      },
    },
    errors: [400, 409, 429],
  },
  {
    method: "post",
    path: "/v1/auth/login",
    operationId: "authLogin",
    tags: ["Auth"],
    summary: "Log in with email and password",
    description:
      "Authenticates an existing user, sets HTTP-only session cookies (`access_token`, `refresh_token`), and returns the authenticated user profile.",
    auth: "none",
    requestBody: {
      required: true,
      json: {
        schema: LoginBodySchema,
        example: {
          email: "developer@example.com",
          password: "<your-password>",
        },
      },
    },
    responses: {
      200: {
        description: "Authentication succeeded.",
        schema: z.object({
          data: z.object({
            user: SessionUserSchema,
          }),
        }),
        example: {
          data: {
            user: {
              id: "11111111-1111-4111-8111-111111111111",
              email: "developer@example.com",
            },
          },
        },
      },
    },
    errors: [400, 401, 429],
  },
  {
    method: "get",
    path: "/v1/auth/google",
    operationId: "authGoogleRedirect",
    tags: ["Auth"],
    summary: "Initiate Google OAuth PKCE sign-in",
    description: "Redirects the browser to Google's OAuth 2.0 PKCE consent screen.",
    auth: "none",
    responses: {
      302: {
        description: "Redirect to Google OAuth consent URL.",
      },
    },
    errors: [500],
  },
  {
    method: "get",
    path: "/v1/auth/microsoft",
    operationId: "authMicrosoftRedirect",
    tags: ["Auth"],
    summary: "Initiate Microsoft OAuth PKCE sign-in",
    description: "Redirects the browser to Microsoft's OAuth 2.0 PKCE consent screen.",
    auth: "none",
    responses: {
      302: {
        description: "Redirect to Microsoft OAuth consent URL.",
      },
    },
    errors: [500],
  },
  {
    method: "get",
    path: "/v1/auth/callback",
    operationId: "authOAuthCallback",
    tags: ["Auth"],
    summary: "OAuth PKCE callback",
    description:
      "Exchanges the OAuth authorization `code` for session tokens, sets session cookies, provisions the default project, and redirects back to the client URL.",
    auth: "none",
    query: z.object({
      code: z.string().min(1).describe("OAuth authorization code returned by the identity provider."),
    }),
    responses: {
      302: {
        description: "Session established; redirects to client application.",
      },
    },
    errors: [400, 401],
  },
  {
    method: "get",
    path: "/v1/auth/me",
    operationId: "authGetMe",
    tags: ["Auth"],
    summary: "Get current authenticated user",
    description:
      "Resolves the caller from `Authorization: Bearer <jwt>` (takes precedence) or HTTP-only session cookies. Returns `{ data: { user: null } }` when unauthenticated with cookies, or `401` if an explicit Bearer token is invalid.",
    auth: "optional",
    responses: {
      200: {
        description: "Current session user (or `null` when unauthenticated via cookies).",
        schema: z.object({
          data: z.object({
            user: SessionUserSchema.nullable(),
          }),
        }),
        example: {
          data: {
            user: {
              id: "11111111-1111-4111-8111-111111111111",
              email: "developer@example.com",
            },
          },
        },
      },
    },
    errors: [401],
  },
  {
    method: "post",
    path: "/v1/auth/logout",
    operationId: "authLogout",
    tags: ["Auth"],
    summary: "Log out and clear session cookies",
    description: "Clears HTTP-only authentication cookies on the response.",
    auth: "optional",
    responses: {
      200: {
        description: "Session cookies cleared.",
        schema: z.object({
          data: z.object({
            logged_out: z.literal(true),
          }),
        }),
        example: {
          data: { logged_out: true },
        },
      },
    },
    errors: [],
  },
];

export default v1OpenApiRoutes;
