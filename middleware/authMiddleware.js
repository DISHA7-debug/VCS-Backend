const jwt = require("jsonwebtoken");

function getJwtSecret() {
  return process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET_KEY;
}

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function verifyToken(token) {
  const secret = getJwtSecret();
  if (!secret || !token) {
    return null;
  }
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] });
    const userId = decoded && (decoded.sub || decoded.id);
    if (!userId) {
      return null;
    }
    return { id: String(userId) };
  } catch {
    return null;
  }
}

/**
 * Attaches req.user when a valid Bearer JWT is present; otherwise sets req.user = null.
 * Used on GET routes so public resources work anonymously while private ones can check ownership.
 */
function optionalAuth(req, res, next) {
  const token = extractBearerToken(req);
  req.user = token ? verifyToken(token) : null;
  next();
}

/**
 * Requires a valid Bearer JWT; rejects missing/invalid/expired tokens with 401.
 */
function requireAuth(req, res, next) {
  const token = extractBearerToken(req);
  const user = token ? verifyToken(token) : null;
  if (!user) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  req.user = user;
  next();
}

module.exports = { optionalAuth, requireAuth, extractBearerToken, verifyToken };
