// Simple liveness/health check route used by hosting platforms and smoke tests.
// Mounted at /api/health in src/index.js.

const express = require('express');

const router = express.Router();

// GET /api/health -> { "status": "ok" }
router.get('/', (req, res) => {
  res.json({ status: 'ok' });
});

module.exports = router;
