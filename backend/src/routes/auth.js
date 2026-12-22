// Authentication routes: user signup and login.
// Uses zod for input validation, bcryptjs for password hashing, and JWT for stateless auth.
// Mounted at /api/auth in src/index.js.

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const pool = require('../db/pool');

const router = express.Router();

// Validation schemas ensure clean, predictable input before hitting PostgreSQL.
const signupSchema = z.object({
  email: z.string().trim().email('Valid email is required').transform((v) => v.toLowerCase()),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  name: z.string().trim().min(1, 'Name is required').max(100, 'Name is too long'),
});

const loginSchema = z.object({
  email: z.string().trim().email('Valid email is required').transform((v) => v.toLowerCase()),
  password: z.string().min(1, 'Password is required'),
});

// Helper to sign a JWT containing the safe user claims needed by auth middleware.
function signToken(user) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is missing. Set it in backend/.env or environment variables.');
  }

  return jwt.sign(
    {
      sub: user.id,
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
}

// POST /api/auth/signup
// Creates a new user account. Grants 'admin' role when email matches ADMIN_EMAIL, otherwise 'fan'.
router.post('/signup', async (req, res, next) => {
  try {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const { email, password, name } = parsed.data;

    // Compare emails case-insensitively to determine whether this signup is the admin.
    const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const role = adminEmail && email === adminEmail ? 'admin' : 'fan';

    // Hash the password with a salt factor of 10 before storing.
    const passwordHash = await bcrypt.hash(password, 10);

    // Return only public user fields (never expose password_hash).
    const result = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, name, role, created_at`,
      [email, passwordHash, name, role]
    );

    const user = result.rows[0];
    const token = signToken(user);

    return res.status(201).json({ token, user });
  } catch (err) {
    // PostgreSQL error code 23505 = unique_violation (email already registered).
    if (err.code === '23505') {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    return next(err);
  }
});

// POST /api/auth/login
// Verifies credentials and returns { token, user }.
router.post('/login', async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const { email, password } = parsed.data;

    const result = await pool.query(
      `SELECT id, email, password_hash, name, role, created_at
       FROM users
       WHERE email = $1`,
      [email]
    );

    const row = result.rows[0];
    if (!row) {
      // Use a generic message so attackers cannot enumerate registered emails.
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const passwordMatches = await bcrypt.compare(password, row.password_hash);
    if (!passwordMatches) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Strip password_hash before returning the user object or signing the JWT.
    const user = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
      created_at: row.created_at,
    };
    const token = signToken(user);

    return res.json({ token, user });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
