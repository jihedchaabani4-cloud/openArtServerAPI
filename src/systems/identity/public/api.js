/**
 * Identity Web Gateway (#identity/api)
 * Conforms to Rule 1, Rule 4, Rule 8, and Rule 13.
 */
import { Router } from "express";
import { rateLimit } from "../internal/middleware/rateLimit.js";
import {
  signup,
  login,
  googleRedirect,
  microsoftRedirect,
  googleCallback,
  getMe,
  logout,
} from "../internal/controllers/authController.js";
export { v1OpenApiRoutes } from "../internal/schemas/v1OpenApiRoutes.js";

export const authRouter = Router();

authRouter.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

authRouter.post("/signup", rateLimit("signupIp"), signup);
authRouter.post("/login", rateLimit("loginIp"), rateLimit("loginEmail"), login);
authRouter.get("/google", googleRedirect);
authRouter.get("/microsoft", microsoftRedirect);
authRouter.get("/callback", googleCallback);
authRouter.get("/me", getMe);
authRouter.post("/logout", logout);
