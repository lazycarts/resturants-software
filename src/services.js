const { generateToken } = require('./db');

const VALID_TRANSITIONS = {
  New: ['Preparing'],
  Preparing: ['Ready'],
  Ready: ['Served'],
  Served: []
};

class AppError extends Error {
  constructor(status, message, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class RestaurantService {
  constructor(db) {
    this.db = db;
  }

  getSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const map = {};
    for (const row of rows) {
      map[row.key] = row.value;
    }
    return {
      restaurantName: map.restaurant_name || 'Zaiqa House',
      currency: map.currency || 'Rs.',
      slaMinutes: Number(map.sla_minutes || 30),
      staffPin: map.staff_pin || '1234',
      ownerPin: map.owner_pin || '4321',
      baseUrl: map.base_url || ''
    };
  }

  updateSettings(patch) {
    const allowed = {
      restaurantName: 'restaurant_name',
      currency: 'currency',
      slaMinutes: 'sla_minutes',
      staffPin: 'staff_pin',
      ownerPin: 'owner_pin',
      baseUrl: 'base_url'
    };
    const before = this.getSettings();
    const upsert = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    for (const [prop, dbKey] of Object.entries(allowed)) {
      if (patch[prop] !== undefined) {
        if (prop === 'baseUrl') {
          const v = String(patch[prop]).trim();
          if (v) {
            let u;
            try {
              u = new URL(v);
            } catch {
              throw new AppError(400, 'Base URL must be a valid http(s) URL');
            }
            if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
              throw new AppError(400, 'Base URL must be a valid http(s) URL');
            }
          }
          upsert.run(dbKey, v);
        } else if (prop === 'slaMinutes') {
          const mins = Number(patch[prop]);
          if (!Number.isFinite(mins) || mins < 1 || mins > 240) {
            throw new AppError(400, 'SLA minutes must be between 1 and 240');
          }
          upsert.run(dbKey, String(Math.round(mins)));
        } else {
          upsert.run(dbKey, String(patch[prop]).trim());
        }
      }
    }
    // Changing a PIN (effective value) revokes all issued auth tokens.
    const effectivePin = (v, def) => {
      const t = String(v ?? '').trim();
      return t || def;
    };
    if (
      (patch.staffPin !== undefined && effectivePin(patch.staffPin, '1234') !== before.staffPin) ||
      (patch.ownerPin !== undefined && effectivePin(patch.ownerPin, '4321') !== before.ownerPin)
    ) {
      this.bumpAuthEpoch();
    }
    return this.getSettings();
  }

  // Auth token epoch: bumped whenever a PIN changes, so tokens issued
  // under the old PIN stop working. Starts at 1.
  getAuthEpoch() {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'auth_epoch'").get();
    return Number(row?.value || 1);
  }

  bumpAuthEpoch() {
    const next = this.getAuthEpoch() + 1;
    this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('auth_epoch', String(next));
    return next;
  }

  // --- Branches ---
  listBranches({ activeOnly = false } = {}) {
    const sql = activeOnly
      ? 'SELECT * FROM branches WHERE is_active = 1 ORDER BY id ASC'
      : 'SELECT * FROM branches ORDER BY id ASC';
    return this.db.prepare(sql).all().map(this._formatBranch);
  }

  getBranchById(id) {
    const row = this.db.prepare('SELECT * FROM branches WHERE id = ?').get(Number(id));
    return row ? this._formatBranch(row) : null;
  }

  createBranch({ name, city = '', address = '' }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new AppError(400, 'Branch name is required');
    const now = Date.now();
    const res = this.db
      .prepare(
        'INSERT INTO branches (name, city, address, is_active, created_at) VALUES (?, ?, ?, 1, ?)'
      )
      .run(cleanName, String(city || '').trim(), String(address || '').trim(), now);
    return this.getBranchById(res.lastInsertRowid);
  }

