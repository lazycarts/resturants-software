# Restaurant QR Ordering Software

Table-wise QR ordering web app with live Kitchen & Waiter Dashboard, 30-minute SLA late alerts, waiter bell notifications, and Owner Panel.

## Features

- **Customer Mobile Menu (`/m/:token`)**: No app or account needed. Displays table number, menu categories, sold-out states, cart with kitchen notes, double-tap order & waiter-bell protection, live order tracking, and 1–5 star reviews on completion.
- **Staff Dashboard (`/staff`)**: Live SSE updates grouped by table with independent per-order timers (`New → Preparing → Ready → Served`), waiter call notifications (`Handled`), red card & Web Audio beep after 30 minutes, and beep acknowledgement. Default Staff PIN: `1234`.
- **Owner Panel (`/owner`)**: Manage menu items & prices, toggle sold-out items, manage tables & print QR codes, configure settings, and view completed order durations & reviews. Default Owner PIN: `4321`.

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:3000` for the 2-Table Pilot Hub.

## Tests

```bash
npm test
```
