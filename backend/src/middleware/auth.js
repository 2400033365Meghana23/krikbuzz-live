// Authentication and role-based authorization middleware.
// Usage:
//   router.get('/protected', authenticate, handler);
//   router.post('/admin-only', authenticate, requireRole('admin'), handler);

const jwt = require('jsonwebtoken');

/**
 * Verifies a Bearer JWT from the Authorization header and attaches `req.user`.
 * Responds with 401 if the header is missing, malformed, or the token is invalid/expired.
 */
function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authorization Bearer token required' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ error: 'Authorization token is empty' });
  }

  if (!process.env.JWT_SECRET) {
    console.error('JWT_SECRET is not configured.');
    return res.status(500).json({ error: 'Server authentication misconfigured' });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);

    // Attach a minimal, consistent user object for downstream route handlers.
    req.user = {
      id: payload.id,
      email: payload.email,
      name: payload.name,
      role: payload.role,
    };

    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

/**
 * Middleware factory that restricts access to users with a specific role (e.g., 'admin').
 * Must be placed AFTER `authenticate` so `req.user` is populated.
 */
function requireRole(role) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (req.user.role !== role) {
      return res.status(403).json({ error: `Forbidden: requires ${role} role` });
    }

    return next();
  };
}

module.exports = { authenticate, requireRole };