  updateBranch(id, patch) {
    const existing = this.db.prepare('SELECT * FROM branches WHERE id = ?').get(Number(id));
    if (!existing) throw new AppError(404, 'Branch not found');
    const name = patch.name !== undefined ? String(patch.name).trim() : existing.name;
    const city = patch.city !== undefined ? String(patch.city).trim() : existing.city;
    const address =
      patch.address !== undefined ? String(patch.address).trim() : existing.address;
    const isActive =
      patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.is_active;
    if (!name) throw new AppError(400, 'Branch name cannot be empty');
    this.db
      .prepare('UPDATE branches SET name = ?, city = ?, address = ?, is_active = ? WHERE id = ?')
      .run(name, city, address, isActive, existing.id);
    return this.getBranchById(existing.id);
  }

  _formatBranch(row) {
    return {
      id: row.id,
      name: row.name,
      city: row.city,
      address: row.address,
      isActive: Boolean(row.is_active),
      createdAt: row.created_at
    };
  }

  // --- Tables ---
  listTables({ activeOnly = false, branchId = null } = {}) {
    const conds = [];
    const params = [];
    if (activeOnly) conds.push('active = 1');
    if (branchId) {
      conds.push('branch_id = ?');
      params.push(Number(branchId));
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM tables ${where} ORDER BY branch_id ASC, number ASC`)
      .all(...params);
    return rows.map(this._formatTable);
  }

  getTableByToken(token) {
    if (!token) return null;
    const row = this.db
      .prepare('SELECT * FROM tables WHERE qr_token = ? AND active = 1')
      .get(String(token).trim());
    return row ? this._formatTable(row) : null;
  }

  getTableById(id) {
    const row = this.db.prepare('SELECT * FROM tables WHERE id = ?').get(Number(id));
    return row ? this._formatTable(row) : null;
  }

  createTable({ number, label, branchId }) {
    const branch = this.getBranchById(branchId);
    if (!branch) {
      throw new AppError(400, 'A valid branch is required for the table');
    }
    const tableNum = Number(number);
    if (!Number.isInteger(tableNum) || tableNum < 1 || tableNum > 999) {
      throw new AppError(400, 'Table number must be a positive integer');
    }
    const existing = this.db
      .prepare('SELECT id FROM tables WHERE branch_id = ? AND number = ?')
      .get(branch.id, tableNum);
    if (existing) {
      throw new AppError(409, `Table ${tableNum} already exists at ${branch.name}`);
    }
    const cleanLabel = (label && String(label).trim()) || `Table ${tableNum}`;
    const qrToken = `t${tableNum}-${generateToken(6)}`;
    const now = Date.now();
    const res = this.db
      .prepare(
        'INSERT INTO tables (branch_id, number, label, qr_token, active, created_at) VALUES (?, ?, ?, ?, 1, ?)'
      )
      .run(branch.id, tableNum, cleanLabel, qrToken, now);
    return this.getTableById(res.lastInsertRowid);
  }

  regenerateTableToken(id) {
    const table = this.getTableById(id);
    if (!table) throw new AppError(404, 'Table not found');
    const newToken = `t${table.number}-${generateToken(6)}`;
    this.db.prepare('UPDATE tables SET qr_token = ? WHERE id = ?').run(newToken, table.id);
    return this.getTableById(table.id);
  }

  toggleTableActive(id, active) {
    const table = this.getTableById(id);
    if (!table) throw new AppError(404, 'Table not found');
    this.db.prepare('UPDATE tables SET active = ? WHERE id = ?').run(active ? 1 : 0, table.id);
    return this.getTableById(table.id);
  }

  deleteTable(id) {
    const table = this.getTableById(id);
    if (!table) throw new AppError(404, 'Table not found');
    const hasOrders = this.db
      .prepare('SELECT COUNT(*) AS count FROM orders WHERE table_id = ?')
      .get(table.id).count;
    if (hasOrders > 0) {
      throw new AppError(409, 'Cannot delete a table with order history; deactivate it instead');
    }
    this.db.prepare('DELETE FROM waiter_calls WHERE table_id = ?').run(table.id);
    this.db.prepare('DELETE FROM tables WHERE id = ?').run(table.id);
    return { deleted: true, id: table.id };
  }

  // --- Menu ---
  listMenuItems({ includeUnavailable = true } = {}) {
    const sql = includeUnavailable
      ? 'SELECT * FROM menu_items ORDER BY category ASC, sort_order ASC, id ASC'
      : 'SELECT * FROM menu_items WHERE is_available = 1 ORDER BY category ASC, sort_order ASC, id ASC';
    return this.db.prepare(sql).all().map(this._formatMenuItem);
  }

  createMenuItem({ category, name, description = '', price, isAvailable = true }) {
    const cleanCat = String(category || '').trim();
    const cleanName = String(name || '').trim();
    const numPrice = Math.round(Number(price));
    if (!cleanCat || !cleanName) {
      throw new AppError(400, 'Category and item name are required');
    }
    if (!Number.isFinite(numPrice) || numPrice <= 0) {
      throw new AppError(400, 'Price must be greater than 0');
    }
    const now = Date.now();
    const res = this.db
      .prepare(
        'INSERT INTO menu_items (category, name, description, price, is_available, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
      )
      .run(cleanCat, cleanName, String(description || '').trim(), numPrice, isAvailable ? 1 : 0, now);
    const row = this.db.prepare('SELECT * FROM menu_items WHERE id = ?').get(res.lastInsertRowid);
    return this._formatMenuItem(row);
  }

  updateMenuItem(id, patch) {
    const existing = this.db.prepare('SELECT * FROM menu_items WHERE id = ?').get(Number(id));
    if (!existing) throw new AppError(404, 'Menu item not found');

    const category = patch.category !== undefined ? String(patch.category).trim() : existing.category;
    const name = patch.name !== undefined ? String(patch.name).trim() : existing.name;
    const description =
      patch.description !== undefined ? String(patch.description).trim() : existing.description;
    const price =
      patch.price !== undefined ? Math.round(Number(patch.price)) : existing.price;
    const isAvailable =
      patch.isAvailable !== undefined ? (patch.isAvailable ? 1 : 0) : existing.is_available;

    if (!category || !name) {
      throw new AppError(400, 'Category and item name cannot be empty');
    }
    if (!Number.isFinite(price) || price <= 0) {
      throw new AppError(400, 'Price must be greater than 0');
    }

    this.db
      .prepare(
        'UPDATE menu_items SET category = ?, name = ?, description = ?, price = ?, is_available = ? WHERE id = ?'
      )
      .run(category, name, description, price, isAvailable, existing.id);

    return this._formatMenuItem(
      this.db.prepare('SELECT * FROM menu_items WHERE id = ?').get(existing.id)
    );
  }

  deleteMenuItem(id) {
    const existing = this.db.prepare('SELECT * FROM menu_items WHERE id = ?').get(Number(id));
    if (!existing) throw new AppError(404, 'Menu item not found');
    this.db.prepare('DELETE FROM menu_items WHERE id = ?').run(existing.id);
    return { deleted: true, id: existing.id };
  }

  // --- Orders ---
  createOrder({ tableToken, clientSessionId, idempotencyKey, items, notes = '' }) {
    const table = this.getTableByToken(tableToken);
    if (!table) {
      throw new AppError(404, 'Invalid or inactive table QR code', 'INVALID_TABLE');
    }
    const sessionId = String(clientSessionId || '').trim();
    if (!sessionId) {
      throw new AppError(400, 'Client session is required');
    }
    const idemKey = String(idempotencyKey || '').trim();
    if (!idemKey) {
      throw new AppError(400, 'Idempotency key is required');
    }
    const cleanNotes = String(notes || '').trim();
    if (cleanNotes.length > 500) {
      throw new AppError(400, 'Kitchen notes must be 500 characters or less');
    }

    // Double-tap protection: return existing order if already created with same key
    const existing = this.db
      .prepare('SELECT id FROM orders WHERE idempotency_key = ?')
      .get(idemKey);
    if (existing) {
      return { order: this.getOrderById(existing.id), deduplicated: true };
    }

    if (!Array.isArray(items) || items.length === 0) {
      throw new AppError(400, 'Order must contain at least one item');
    }

    // Merge duplicate menuItemIds in payload cleanly
    const qtyByItemId = new Map();
    for (const entry of items) {
      const itemId = Number(entry.menuItemId);
      const qty = Number(entry.quantity);
      if (!Number.isInteger(itemId) || !Number.isInteger(qty) || qty < 1 || qty > 50) {
        throw new AppError(400, 'Invalid item or quantity');
      }
      qtyByItemId.set(itemId, (qtyByItemId.get(itemId) || 0) + qty);
    }

    const menuLookup = this.db.prepare('SELECT * FROM menu_items WHERE id = ?');
    const resolvedItems = [];
    let totalAmount = 0;

    for (const [itemId, quantity] of qtyByItemId.entries()) {
      const dbItem = menuLookup.get(itemId);
      if (!dbItem) {
        throw new AppError(400, `Menu item #${itemId} no longer exists`);
      }
      if (!dbItem.is_available) {
        throw new AppError(400, `${dbItem.name} is currently sold out`, 'ITEM_SOLD_OUT');
      }
      resolvedItems.push({
        menuItemId: dbItem.id,
        name: dbItem.name,
        price: dbItem.price,
        quantity
      });
      totalAmount += dbItem.price * quantity;
    }

