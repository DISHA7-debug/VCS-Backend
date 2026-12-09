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

module.exports = { optionalAuth, extractBearerToken, verifyToken };
