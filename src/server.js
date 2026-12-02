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
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function createApp(options = {}) {
  const db = createDatabase(options.dbPath);
  const service = new RestaurantService(db);
  const hub = new RealtimeHub();
  const authSecret =
    options.authSecret || process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');

  function signToken(role) {
    const payload = Buffer.from(JSON.stringify({ role, iat: Date.now() })).toString('base64url');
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
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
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
    res.json({
      settings: publicSettings(),
      baseUrl,
      lanUrls: getLanAddresses(port),
      tables: tables.map((t) => ({
        ...t,
        menuUrl: `${baseUrl}/m/${t.qrToken}`
      }))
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

    if (role === 'owner') {
      if (cleanPin !== settings.ownerPin) {
        return res.status(401).json({ error: 'Invalid owner PIN' });
      }
      const token = signToken('owner');
      res.cookie('qr_owner_auth', token, { httpOnly: true, sameSite: 'lax', path: '/' });
      res.cookie('qr_staff_auth', signToken('staff'), { httpOnly: true, sameSite: 'lax', path: '/' });
      return res.json({ ok: true, role: 'owner', token });
    }

    if (role === 'staff') {
      if (cleanPin !== settings.staffPin && cleanPin !== settings.ownerPin) {
        return res.status(401).json({ error: 'Invalid staff PIN' });
      }
      const token = signToken('staff');
      res.cookie('qr_staff_auth', token, { httpOnly: true, sameSite: 'lax', path: '/' });
      return res.json({ ok: true, role: 'staff', token });
    }

    return res.status(400).json({ error: 'Invalid role' });
  });

  app.post('/api/auth/logout', (req, res) => {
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
  app.get('/api/staff/bootstrap', requireRole('staff'), (_req, res) => {
    res.json({
      settings: publicSettings(),
      orders: service.listStaffOrders({ includeServed: false }),
      recentServed: service.listCompletedOrdersWithReviews().slice(0, 15),
      waiterCalls: service.listPendingWaiterCalls(),
      serverTime: Date.now()
    });
  });

  app.post('/api/staff/orders/:id/status', requireRole('staff'), (req, res) => {
    const { status } = req.body || {};
    const order = service.advanceOrderStatus(req.params.id, status);
    hub.broadcast('order:updated', {
      tableId: order.tableId,
      order
    });
    res.json({ order });
  });

  app.post('/api/staff/orders/:id/ack-beep', requireRole('staff'), (req, res) => {
    const order = service.acknowledgeBeep(req.params.id);
    hub.broadcast('order:updated', {
      tableId: order.tableId,
      order
    });
    res.json({ order });
  });

  app.post('/api/staff/waiter-calls/:id/handle', requireRole('staff'), (req, res) => {
    const call = service.handleWaiterCall(req.params.id);
    hub.broadcast('waiter:handled', {
      tableId: call.tableId,
      call
    });
    res.json({ call });
  });

  app.get('/api/events/staff', requireRole('staff'), (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ role: 'staff' })}\n\n`);
    hub.addClient(res, { role: 'staff' });
  });

  // --- Owner APIs ---
  app.get('/api/owner/bootstrap', requireRole('owner'), (req, res) => {
    const port = req.socket.localPort || 3000;
    const baseUrl = resolveBaseUrl(req);
    const tables = service.listTables().map((t) => ({
      ...t,
      menuUrl: `${baseUrl}/m/${t.qrToken}`
    }));
    res.json({
      settings: service.getSettings(),
      baseUrl,
      lanUrls: getLanAddresses(port),
      tables,
      menuItems: service.listMenuItems({ includeUnavailable: true }),
      completedOrders: service.listCompletedOrdersWithReviews()
    });
  });

  app.put('/api/owner/settings', requireRole('owner'), (req, res) => {
    const settings = service.updateSettings(req.body || {});
    hub.broadcast('settings:updated', { settings: publicSettings() });
    res.json({ settings });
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
    console.log(`Restaurant QR Ordering server running at http://localhost:${port}`);
    const lan = getLanAddresses(port);
    if (lan.length > 0) {
      console.log(`LAN URLs (for phones/tablets on Wi-Fi): ${lan.join(', ')}`);
    }
  });
}

module.exports = { createApp };
