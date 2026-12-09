import type { NextFunction, Request, Response } from "express";
import { UserModel } from "../src/db/models/User";
import { loginUser, registerUser } from "../src/modules/auth/auth.service";
import { hashPassword, validatePasswordStrength } from "../src/modules/auth/password";

function setLegacyDeprecationHeaders(res: Response): void {
  res.setHeader("Deprecation", "true");
  res.setHeader("Link", '</api/v1>; rel="successor-version"');
}

export async function signup(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  setLegacyDeprecationHeaders(res);
  try {
    const result = await registerUser(req.body, {
      userAgent: req.get("user-agent") || "",
      ip: req.ip || "",
    });
    if (result.neutral) {
      res.status(400).json({ message: "User already exists!" });
      return;
    }
    res.status(201).json({
      token: result.accessToken,
      userId: result.user.id,
    });
  } catch (err) {
    next(err);
  }
}

export async function login(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  setLegacyDeprecationHeaders(res);
  try {
    const result = await loginUser(req.body, {
      userAgent: req.get("user-agent") || "",
      ip: req.ip || "",
    });
    res.status(200).json({
      token: result.accessToken,
      userId: result.user.id,
    });
  } catch (err) {
    next(err);
  }
}

export async function getUserProfile(req: Request, res: Response): Promise<void> {
  setLegacyDeprecationHeaders(res);
  try {
    const user = await UserModel.findById(req.params.id).select(
      "-passwordHash -email -tokenVersion"
    );
    if (!user) {
      res.status(404).json({ message: "User not found!" });
      return;
    }
    res.json(user);
  } catch {
    res.status(500).json({ message: "Server error" });
  }
}

export async function updateUserProfile(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  setLegacyDeprecationHeaders(res);
  if (!req.user || String(req.user.id) !== String(req.params.id)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const { email, password } = req.body as { email?: string; password?: string };

  try {
    const updateData: { email?: string; passwordHash?: string } = {};
    if (email !== undefined) {
      updateData.email = email.trim().toLowerCase();
    }
    if (password) {
      validatePasswordStrength(password);
      updateData.passwordHash = await hashPassword(password);
    }

    const updatedUser = await UserModel.findByIdAndUpdate(
      req.params.id,
      { $set: updateData },
      { new: true }
    ).select("-passwordHash -email -tokenVersion");

    if (!updatedUser) {
      res.status(404).json({ message: "User not found!" });
      return;
    }

    res.json(updatedUser);
  } catch (err) {
    next(err);
  }
}

export async function deleteUserProfile(req: Request, res: Response): Promise<void> {
  setLegacyDeprecationHeaders(res);
  if (!req.user || String(req.user.id) !== String(req.params.id)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  try {
    const result = await UserModel.findByIdAndDelete(req.params.id);
    if (!result) {
      res.status(404).json({ message: "User not found!" });
      return;
    }
    res.json({ message: "User deleted successfully!" });
  } catch {
    res.status(500).json({ message: "Server error" });
  }
}
