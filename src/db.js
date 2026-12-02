const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function generateToken(length = 8) {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
}

function createDatabase(dbPath) {
  const resolvedPath = dbPath || process.env.DB_PATH || path.join(process.cwd(), 'data', 'restaurant.db');
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number INTEGER UNIQUE NOT NULL,
      label TEXT NOT NULL,
      qr_token TEXT UNIQUE NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS menu_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price INTEGER NOT NULL,
      is_available INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT UNIQUE NOT NULL,
      table_id INTEGER NOT NULL REFERENCES tables(id),
      table_number INTEGER NOT NULL,
      client_session_id TEXT NOT NULL,
      idempotency_key TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('New', 'Preparing', 'Ready', 'Served')) DEFAULT 'New',
      total_amount INTEGER NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      preparing_at INTEGER,
      ready_at INTEGER,
      served_at INTEGER,
      beep_acknowledged_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      menu_item_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      price INTEGER NOT NULL,
      quantity INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS waiter_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_id INTEGER NOT NULL REFERENCES tables(id),
      table_number INTEGER NOT NULL,
      client_session_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'handled')) DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      handled_at INTEGER
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_waiter_calls_pending_table
      ON waiter_calls(table_id)
      WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      table_number INTEGER NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
  `);

  seedDefaults(db);
  return db;
}

function seedDefaults(db) {
  const defaultSettings = {
    restaurant_name: 'Zaiqa House',
    currency: 'Rs.',
    sla_minutes: '30',
    staff_pin: '1234',
    owner_pin: '4321',
    base_url: ''
  };

  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const [key, value] of Object.entries(defaultSettings)) {
    insertSetting.run(key, value);
  }

  const tableCount = db.prepare('SELECT COUNT(*) AS count FROM tables').get().count;
  if (tableCount === 0) {
    const now = Date.now();
    const insertTable = db.prepare(
      'INSERT INTO tables (number, label, qr_token, active, created_at) VALUES (?, ?, ?, 1, ?)'
    );
    insertTable.run(1, 'Table 1', `t1-${generateToken(6)}`, now);
    insertTable.run(2, 'Table 2', `t2-${generateToken(6)}`, now);
  }

  const menuCount = db.prepare('SELECT COUNT(*) AS count FROM menu_items').get().count;
  if (menuCount === 0) {
    const now = Date.now();
    const insertItem = db.prepare(
      'INSERT INTO menu_items (category, name, description, price, is_available, sort_order, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
    );
    const seedItems = [
      ['Starters', 'Crispy Chicken Wings', '6 pcs spiced wings with garlic mayo dip', 550, 1],
      ['Starters', 'Loaded Masala Fries', 'Crispy fries tossed with house chaat spice', 380, 2],
      ['Mains', 'Chicken Biryani', 'Aromatic basmati rice with tender spiced chicken & raita', 650, 1],
      ['Mains', 'Mutton Karahi (Half)', 'Fresh tomato & ginger wok-cooked mutton karahi', 1850, 2],
      ['Mains', 'Garlic Naan', 'Tandoor-baked flatbread brushed with garlic butter', 120, 3],
      ['BBQ & Grill', 'Chicken Seekh Kabab', '4 charcoal-grilled minced chicken skewers', 720, 1],
      ['BBQ & Grill', 'Malai Boti Platter', 'Creamy chargrilled chicken cubes with chutney', 890, 2],
      ['Drinks', 'Mint Margarita', 'Chilled blended mint, lemon & soda', 260, 1],
      ['Drinks', 'Fresh Lime Soda', 'Sweet & salted sparkling lime cooler', 200, 2],
      ['Desserts', 'Warm Gulab Jamun', '2 pcs soft khoya dumplings in cardamom syrup', 280, 1]
    ];
    for (const [category, name, description, price, sortOrder] of seedItems) {
      insertItem.run(category, name, description, price, sortOrder, now);
    }
  }
}

module.exports = {
  createDatabase,
  generateToken
};