    const now = Date.now();
    let newOrderId;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Re-check inside transaction in case of concurrent identical tap
      const raceCheck = this.db
        .prepare('SELECT id FROM orders WHERE idempotency_key = ?')
        .get(idemKey);
      if (raceCheck) {
        this.db.exec('ROLLBACK');
        return { order: this.getOrderById(raceCheck.id), deduplicated: true };
      }

      const tempOrderNumber = `TMP-${generateToken(8)}`;
      const insertOrder = this.db.prepare(
        `INSERT INTO orders
          (order_number, branch_id, table_id, table_number, client_session_id, idempotency_key, status, total_amount, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'New', ?, ?, ?)`
      );
      const result = insertOrder.run(
        tempOrderNumber,
        table.branchId,
        table.id,
        table.number,
        sessionId,
        idemKey,
        totalAmount,
        cleanNotes,
        now
      );
      newOrderId = Number(result.lastInsertRowid);
      const orderNumber = `#${100 + newOrderId}`;
      this.db.prepare('UPDATE orders SET order_number = ? WHERE id = ?').run(orderNumber, newOrderId);

      const insertOrderItem = this.db.prepare(
        'INSERT INTO order_items (order_id, menu_item_id, name, price, quantity) VALUES (?, ?, ?, ?, ?)'
      );
      for (const item of resolvedItems) {
        insertOrderItem.run(newOrderId, item.menuItemId, item.name, item.price, item.quantity);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { order: this.getOrderById(newOrderId), deduplicated: false };
  }

