# KFC QR Ordering — Faisalabad (Kohinoor & D Ground)

Table-wise QR ordering web app for KFC's two Faisalabad branches, with a live Kitchen & Waiter Dashboard, 30-minute SLA late alerts, waiter bell notifications, and Owner Panel.

## Features

- **Customer Mobile Menu (`/m/:token`)**: No app or account needed. Displays branch name + table number, the real KFC menu (45 items, official Nov 2026 prices in Rs.), sold-out states, cart with kitchen notes, double-tap order & waiter-bell protection, live order tracking, and 1–5 star reviews on completion.
- **Staff Dashboard (`/staff`)**: Branch picker (Kohinoor / D Ground / All Branches). Live SSE updates grouped by table with independent per-order timers (`New → Preparing → Ready → Served`), waiter call notifications (`Handled`), red card & Web Audio beep after 30 minutes, and beep acknowledgement. Default Staff PIN: `1234`.
- **Owner Panel (`/owner`)**: Manage the KFC menu & prices, toggle sold-out items, manage branches (rename/add) and tables per branch & print QR codes, configure settings, view completed order durations & reviews, and see per-item sales (Served orders only) overall or per branch. Default Owner PIN: `4321`.

On a fresh database the app seeds the real setup automatically: the two Faisalabad branches (KFC Kohinoor — Kohinoor One, Jaranwala Road; KFC D Ground — D Ground, Peoples Colony), the full 45-item KFC menu, and 6 tables per branch. Everything is editable in the Owner Panel.

## Quick Start (Local)

Requires **Node.js 22.13+** (recommended **Node 24**, using built-in `node:sqlite`).

```bash
npm install
npm start
```

Open `http://localhost:3000`. Fresh start comes pre-loaded with the two KFC Faisalabad branches, the full KFC menu and 6 tables per branch — scan any table QR from the Pilot Hub to try it, or log in to the Owner Panel (PIN `4321`) to edit branches, menu or tables.

## Hosting Directly from GitHub

> **Note:** GitHub Pages only supports static HTML/CSS/JS sites and cannot run a Node.js + SQLite backend. Connect this GitHub repo directly to any Node/Docker host below:

### Option 1: Render (Free Tier Ready via `render.yaml`)
1. Go to [Render](https://render.com) → **New +** → **Blueprint** (or **Web Service**).
2. Connect `lazycarts/resturants-software`.
3. Render automatically reads `render.yaml` (Node `24.15.0`, `npm install`, `npm start`, `/health`).

### Option 2: Railway / Koyeb / Fly.io (Dockerfile / Node 24)
- Connect `lazycarts/resturants-software` directly; `Dockerfile` (`node:24-alpine`) and `package.json` (`engines.node >= 22.13.0`) are already configured.
- Optional env vars: `AUTH_SECRET` (random secret for persistent staff/owner login cookies) and `DB_PATH` (if mounting a persistent volume, e.g. `/var/data/restaurant.db`).

### Option 3: Vercel (Demo only)
- The repo already has `api/index.js` + `vercel.json` so the Express app runs as a serverless function.
- Set Node.js Version to 22.x and env vars: `DB_PATH=/tmp/restaurant.db` and `AUTH_SECRET` (any random string).
- Data does NOT persist on Vercel (fresh database per instance) — use Render for the real pilot.

## Tests

```bash
npm test
```
