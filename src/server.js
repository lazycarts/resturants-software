const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const express = require('express');
const QRCode = require('qrcode');
const { createDatabase } = require('./db');
const { RestaurantService, AppError } = require('./services');
const { RealtimeHub } = require('./realtime');

function getLanAddresses(port) {
  const interfaces = os.networkInterfaces();
  const urls = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return urls;
}

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v; // a malformed cookie must never crash auth
      }
    }
  }
  return out;
}

function createApp(options = {}) {
  const db = createDatabase(options.dbPath);
  const service = new RestaurantService(db);
  const hub = new RealtimeHub();
  // Revoked auth tokens (logout) and failed-login counters (rate limiting).
  // In-memory only: they reset on restart, and tokens also expire in 12h.
  const revokedTokens = new Set();
  const loginAttempts = new Map();
  const LOGIN_MAX_ATTEMPTS = 5;
  const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
  const authSecret =
    options.authSecret || process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');

  // Tokens live 12h and carry the auth epoch: changing a PIN bumps the
  // epoch and revokes every token issued before it.
  function signToken(role) {
    const payload = Buffer.from(
      JSON.stringify({
        role,
        iat: Date.now(),
        exp: Date.now() + 12 * 60 * 60 * 1000,
        epoch: service.getAuthEpoch()
      })
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', authSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = crypto.createHmac('sha256', authSecret).update(payload).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    if (revokedTokens.has(token)) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data || typeof data.exp !== 'number' || Date.now() > data.exp) {
        revokedTokens.delete(token);
        return null;
      }
      if (data.epoch !== service.getAuthEpoch()) return null;
      return data;
    } catch {
      return null;
    }
  }

  function getAuth(req) {
    const cookies = parseCookies(req.headers.cookie);
    const staffToken = req.headers['x-staff-token'] || cookies.qr_staff_auth;
    const ownerToken = req.headers['x-owner-token'] || cookies.qr_owner_auth;
    const ownerData = verifyToken(ownerToken);
    const staffData = verifyToken(staffToken);
    const isOwner = ownerData?.role === 'owner';
    const isStaff = isOwner || staffData?.role === 'staff';
    return { isStaff, isOwner };
  }

  function requireRole(role) {
    return (req, res, next) => {
      const auth = getAuth(req);
      if (role === 'owner' && !auth.isOwner) {
        return res.status(401).json({ error: 'Owner authentication required', code: 'UNAUTHORIZED' });
      }
      if (role === 'staff' && !auth.isStaff) {
        return res.status(401).json({ error: 'Staff authentication required', code: 'UNAUTHORIZED' });
      }
      return next();
    };
  }

  function resolveBaseUrl(req) {
    const settings = service.getSettings();
    if (settings.baseUrl) {
      return settings.baseUrl.replace(/\/+$/, '');
    }
    const host = req.get('host');
    return `${req.protocol}://${host}`;
  }

  function publicSettings() {
    const s = service.getSettings();
    return {
      restaurantName: s.restaurantName,
      currency: s.currency,
      slaMinutes: s.slaMinutes
    };
  }

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  const publicDir = path.join(__dirname, '..', 'public');
  app.use('/assets', express.static(path.join(publicDir, 'assets')));

  // --- Page routes ---
  app.get('/', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));
  app.get('/m/:token', (_req, res) => res.sendFile(path.join(publicDir, 'menu.html')));
  app.get('/menu', (_req, res) => res.sendFile(path.join(publicDir, 'menu.html')));
  app.get('/staff', (_req, res) => res.sendFile(path.join(publicDir, 'staff.html')));
  app.get('/owner', (_req, res) => res.sendFile(path.join(publicDir, 'owner.html')));

  // --- Public / Pilot info ---
  app.get('/api/pilot/overview', (req, res) => {
    const tables = service.listTables({ activeOnly: true });
    const baseUrl = resolveBaseUrl(req);
    const port = req.socket.localPort || 3000;
    const tablesWithUrl = tables.map((t) => ({
      ...t,
      menuUrl: `${baseUrl}/m/${t.qrToken}`
    }));
    const branches = service.listBranches({ activeOnly: true }).map((b) => ({
      ...b,
      tables: tablesWithUrl.filter((t) => t.branchId === b.id)
    }));
    res.json({
      settings: publicSettings(),
      baseUrl,
      lanUrls: getLanAddresses(port),
      tables: tablesWithUrl,
      branches
    });
  });

  // --- Auth ---
  app.get('/api/auth/status', (req, res) => {
    res.json(getAuth(req));
  });

  app.post('/api/auth/login', (req, res) => {
    const { role, pin } = req.body || {};
    const settings = service.getSettings();
    const cleanPin = String(pin || '').trim();
    const ip = req.ip || 'unknown';
    // Secure only on HTTPS so local http:// testing keeps working.
    const cookieOpts = { httpOnly: true, sameSite: 'lax', path: '/', secure: req.secure };

    const attempt = loginAttempts.get(ip);
    if (attempt && attempt.blockedUntil && Date.now() < attempt.blockedUntil) {
      return res.status(429).json({
        error: 'Too many failed login attempts. Try again in 15 minutes.',
        code: 'RATE_LIMITED'
      });
    }

    function failedLogin() {
      const rec = loginAttempts.get(ip) || { count: 0, blockedUntil: 0 };
      rec.count += 1;
      if (rec.count >= LOGIN_MAX_ATTEMPTS) {
        rec.blockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
        rec.count = 0;
      }
      loginAttempts.set(ip, rec);
    }

    if (role === 'owner') {
      if (cleanPin !== settings.ownerPin) {
        failedLogin();
        return res.status(401).json({ error: 'Invalid owner PIN' });
      }
      loginAttempts.delete(ip);
      const token = signToken('owner');
      res.cookie('qr_owner_auth', token, cookieOpts);
      res.cookie('qr_staff_auth', signToken('staff'), cookieOpts);
      return res.json({ ok: true, role: 'owner', token });
    }

    if (role === 'staff') {
      if (cleanPin !== settings.staffPin && cleanPin !== settings.ownerPin) {
        failedLogin();
        return res.status(401).json({ error: 'Invalid staff PIN' });
      }
      loginAttempts.delete(ip);
      const token = signToken('staff');
      res.cookie('qr_staff_auth', token, cookieOpts);
      return res.json({ ok: true, role: 'staff', token });
    }

    return res.status(400).json({ error: 'Invalid role' });
  });

  app.post('/api/auth/logout', (req, res) => {
    // Revoke the presented tokens so a copied cookie stops working.
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.qr_staff_auth) revokedTokens.add(cookies.qr_staff_auth);
    if (cookies.qr_owner_auth) revokedTokens.add(cookies.qr_owner_auth);
    res.clearCookie('qr_staff_auth', { path: '/' });
    res.clearCookie('qr_owner_auth', { path: '/' });
    res.json({ ok: true });
  });

  // --- Customer APIs ---
  app.get('/api/customer/bootstrap', (req, res) => {
    const token = req.query.token;
    const sessionId = String(req.query.sessionId || '');
    const table = service.getTableByToken(token);
    if (!table) {
      return res.status(404).json({ error: 'Table QR not found or inactive' });
    }
    const menuItems = service.listMenuItems({ includeUnavailable: true });
    const orders = sessionId
      ? service.getOrdersForCustomer({ tableId: table.id, clientSessionId: sessionId })
      : [];
    const pendingCall = service.getPendingWaiterCallForTable(table.id);

    return res.json({
      settings: publicSettings(),
      table,
      branch: service.getBranchById(table.branchId),
      menuItems,
      orders,
      pendingCall
    });
  });

  app.post('/api/customer/orders', (req, res) => {
    const result = service.createOrder(req.body || {});
    if (!result.deduplicated) {
      hub.broadcast('order:created', {
        tableId: result.order.tableId,
        branchId: result.order.branchId,
        order: result.order
      });
    }
    res.status(result.deduplicated ? 200 : 201).json(result);
  });

  app.post('/api/customer/waiter-call', (req, res) => {
    const result = service.callWaiter(req.body || {});
    if (!result.alreadyPending) {
      hub.broadcast('waiter:called', {
        tableId: result.call.tableId,
        branchId: result.call.branchId,
        call: result.call
      });
    }
    res.status(result.alreadyPending ? 200 : 201).json(result);
  });

  app.post('/api/customer/reviews', (req, res) => {
    const result = service.submitReview(req.body || {});
    if (!result.alreadySubmitted) {
      const order = service.getOrderById(result.review.orderId);
      hub.broadcast('review:submitted', {
        tableId: order.tableId,
        branchId: order.branchId,
        order,
        review: result.review
      });
    }
    res.status(result.alreadySubmitted ? 200 : 201).json(result);
  });

  app.get('/api/events/customer', (req, res) => {
    const table = service.getTableByToken(req.query.token);
    if (!table) {
      return res.status(404).json({ error: 'Invalid table QR' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ tableId: table.id })}\n\n`);
    hub.addClient(res, { role: 'customer', tableId: table.id });
  });

  // --- Staff APIs ---
  app.get('/api/staff/bootstrap', requireRole('staff'), (req, res) => {
    const branchId = req.query.branch ? Number(req.query.branch) : null;
    res.json({
      settings: publicSettings(),
      branches: service.listBranches(),
      branchId,
      orders: service.listStaffOrders({ includeServed: false, branchId }),
      recentServed: service.listCompletedOrdersWithReviews(100, branchId).slice(0, 15),
      waiterCalls: service.listPendingWaiterCalls(branchId),
      serverTime: Date.now()
    });
  });

  app.post('/api/staff/orders/:id/status', requireRole('staff'), (req, res) => {
    const { status } = req.body || {};
    const order = service.advanceOrderStatus(req.params.id, status);
    hub.broadcast('order:updated', {
      tableId: order.tableId,
      branchId: order.branchId,
      order
    });
    res.json({ order });
  });

  app.post('/api/staff/orders/:id/ack-beep', requireRole('staff'), (req, res) => {
    const order = service.acknowledgeBeep(req.params.id);
    hub.broadcast('order:updated', {
      tableId: order.tableId,
      branchId: order.branchId,
      order
    });
    res.json({ order });
  });

  app.post('/api/staff/waiter-calls/:id/handle', requireRole('staff'), (req, res) => {
    const call = service.handleWaiterCall(req.params.id);
    hub.broadcast('waiter:handled', {
      tableId: call.tableId,
      branchId: call.branchId,
      call
    });
    res.json({ call });
  });

  app.get('/api/events/staff', requireRole('staff'), (req, res) => {
    const branchId = req.query.branch ? Number(req.query.branch) : null;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ role: 'staff', branchId })}\n\n`);
    hub.addClient(res, { role: 'staff', branchId });
  });

  app.get('/api/events/owner', requireRole('owner'), (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ role: 'owner' })}\n\n`);
    hub.addClient(res, { role: 'owner' });
  });

  // --- Owner APIs ---
  app.get('/api/owner/bootstrap', requireRole('owner'), (req, res) => {
    const port = req.socket.localPort || 3000;
    const baseUrl = resolveBaseUrl(req);
    const branchId = req.query.branch ? Number(req.query.branch) : null;
    // Tables are never branch-filtered: the owner manages all branches'
    // tables from one tab. Only completed orders and item sales follow
    // the Reviews branch filter.
    const tables = service.listTables().map((t) => ({
      ...t,
      menuUrl: `${baseUrl}/m/${t.qrToken}`
    }));
    res.json({
      settings: service.getSettings(),
      baseUrl,
      lanUrls: getLanAddresses(port),
      branches: service.listBranches(),
      branchId,
      tables,
      menuItems: service.listMenuItems({ includeUnavailable: true }),
      completedOrders: service.listCompletedOrdersWithReviews(100, branchId),
      itemSales: service.listItemSales(branchId)
    });
  });

  app.put('/api/owner/settings', requireRole('owner'), (req, res) => {
    const before = service.getSettings();
    const settings = service.updateSettings(req.body || {});
    // A PIN change bumped the auth epoch and revoked the caller's tokens:
    // re-issue fresh ones so the owner stays signed in.
    if (settings.staffPin !== before.staffPin || settings.ownerPin !== before.ownerPin) {
      const cookieOpts = { httpOnly: true, sameSite: 'lax', path: '/', secure: req.secure };
      res.cookie('qr_owner_auth', signToken('owner'), cookieOpts);
      res.cookie('qr_staff_auth', signToken('staff'), cookieOpts);
    }
    hub.broadcast('settings:updated', { settings: publicSettings() });
    res.json({ settings });
  });

  app.post('/api/owner/branches', requireRole('owner'), (req, res) => {
    const branch = service.createBranch(req.body || {});
    hub.broadcast('branches:updated', { branches: service.listBranches() });
    res.status(201).json({ branch });
  });

  app.patch('/api/owner/branches/:id', requireRole('owner'), (req, res) => {
    const branch = service.updateBranch(req.params.id, req.body || {});
    hub.broadcast('branches:updated', { branches: service.listBranches() });
    res.json({ branch });
  });

  app.get('/api/owner/tables/:id/qr.svg', requireRole('owner'), async (req, res, next) => {
    try {
      const table = service.getTableById(req.params.id);
      if (!table) return res.status(404).json({ error: 'Table not found' });
      const baseUrl = resolveBaseUrl(req);
      const url = `${baseUrl}/m/${table.qrToken}`;
      const svg = await QRCode.toString(url, {
        type: 'svg',
        margin: 1,
        width: 240,
        color: { dark: '#1c1917', light: '#ffffff' }
      });
      res.setHeader('Content-Type', 'image/svg+xml');
      res.send(svg);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/owner/tables', requireRole('owner'), (req, res) => {
    const table = service.createTable(req.body || {});
    const baseUrl = resolveBaseUrl(req);
    res.status(201).json({
      table: { ...table, menuUrl: `${baseUrl}/m/${table.qrToken}` }
    });
  });

  app.post('/api/owner/tables/:id/regenerate-qr', requireRole('owner'), (req, res) => {
    const table = service.regenerateTableToken(req.params.id);
    const baseUrl = resolveBaseUrl(req);
    res.json({
      table: { ...table, menuUrl: `${baseUrl}/m/${table.qrToken}` }
    });
  });

  app.patch('/api/owner/tables/:id', requireRole('owner'), (req, res) => {
    const table = service.toggleTableActive(req.params.id, Boolean(req.body?.active));
    const baseUrl = resolveBaseUrl(req);
    res.json({
      table: { ...table, menuUrl: `${baseUrl}/m/${table.qrToken}` }
    });
  });

  app.delete('/api/owner/tables/:id', requireRole('owner'), (req, res) => {
    const result = service.deleteTable(req.params.id);
    res.json(result);
  });

  app.post('/api/owner/menu', requireRole('owner'), (req, res) => {
    const item = service.createMenuItem(req.body || {});
    hub.broadcast('menu:updated', { menuItems: service.listMenuItems({ includeUnavailable: true }) });
    res.status(201).json({ item });
  });

  app.patch('/api/owner/menu/:id', requireRole('owner'), (req, res) => {
    const item = service.updateMenuItem(req.params.id, req.body || {});
    hub.broadcast('menu:updated', { menuItems: service.listMenuItems({ includeUnavailable: true }) });
    res.json({ item });
  });

  app.delete('/api/owner/menu/:id', requireRole('owner'), (req, res) => {
    const result = service.deleteMenuItem(req.params.id);
    hub.broadcast('menu:updated', { menuItems: service.listMenuItems({ includeUnavailable: true }) });
    res.json(result);
  });

  // --- Error handler ---
  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    console.error(err);
    return res.status(500).json({ error: 'Internal server error' });
  });

  return { app, db, service, hub };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const { app } = createApp();
  app.listen(port, '0.0.0.0', () => {
    console.log(`KFC QR Ordering server running at http://localhost:${port}`);
    const lan = getLanAddresses(port);
    if (lan.length > 0) {
      console.log(`LAN URLs (for phones/tablets on Wi-Fi): ${lan.join(', ')}`);
    }
  });
}

module.exports = { createApp };
