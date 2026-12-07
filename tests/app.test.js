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

test('Phase 1-4 full restaurant QR ordering flow and rules', async () => {
  const { server, db, baseUrl } = await startTestServer();

  try {
    // 1. Auth protection on staff & owner routes
    const unauthStaff = await req(baseUrl, '/api/staff/bootstrap');
    assert.equal(unauthStaff.status, 401);
    const unauthOwner = await req(baseUrl, '/api/owner/bootstrap');
    assert.equal(unauthOwner.status, 401);

    // 2. Owner login — fresh start has NO demo data
    const ownerCookie = await login(baseUrl, 'owner', '4321');
    const ownerBoot = await req(baseUrl, '/api/owner/bootstrap', { cookie: ownerCookie });
    assert.equal(ownerBoot.status, 200);
    assert.equal(ownerBoot.data.tables.length, 0);
    assert.equal(ownerBoot.data.menuItems.length, 0);

    // Owner creates real tables + menu items (Phase 1 QR/Menu verification)
    const table1Res = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { number: 1 }
    });
    assert.equal(table1Res.status, 201);
    const table2Res = await req(baseUrl, '/api/owner/tables', {
      method: 'POST',
      cookie: ownerCookie,
      body: { number: 2 }
    });
    assert.equal(table2Res.status, 201);
    const table1 = table1Res.data.table;
    const table2 = table2Res.data.table;
    assert.equal(table1.number, 1);
    assert.equal(table2.number, 2);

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
    assert.equal(cust1Boot.data.table.number, 1);
    assert.equal(cust2Boot.data.table.number, 2);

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
        comment: 'Biryani was great, slight delay'
      }
    });
    assert.equal(reviewRes.status, 201);
    assert.equal(reviewRes.data.review.rating, 4);

    // Owner sees completed order + review
    const ownerAfter = await req(baseUrl, '/api/owner/bootstrap', { cookie: ownerCookie });
    assert.equal(ownerAfter.data.completedOrders.length, 1);
    assert.equal(ownerAfter.data.completedOrders[0].review.rating, 4);
    assert.equal(ownerAfter.data.completedOrders[0].review.comment, 'Biryani was great, slight delay');

    // Item sales report: only Served orders count (order1: 2x Biryani @650;
    // order2 is still New, so it is NOT counted)
    assert.equal(ownerAfter.data.itemSales.length, 1);
    assert.equal(ownerAfter.data.itemSales[0].name, 'Chicken Biryani');
    assert.equal(ownerAfter.data.itemSales[0].quantitySold, 2);
    assert.equal(ownerAfter.data.itemSales[0].revenue, 1300);

    // Healthcheck & trust-proxy HTTPS QR URL check
    const healthRes = await req(baseUrl, '/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.ok, true);

    const proxyRes = await fetch(`${baseUrl}/api/pilot/overview`, {
      headers: { 'x-forwarded-proto': 'https' }
    });
    const proxyJson = await proxyRes.json();
    assert.ok(proxyJson.baseUrl.startsWith('https://'));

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