  getOrderById(id) {
    const row = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(id));
    if (!row) return null;
    return this._hydrateOrders([row])[0];
  }

  getOrdersForCustomer({ tableId, clientSessionId }) {
    const rows = this.db
      .prepare(
        'SELECT * FROM orders WHERE table_id = ? AND client_session_id = ? ORDER BY created_at DESC'
      )
      .all(Number(tableId), String(clientSessionId || ''));
    return this._hydrateOrders(rows);
  }

  listStaffOrders({ includeServed = false, branchId = null } = {}) {
    const conds = [];
    const params = [];
    if (!includeServed) conds.push("status != 'Served'");
    if (branchId) {
      conds.push('branch_id = ?');
      params.push(Number(branchId));
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM orders ${where} ORDER BY created_at ASC`)
      .all(...params);
    return this._hydrateOrders(rows);
  }

  advanceOrderStatus(orderId, nextStatus) {
    const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId));
    if (!order) throw new AppError(404, 'Order not found');

    const allowed = VALID_TRANSITIONS[order.status] || [];
    if (!allowed.includes(nextStatus)) {
      throw new AppError(
        409,
        `Cannot move order ${order.order_number} from ${order.status} to ${nextStatus}`,
        'INVALID_TRANSITION'
      );
    }

    const now = Date.now();
    if (nextStatus === 'Preparing') {
      this.db.prepare('UPDATE orders SET status = ?, preparing_at = ? WHERE id = ?').run(
        nextStatus,
        now,
        order.id
      );
    } else if (nextStatus === 'Ready') {
      this.db.prepare('UPDATE orders SET status = ?, ready_at = ? WHERE id = ?').run(
        nextStatus,
        now,
        order.id
      );
    } else if (nextStatus === 'Served') {
      this.db.prepare('UPDATE orders SET status = ?, served_at = ? WHERE id = ?').run(
        nextStatus,
        now,
        order.id
      );
    }

    return this.getOrderById(order.id);
  }

  acknowledgeBeep(orderId) {
    const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId));
    if (!order) throw new AppError(404, 'Order not found');
    if (order.status === 'Served') {
      return this.getOrderById(order.id);
    }
    const now = order.beep_acknowledged_at || Date.now();
    this.db.prepare('UPDATE orders SET beep_acknowledged_at = ? WHERE id = ?').run(now, order.id);
    return this.getOrderById(order.id);
  }

  // --- Waiter Calls ---
  callWaiter({ tableToken, clientSessionId }) {
    const table = this.getTableByToken(tableToken);
    if (!table) {
      throw new AppError(404, 'Invalid or inactive table QR code', 'INVALID_TABLE');
    }

    const existing = this.getPendingWaiterCallForTable(table.id);
    if (existing) {
      return { call: existing, alreadyPending: true };
    }

    const now = Date.now();
    try {
      const res = this.db
        .prepare(
          `INSERT INTO waiter_calls (branch_id, table_id, table_number, client_session_id, status, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`
        )
        .run(table.branchId, table.id, table.number, String(clientSessionId || ''), now);
      const row = this.db.prepare('SELECT * FROM waiter_calls WHERE id = ?').get(res.lastInsertRowid);
      return { call: this._formatWaiterCall(row), alreadyPending: false };
    } catch (err) {
      // Unique partial index protects against simultaneous double-taps
      const retry = this.getPendingWaiterCallForTable(table.id);
      if (retry) {
        return { call: retry, alreadyPending: true };
      }
      throw err;
    }
  }

  getPendingWaiterCallForTable(tableId) {
    const row = this.db
      .prepare("SELECT * FROM waiter_calls WHERE table_id = ? AND status = 'pending'")
      .get(Number(tableId));
    return row ? this._formatWaiterCall(row) : null;
  }

  listPendingWaiterCalls(branchId = null) {
    const conds = ["status = 'pending'"];
    const params = [];
    if (branchId) {
      conds.push('branch_id = ?');
      params.push(Number(branchId));
    }
    return this.db
      .prepare(`SELECT * FROM waiter_calls WHERE ${conds.join(' AND ')} ORDER BY created_at ASC`)
      .all(...params)
      .map(this._formatWaiterCall);
  }

  handleWaiterCall(callId) {
    const existing = this.db.prepare('SELECT * FROM waiter_calls WHERE id = ?').get(Number(callId));
    if (!existing) throw new AppError(404, 'Waiter call not found');
    if (existing.status === 'handled') {
      return this._formatWaiterCall(existing);
    }
    const now = Date.now();
    this.db
      .prepare("UPDATE waiter_calls SET status = 'handled', handled_at = ? WHERE id = ?")
      .run(now, existing.id);
    return this._formatWaiterCall(
      this.db.prepare('SELECT * FROM waiter_calls WHERE id = ?').get(existing.id)
    );
  }

  // --- Reviews ---
  submitReview({ orderId, clientSessionId, rating, comment = '' }) {
    const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId));
    if (!order) throw new AppError(404, 'Order not found');
    if (order.status !== 'Served') {
      throw new AppError(409, 'You can review an order after it has been served');
    }
    // The session is required: without it anyone could review any order.
    const sessionId = String(clientSessionId || '').trim();
    if (!sessionId) {
      throw new AppError(400, 'Client session is required');
    }
    if (order.client_session_id !== sessionId) {
      throw new AppError(403, 'Session does not match this order');
    }
    const cleanComment = String(comment || '').trim();
    if (cleanComment.length > 500) {
      throw new AppError(400, 'Review comment must be 500 characters or less');
    }
    const numRating = Number(rating);
    if (!Number.isInteger(numRating) || numRating < 1 || numRating > 5) {
      throw new AppError(400, 'Rating must be between 1 and 5 stars');
    }

    const existing = this.db.prepare('SELECT * FROM reviews WHERE order_id = ?').get(order.id);
    if (existing) {
      return { review: this._formatReview(existing), alreadySubmitted: true };
    }

    const now = Date.now();
    const res = this.db
      .prepare(
        'INSERT INTO reviews (order_id, table_number, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(order.id, order.table_number, numRating, cleanComment, now);
    const created = this.db.prepare('SELECT * FROM reviews WHERE id = ?').get(res.lastInsertRowid);
    return { review: this._formatReview(created), alreadySubmitted: false };
  }

  // Capped: bootstraps must not download the entire order history.
  listCompletedOrdersWithReviews(limit = 100, branchId = null) {
    const capped = Math.max(1, Math.min(500, Number(limit) || 100));
    const conds = ["status = 'Served'"];
    const params = [];
    if (branchId) {
      conds.push('branch_id = ?');
      params.push(Number(branchId));
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM orders WHERE ${conds.join(' AND ')} ORDER BY served_at DESC LIMIT ?`
      )
      .all(...params, capped);
    return this._hydrateOrders(rows);
  }

  // Per-item sales: only Served orders count as sold. Grouped by menu item
  // id, showing the item's CURRENT name (falling back to the order-time
  // snapshot name when the item was deleted), so renames don't split rows.
  listItemSales(branchId = null) {
    const conds = ["o.status = 'Served'"];
    const params = [];
    if (branchId) {
      conds.push('o.branch_id = ?');
      params.push(Number(branchId));
    }
    const rows = this.db
      .prepare(
        `SELECT oi.menu_item_id AS menuItemId,
                COALESCE(mi.name, oi.name) AS name,
                SUM(oi.quantity) AS quantitySold,
                SUM(oi.price * oi.quantity) AS revenue
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
          WHERE ${conds.join(' AND ')}
          GROUP BY oi.menu_item_id
          ORDER BY quantitySold DESC, revenue DESC`
      )
      .all(...params);
    return rows.map((r) => ({
      menuItemId: r.menuItemId,
      name: r.name,
      quantitySold: r.quantitySold,
      revenue: r.revenue
    }));
  }

  // --- Helpers ---
  _hydrateOrders(rows) {
    if (!rows.length) return [];
    const itemsStmt = this.db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC');
    const reviewStmt = this.db.prepare('SELECT * FROM reviews WHERE order_id = ?');

    return rows.map((row) => {
      const items = itemsStmt.all(row.id).map((it) => ({
        id: it.id,
        menuItemId: it.menu_item_id,
        name: it.name,
        price: it.price,
        quantity: it.quantity
      }));
      const rev = reviewStmt.get(row.id);
      return {
        id: row.id,
        orderNumber: row.order_number,
        branchId: row.branch_id,
        tableId: row.table_id,
        tableNumber: row.table_number,
        clientSessionId: row.client_session_id,
        status: row.status,
        totalAmount: row.total_amount,
        notes: row.notes,
        createdAt: row.created_at,
        preparingAt: row.preparing_at,
        readyAt: row.ready_at,
        servedAt: row.served_at,
        beepAcknowledgedAt: row.beep_acknowledged_at,
        items,
        review: rev ? this._formatReview(rev) : null
      };
    });
  }

  _formatTable(row) {
    return {
      id: row.id,
      branchId: row.branch_id,
      number: row.number,
      label: row.label,
      qrToken: row.qr_token,
      active: Boolean(row.active),
      createdAt: row.created_at
    };
  }

  _formatMenuItem(row) {
    return {
      id: row.id,
      category: row.category,
      name: row.name,
      description: row.description,
      price: row.price,
      isAvailable: Boolean(row.is_available),
      sortOrder: row.sort_order,
      createdAt: row.created_at
    };
  }

  _formatWaiterCall(row) {
    return {
      id: row.id,
      branchId: row.branch_id,
      tableId: row.table_id,
      tableNumber: row.table_number,
      status: row.status,
      createdAt: row.created_at,
      handledAt: row.handled_at
    };
  }

  _formatReview(row) {
    return {
      id: row.id,
      orderId: row.order_id,
      tableNumber: row.table_number,
      rating: row.rating,
      comment: row.comment,
      createdAt: row.created_at
    };
  }
}

module.exports = {
  RestaurantService,
  AppError,
  VALID_TRANSITIONS
};
