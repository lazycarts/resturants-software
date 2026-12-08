const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');

async function startTestServer() {
  const { app, db } = createApp({ dbPath: ':memory:', authSecret: 'test-secret' });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, db, baseUrl };
}

async function req(baseUrl, path, { method = 'GET', body, cookie } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, data: json };
}

async function login(baseUrl, role, pin) {
  const res = await req(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { role, pin }
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return setCookie
    .filter(Boolean)
    .map((c) => c.split(';')[0])
    .join('; ');
}

test('KFC two-branch QR ordering flow and rules', async () => {
  const { server, db, baseUrl } = await startTestServer();

  try {
    // 1. Auth protection on staff & owner routes
    const unauthStaff = await req(baseUrl, '/api/staff/bootstrap');
    assert.equal(unauthStaff.status, 401);
    const unauthOwner = await req(baseUrl, '/api/owner/bootstrap');
    assert.equal(unauthOwner.status, 401);

    // 2. Owner login — fresh start is seeded with the real KFC setup:
    // 2 Faisalabad branches, the full KFC menu, 6 tables per branch
    const ownerCookie = await login(baseUrl, 'owner', '4321');
    const ownerBoot = await req(baseUrl, '/api/owner/bootstrap', { cookie: ownerCookie });
    assert.equal(ownerBoot.status, 200);
    assert.equal(ownerBoot.data.settings.restaurantName, 'KFC');
    assert.equal(ownerBoot.data.branches.length, 2);
    assert.equal(ownerBoot.data.branches[0].name, 'KFC Kohinoor');
    assert.equal(ownerBoot.data.branches[1].name, 'KFC D Ground');
    assert.equal(ownerBoot.data.menuItems.length, 45);
    assert.equal(ownerBoot.data.tables.length, 12);
    const branch1 = ownerBoot.data.branches[0];
    const branch2 = ownerBoot.data.branches[1];

    // A table needs a branch; the same number can exist in both branches
    const noBranchTable = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { number: 9 }
    });
    assert.equal(noBranchTable.status, 400);

    // Owner creates extra tables (Phase 1 QR/Menu verification)
    const table1Res = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { branchId: branch1.id, number: 7 }
    });
    assert.equal(table1Res.status, 201);
    const table2Res = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { branchId: branch2.id, number: 7 }
    });
    assert.equal(table2Res.status, 201);
    const dupSameBranch = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { branchId: branch1.id, number: 7 }
    });
    assert.equal(dupSameBranch.status, 409);
    const table1 = table1Res.data.table;
    const table2 = table2Res.data.table;
    assert.equal(table1.number, 7);
    assert.equal(table1.branchId, branch1.id);
    assert.equal(table2.number, 7);
    assert.equal(table2.branchId, branch2.id);

    const item1Res = await req(baseUrl, '/api/owner/menu', {
      method: 'POST',
      cookie: ownerCookie,
      body: { category: 'Mains', name: 'Chicken Biryani', description: 'Aromatic basmati rice with tender spiced chicken & raita', price: 650 }
    });
    assert.equal(item1Res.status, 201);
    const item2Res = await req(baseUrl, '/api/owner/menu', {
      method: 'POST',
      cookie: ownerCookie,
      body: { category: 'Starters', name: 'Crispy Chicken Wings', description: '6 pcs spiced wings with garlic mayo dip', price: 550 }
    });
    assert.equal(item2Res.status, 201);

    // QR SVG generation for Table 1
    const qrRes = await req(baseUrl, `/api/owner/tables/${table1.id}/qr.svg`, { cookie: ownerCookie });
    assert.equal(qrRes.status, 200);
    assert.match(qrRes.data, /<svg/);

    // Scanning two different QR tokens resolves to two distinct table numbers
    const cust1Boot = await req(baseUrl, `/api/customer/bootstrap?token=${table1.qrToken}&sessionId=phone-1`);
    const cust2Boot = await req(baseUrl, `/api/customer/bootstrap?token=${table2.qrToken}&sessionId=phone-2`);
    assert.equal(cust1Boot.data.table.number, 7);
    assert.equal(cust1Boot.data.branch.name, 'KFC Kohinoor');
    assert.equal(cust2Boot.data.table.number, 7);
    assert.equal(cust2Boot.data.branch.name, 'KFC D Ground');

    // Owner marks an item sold out -> customer cannot order it
    const firstItem = cust1Boot.data.menuItems[0];
    const soldOutItem = cust1Boot.data.menuItems[1];
    await req(baseUrl, `/api/owner/menu/${soldOutItem.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { isAvailable: false }
    });
    const badOrder = await req(baseUrl, '/api/customer/orders', {
      method: 'POST',
      body: {
        tableToken: table1.qrToken,
        clientSessionId: 'phone-1',
        idempotencyKey: 'idem-sold-out',
        items: [{ menuItemId: soldOutItem.id, quantity: 1 }]
      }
    });
    assert.equal(badOrder.status, 400);
    assert.equal(badOrder.data.code, 'ITEM_SOLD_OUT');

    // 3. Phase 2: Live SSE + double-tap order deduplication + independent per-order timers
    const staffCookie = await login(baseUrl, 'staff', '1234');
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events/staff`, {
      headers: { Cookie: staffCookie },
      signal: sseController.signal
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    async function readSseUntil(substring) {
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(substring)) return buffer;
      }
      return buffer;
    }

    const order1Res = await req(baseUrl, '/api/customer/orders', {
      method: 'POST',
      body: {
        tableToken: table1.qrToken,
        clientSessionId: 'phone-1',
        idempotencyKey: 'idem-order-1',
        items: [{ menuItemId: firstItem.id, quantity: 2 }],
        notes: 'Extra crispy'
      }
    });
    assert.equal(order1Res.status, 201);
    assert.equal(order1Res.data.deduplicated, false);
    const order1 = order1Res.data.order;

    // Verify staff received live SSE order:created event
    const sseChunk = await readSseUntil('order:created');
    assert.match(sseChunk, new RegExp(order1.orderNumber));

    // Double-tap with same idempotencyKey does NOT create a duplicate order
    const dupOrderRes = await req(baseUrl, '/api/customer/orders', {
      method: 'POST',
      body: {
        tableToken: table1.qrToken,
        clientSessionId: 'phone-1',
        idempotencyKey: 'idem-order-1',
        items: [{ menuItemId: firstItem.id, quantity: 2 }]
      }
    });
    assert.equal(dupOrderRes.status, 200);
    assert.equal(dupOrderRes.data.deduplicated, true);
    assert.equal(dupOrderRes.data.order.id, order1.id);

    // Second order from same table has its own independent createdAt timer
    const order2Res = await req(baseUrl, '/api/customer/orders', {
      method: 'POST',
      body: {
        tableToken: table1.qrToken,
        clientSessionId: 'phone-1',
        idempotencyKey: 'idem-order-2',
        items: [{ menuItemId: firstItem.id, quantity: 1 }]
      }
    });
    assert.equal(order2Res.status, 201);
    const order2 = order2Res.data.order;
    assert.notEqual(order2.id, order1.id);
    assert.ok(order2.createdAt >= order1.createdAt);

    // Enforce New -> Preparing -> Ready -> Served flow
    const skipStep = await req(baseUrl, `/api/staff/orders/${order1.id}/status`, {
      method: 'POST',
      cookie: staffCookie,
      body: { status: 'Served' }
    });
    assert.equal(skipStep.status, 409);

    const prepRes = await req(baseUrl, `/api/staff/orders/${order1.id}/status`, {
      method: 'POST',
      cookie: staffCookie,
      body: { status: 'Preparing' }
    });
    assert.equal(prepRes.status, 200);
    assert.equal(prepRes.data.order.status, 'Preparing');
    assert.ok(prepRes.data.order.preparingAt);

    // 4. Phase 3: Waiter bell double-tap protection + 30-min beep ack
    const bell1 = await req(baseUrl, '/api/customer/waiter-call', {
      method: 'POST',
      body: { tableToken: table2.qrToken, clientSessionId: 'phone-2' }
    });
    assert.equal(bell1.status, 201);
    assert.equal(bell1.data.alreadyPending, false);

    // Second tap while pending does NOT create duplicate call
    const bell2 = await req(baseUrl, '/api/customer/waiter-call', {
      method: 'POST',
      body: { tableToken: table2.qrToken, clientSessionId: 'phone-2' }
    });
    assert.equal(bell2.status, 200);
    assert.equal(bell2.data.alreadyPending, true);
    assert.equal(bell2.data.call.id, bell1.data.call.id);

    // Staff handles call -> customer can press bell again
    const handleRes = await req(baseUrl, `/api/staff/waiter-calls/${bell1.data.call.id}/handle`, {
      method: 'POST',
      cookie: staffCookie
    });
    assert.equal(handleRes.status, 200);
    assert.equal(handleRes.data.call.status, 'handled');

    const bell3 = await req(baseUrl, '/api/customer/waiter-call', {
      method: 'POST',
      body: { tableToken: table2.qrToken, clientSessionId: 'phone-2' }
    });
    assert.equal(bell3.status, 201);
    assert.equal(bell3.data.alreadyPending, false);
    assert.notEqual(bell3.data.call.id, bell1.data.call.id);

    // Branch scoping: orders are on Kohinoor (branch 1), the waiter call
    // is on D Ground (branch 2) — each branch sees only its own
    const staffB1 = await req(baseUrl, '/api/staff/bootstrap?branch=1', { cookie: staffCookie });
    assert.ok(staffB1.data.orders.some((o) => o.id === order2.id));
    assert.equal(staffB1.data.waiterCalls.length, 0);
    const staffB2 = await req(baseUrl, '/api/staff/bootstrap?branch=2', { cookie: staffCookie });
    assert.ok(!staffB2.data.orders.some((o) => o.id === order2.id));
    assert.equal(staffB2.data.waiterCalls.length, 1);

    // Simulate order1 being 31 minutes old -> acknowledge beep keeps it unserved
    const thirtyOneMinsAgo = Date.now() - 31 * 60 * 1000;
    db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(thirtyOneMinsAgo, order1.id);
    const ackRes = await req(baseUrl, `/api/staff/orders/${order1.id}/ack-beep`, {
      method: 'POST',
      cookie: staffCookie
    });
    assert.equal(ackRes.status, 200);
    assert.ok(ackRes.data.order.beepAcknowledgedAt);
    assert.equal(ackRes.data.order.servedAt, null);

    // 5. Phase 4: Ready -> Served stops timer, unlocks review, visible to Owner
    const earlyReview = await req(baseUrl, '/api/customer/reviews', {
      method: 'POST',
      body: { orderId: order1.id, clientSessionId: 'phone-1', rating: 5, comment: 'Too early' }
    });
    assert.equal(earlyReview.status, 409);

    await req(baseUrl, `/api/staff/orders/${order1.id}/status`, {
      method: 'POST',
      cookie: staffCookie,
      body: { status: 'Ready' }
    });
    const servedRes = await req(baseUrl, `/api/staff/orders/${order1.id}/status`, {
      method: 'POST',
      cookie: staffCookie,
      body: { status: 'Served' }
    });
    assert.equal(servedRes.status, 200);
    assert.equal(servedRes.data.order.status, 'Served');
    assert.ok(servedRes.data.order.servedAt);

    // Customer submits 1-5 star review
    const reviewRes = await req(baseUrl, '/api/customer/reviews', {
      method: 'POST',
      body: {
        orderId: order1.id,
        clientSessionId: 'phone-1',
        rating: 4,
        comment: 'Crispy Box was great, slight delay'
      }
    });
    assert.equal(reviewRes.status, 201);
    assert.equal(reviewRes.data.review.rating, 4);

    // Owner sees completed order + review
    const ownerAfter = await req(baseUrl, '/api/owner/bootstrap', { cookie: ownerCookie });
    assert.equal(ownerAfter.data.completedOrders.length, 1);
    assert.equal(ownerAfter.data.completedOrders[0].review.rating, 4);
    assert.equal(ownerAfter.data.completedOrders[0].review.comment, 'Crispy Box was great, slight delay');

    // Item sales report: only Served orders count (order1: 2x Crispy Box @750;
    // order2 is still New, so it is NOT counted). firstItem is the seeded
    // KFC menu's first item (Boxes & Deals, Crispy Box).
    assert.equal(ownerAfter.data.itemSales.length, 1);
    assert.equal(ownerAfter.data.itemSales[0].name, 'Crispy Box');
    assert.equal(ownerAfter.data.itemSales[0].quantitySold, 2);
    assert.equal(ownerAfter.data.itemSales[0].revenue, 1500);

    // Per-branch sales: the served order belongs to Kohinoor (branch 1)
    const salesB1 = await req(baseUrl, '/api/owner/bootstrap?branch=1', { cookie: ownerCookie });
    assert.equal(salesB1.data.itemSales.length, 1);
    assert.equal(salesB1.data.itemSales[0].revenue, 1500);
    const salesB2 = await req(baseUrl, '/api/owner/bootstrap?branch=2', { cookie: ownerCookie });
    assert.equal(salesB2.data.itemSales.length, 0);

    // Healthcheck & trust-proxy HTTPS QR URL check
    const healthRes = await req(baseUrl, '/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.ok, true);

    const proxyRes = await fetch(`${baseUrl}/api/pilot/overview`, {
      headers: { 'x-forwarded-proto': 'https' }
    });
    const proxyJson = await proxyRes.json();
    assert.ok(proxyJson.baseUrl.startsWith('https://'));
    assert.equal(proxyJson.branches.length, 2);
    assert.equal(proxyJson.branches[0].name, 'KFC Kohinoor');
    assert.equal(proxyJson.branches[1].tables.length, 7);

    // BUG-1: a review without a session must be rejected, not saved
    const noSessionReview = await req(baseUrl, '/api/customer/reviews', {
      method: 'POST',
      body: { orderId: order1.id, rating: 5 }
    });
    assert.equal(noSessionReview.status, 400);

    // BUG-12: over-long note / comment are rejected
    const longNoteOrder = await req(baseUrl, '/api/customer/orders', {
      method: 'POST',
      body: {
        tableToken: table1.qrToken,
        clientSessionId: 'phone-1',
        idempotencyKey: 'idem-long-note',
        items: [{ menuItemId: firstItem.id, quantity: 1 }],
        notes: 'x'.repeat(501)
      }
    });
    assert.equal(longNoteOrder.status, 400);
    const longCommentReview = await req(baseUrl, '/api/customer/reviews', {
      method: 'POST',
      body: { orderId: order1.id, clientSessionId: 'phone-1', rating: 5, comment: 'x'.repeat(501) }
    });
    assert.equal(longCommentReview.status, 400);

    // BUG-2: a malformed cookie must not crash auth endpoints
    const badCookie = await req(baseUrl, '/api/auth/status', { cookie: 'foo=%' });
    assert.equal(badCookie.status, 200);
    assert.equal(badCookie.data.isStaff, false);
    const badAuthCookie = await req(baseUrl, '/api/auth/status', { cookie: 'qr_staff_auth=%' });
    assert.equal(badAuthCookie.status, 200);
    assert.equal(badAuthCookie.data.isStaff, false);

    // BUG-11: baseUrl must be a valid http(s) URL
    const badBase = await req(baseUrl, '/api/owner/settings', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { baseUrl: 'not a url' }
    });
    assert.equal(badBase.status, 400);
    const jsBase = await req(baseUrl, '/api/owner/settings', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { baseUrl: 'javascript:alert(1)' }
    });
    assert.equal(jsBase.status, 400);

    // Branch CRUD: owner can add and rename a branch
    const newBranch = await req(baseUrl, '/api/owner/branches', {
      method: 'POST',
      cookie: ownerCookie,
      body: { name: 'KFC Canal Road', city: 'Faisalabad', address: 'Canal Road' }
    });
    assert.equal(newBranch.status, 201);
    assert.equal(newBranch.data.branch.name, 'KFC Canal Road');
    const renameBranch = await req(baseUrl, `/api/owner/branches/${newBranch.data.branch.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { name: 'KFC Eden Valley' }
    });
    assert.equal(renameBranch.status, 200);
    assert.equal(renameBranch.data.branch.name, 'KFC Eden Valley');
    const badBranch = await req(baseUrl, '/api/owner/branches', {
      method: 'POST',
      cookie: ownerCookie,
      body: { name: '   ' }
    });
    assert.equal(badBranch.status, 400);

    // REGRESSION (strict test, KFC rebuild): the Reviews branch filter
    // must NOT filter the Tables tab — owner always sees all tables
    const tablesFiltered = await req(baseUrl, '/api/owner/bootstrap?branch=1', { cookie: ownerCookie });
    assert.equal(tablesFiltered.data.tables.length, 14);

    // BUG-4: logout revokes the token; a PIN change revokes old tokens
    const staffCookie2 = await login(baseUrl, 'staff', '1234');
    await req(baseUrl, '/api/auth/logout', { method: 'POST', cookie: staffCookie2 });
    const reusedAfterLogout = await req(baseUrl, '/api/staff/bootstrap', { cookie: staffCookie2 });
    assert.equal(reusedAfterLogout.status, 401);

    const pinChangeRes = await req(baseUrl, '/api/owner/settings', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { staffPin: '9999' }
    });
    assert.equal(pinChangeRes.status, 200);
    const freshOwnerCookie = (pinChangeRes.headers.getSetCookie
      ? pinChangeRes.headers.getSetCookie()
      : [pinChangeRes.headers.get('set-cookie')]
    )
      .filter(Boolean)
      .map((c) => c.split(';')[0])
      .join('; ');
    assert.ok(freshOwnerCookie.includes('qr_owner_auth'));
    const staleStaff = await req(baseUrl, '/api/staff/bootstrap', { cookie: staffCookie2 });
    assert.equal(staleStaff.status, 401);
    const staff9999Cookie = await login(baseUrl, 'staff', '9999');
    const staffBoot9999 = await req(baseUrl, '/api/staff/bootstrap', { cookie: staff9999Cookie });
    assert.equal(staffBoot9999.status, 200);
    const restoreRes = await req(baseUrl, '/api/owner/settings', {
      method: 'PUT',
      cookie: freshOwnerCookie,
      body: { staffPin: '1234' }
    });
    assert.equal(restoreRes.status, 200);

    // BUG-3: 5 wrong PINs, then lockout (runs last — it blocks the IP)
    for (let i = 0; i < 5; i++) {
      const wrong = await req(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { role: 'staff', pin: '0000' }
      });
      assert.equal(wrong.status, 401);
    }
    const locked = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { role: 'staff', pin: '1234' }
    });
    assert.equal(locked.status, 429);

    sseController.abort();
    await reader.cancel().catch(() => {});
  } finally {
    server.closeAllConnections?.();
    server.close();
    db.close();
  }
});

// Migration: a database created before branches existed (old schema with
// global UNIQUE(number) on tables, name 'Zaiqa House') must boot without
// crashing, rebrand to KFC, and give both branches their starter tables.
test('Migration: pre-branch database boots, rebrands and tops up tables', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kfc-mig-'));
  const dbPath = path.join(dir, 'restaurant.db');
  const old = new DatabaseSync(dbPath);
  old.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number INTEGER UNIQUE NOT NULL,
      label TEXT NOT NULL,
      qr_token TEXT UNIQUE NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE menu_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', price INTEGER NOT NULL,
      is_available INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, order_number TEXT UNIQUE NOT NULL,
      table_id INTEGER NOT NULL REFERENCES tables(id), table_number INTEGER NOT NULL,
      client_session_id TEXT NOT NULL, idempotency_key TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'New', total_amount INTEGER NOT NULL,
      notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
      preparing_at INTEGER, ready_at INTEGER, served_at INTEGER, beep_acknowledged_at INTEGER
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      menu_item_id INTEGER NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL, quantity INTEGER NOT NULL
    );
    CREATE TABLE waiter_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, table_id INTEGER NOT NULL REFERENCES tables(id),
      table_number INTEGER NOT NULL, client_session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, handled_at INTEGER
    );
    CREATE TABLE reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      table_number INTEGER NOT NULL, rating INTEGER NOT NULL, comment TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    INSERT INTO settings VALUES ('restaurant_name', 'Zaiqa House'), ('currency', 'Rs.'), ('sla_minutes', '30'), ('staff_pin', '1234'), ('owner_pin', '4321'), ('base_url', '');
    INSERT INTO tables (number, label, qr_token, created_at) VALUES (1, 'Table 1', 't1-old111', 1700000000000), (2, 'Table 2', 't2-old222', 1700000000000);
    INSERT INTO menu_items (category, name, price, created_at) VALUES ('Mains', 'Chicken Biryani', 650, 1700000000000);
    INSERT INTO orders (order_number, table_id, table_number, client_session_id, idempotency_key, status, total_amount, created_at)
      VALUES ('#101', 1, 1, 'phone-old', 'idem-old', 'Served', 650, 1700000000000);
  `);
  old.close();

  // Boot the app against the OLD database file (not a fresh :memory: DB)
  const { app, db } = createApp({ dbPath, authSecret: 'test-secret' });
  const server = await new Promise((resolve) => {
    const sv = app.listen(0, '127.0.0.1', () => resolve(sv));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Boot did not crash; name rebranded; old tables kept on Kohinoor,
    // both branches topped up to 6 tables; old menu preserved
    const pilot = await req(baseUrl, '/api/pilot/overview');
    assert.equal(pilot.status, 200);
    assert.equal(pilot.data.settings.restaurantName, 'KFC');
    assert.equal(pilot.data.branches.length, 2);
    assert.deepEqual(pilot.data.branches[0].tables.map((t) => t.number).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(pilot.data.branches[1].tables.map((t) => t.number).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
    assert.equal(pilot.data.branches[0].tables[0].qrToken, 't1-old111');
    assert.equal(pilot.data.tables.length, 12);

    // Same table number in the other branch now works (was 500 before)
    const ownerCookie = await login(baseUrl, 'owner', '4321');
    const dup = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { branchId: 2, number: 1 }
    });
    // number 1 already exists on branch 2 after top-up -> 409 (clean), not 500
    assert.equal(dup.status, 409);
    const ok = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { branchId: 2, number: 7 }
    });
    assert.equal(ok.status, 201);
  } finally {
    server.closeAllConnections?.();
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
