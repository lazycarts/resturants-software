// Vercel serverless entrypoint: runs the Express app as a function.
// The app only listens when run directly (node src/server.js), so
// requiring it here is safe. On Vercel set DB_PATH=/tmp/restaurant.db:
// the deployment filesystem is read-only except /tmp, and data does
// not persist between instances — Vercel is a demo host for this app;
// use Render (render.yaml) for the real pilot.
const { createApp } = require('../src/server');

const { app } = createApp();

module.exports = app;
