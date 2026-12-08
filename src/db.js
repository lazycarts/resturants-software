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

    CREATE TABLE IF NOT EXISTS branches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      city TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      number INTEGER NOT NULL,
      label TEXT NOT NULL,
      qr_token TEXT UNIQUE NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      UNIQUE(branch_id, number)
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
      branch_id INTEGER NOT NULL DEFAULT 1,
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
      branch_id INTEGER NOT NULL DEFAULT 1,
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

  // Migration for databases created before branches existed:
  // 1. Add branch_id columns where missing (old rows land on branch 1).
  for (const [table, col] of [['tables', 'branch_id'], ['orders', 'branch_id'], ['waiter_calls', 'branch_id']]) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 1`);
    }
  }
  // 2. The old schema enforced UNIQUE(number) globally on tables. Rebuild
  // the table so the only uniqueness rule is UNIQUE(branch_id, number) —
  // otherwise seeding the second branch's tables (or creating the same
  // table number in another branch) crashes with a UNIQUE violation.
  // (Foreign keys are off during the rebuild, per SQLite's own procedure.)
  const oldUniqueIndexes = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tables' AND name LIKE 'sqlite_autoindex_tables_%'`
    )
    .all();
  let hasOldGlobalUnique = false;
  for (const idx of oldUniqueIndexes) {
    const cols = db.prepare(`PRAGMA index_info(${idx.name})`).all().map((c) => c.name);
    if (cols.length === 1 && cols[0] === 'number') hasOldGlobalUnique = true;
  }
  if (hasOldGlobalUnique) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE tables_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        branch_id INTEGER NOT NULL REFERENCES branches(id),
        number INTEGER NOT NULL,
        label TEXT NOT NULL,
        qr_token TEXT UNIQUE NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        UNIQUE(branch_id, number)
      );
      INSERT INTO tables_new (id, branch_id, number, label, qr_token, active, created_at)
        SELECT id, branch_id, number, label, qr_token, active, created_at FROM tables;
      DROP TABLE tables;
      ALTER TABLE tables_new RENAME TO tables;
      PRAGMA foreign_keys = ON;
    `);
  }
  // 3. The old default restaurant name ('Zaiqa House') becomes 'KFC'
  // when the owner never changed it.
  db.prepare(
    "UPDATE settings SET value = 'KFC' WHERE key = 'restaurant_name' AND value = 'Zaiqa House'"
  ).run();

  seedDefaults(db);
  return db;
}

// The real KFC Pakistan menu (official prices, Nov 2026) and the two
// Faisalabad branches. This is the restaurant's actual setup data —
// seeded once on a fresh database; the owner can edit everything
// (menu, prices, branches, tables) from the Owner Panel.
const KFC_BRANCHES = [
  { name: 'KFC Kohinoor', city: 'Faisalabad', address: 'Kohinoor One, Jaranwala Road' },
  { name: 'KFC D Ground', city: 'Faisalabad', address: 'D Ground, Peoples Colony' }
];

// [category, name, description, price (Rs), sort order]
const KFC_MENU = [
  ['Burgers', 'Zinger Burger', 'Signature crispy Zinger fillet, mayo & lettuce in a sesame bun', 600, 1],
  ['Burgers', 'Mighty Zinger', 'Two Zinger fillets, cheese, spicy mayo & lettuce', 770, 2],
  ['Burgers', 'Zinger Stacker', 'Double Zinger fillet with cheese & spicy mayo', 660, 3],
  ['Burgers', 'Kentucky Burger', 'Crispy fillet with cheese & signature sauce', 660, 4],
  ['Burgers', 'Twister', 'Zinger strips wrapped in a soft tortilla with mayo', 440, 5],
  ['Burgers', 'Zingeratha', 'Spicy Zinger strips in a paratha roll', 390, 6],
  ['Burgers', 'Krunch Burger', 'Crunchy chicken fillet, spicy mayo & lettuce in a soft bun', 310, 7],
  ['Burgers', 'Zinger Combo', 'Zinger Burger + regular fries + regular drink', 910, 8],
  ['Burgers', 'Mighty Zinger Combo', 'Mighty Zinger + regular fries + regular drink', 1050, 9],
  ['Burgers', 'Zinger Stacker Combo', 'Zinger Stacker + regular fries + regular drink', 950, 10],
  ['Burgers', 'Kentucky Combo', 'Kentucky Burger + regular fries + regular drink', 950, 11],
  ['Burgers', 'Krunch Combo', 'Krunch Burger + regular fries + regular drink', 590, 12],
  ['Burgers', 'Krunch Burger + Drink', 'Krunch Burger + regular drink (345ml)', 410, 13],
  ['Chicken & Buckets', 'Hot & Crispy Chicken (1 pc)', 'Signature Hot & Crispy fried chicken piece', 320, 1],
  ['Chicken & Buckets', '3 Pcs Chicken', '3 pieces of Hot & Crispy fried chicken', 720, 2],
  ['Chicken & Buckets', 'Boneless Strips (3 pcs)', '3 crispy boneless chicken strips', 440, 3],
  ['Chicken & Buckets', 'Hot Wings Bucket (10 pcs)', '10 fiery hot wings for sharing', 670, 4],
  ['Chicken & Buckets', 'Value Bucket (9 pcs)', '9 pieces of Hot & Crispy fried chicken', 2050, 5],
  ['Chicken & Buckets', 'Chicken & Chips', '2 pcs chicken, dinner roll, fries & dip sauce', 650, 6],
  ['Boxes & Deals', 'Crispy Box', '2 pcs chicken, regular fries, drink & coleslaw', 750, 1],
  ['Boxes & Deals', 'WOW Box', 'Zinger, 1 pc chicken, fries, drink & coleslaw', 1050, 2],
  ['Boxes & Deals', 'Zinger Box Meal', 'Zinger, 1 pc chicken, fries, drink & coleslaw', 1050, 3],
  ['Boxes & Deals', 'Crispy Duo Box', '5 pcs chicken, large fries & 2 regular drinks', 1390, 4],
  ['Boxes & Deals', 'Xtreme Duo Box', '2 Zingers, 2 pcs chicken, large fries & 2 drinks', 1560, 5],
  ['Boxes & Deals', 'Family Festival 1', '4 Krunch, 4 pcs chicken, 2 dinner rolls & 1.5L drink', 2190, 6],
  ['Boxes & Deals', 'Family Festival 2', '2 Zinger + 2 Krunch, 4 pcs chicken, 2 rolls & 1.5L drink', 2390, 7],
  ['Boxes & Deals', 'Family Festival 3', '4 Zinger, 4 pcs chicken, 2 dinner rolls & 1.5L drink', 2590, 8],
  ['Boxes & Deals', 'Krunch Chicken Combo', 'Krunch Burger + 1 pc chicken + regular drink', 620, 9],
  ['Boxes & Deals', 'Midnight Deal 1', 'Zinger Burger + regular drink (12am-3am)', 520, 10],
  ['Boxes & Deals', 'Midnight Deal 2', '2 Krunch Burgers + 2 regular drinks (12am-3am)', 610, 11],
  ['Snacks & Sides', 'French Fries (Regular)', 'Golden crispy fries', 340, 1],
  ['Snacks & Sides', 'Regular Masala Fries', 'Masala crispy golden fries', 360, 2],
  ['Snacks & Sides', 'Large Masala Fries', 'Masala crispy golden fries, large', 430, 3],
  ['Snacks & Sides', 'Masala Fries Bucket', 'Masala crispy golden fries bucket', 490, 4],
  ['Snacks & Sides', 'Bucket of Fries with Mayo', 'Fries bucket with mayo sauce', 470, 5],
  ['Snacks & Sides', 'Cheesy Chicken Loaded Fries', 'Fries topped with crispy chicken & cheese sauce', 650, 6],
  ['Snacks & Sides', 'Snack Bucket', '4 hot wings + 4 nuggets with dip', 650, 7],
  ['Snacks & Sides', 'Dinner Roll', 'Soft dinner roll', 50, 8],
  ['Snacks & Sides', 'Coleslaw', 'Fresh creamy coleslaw', 150, 9],
  ['Snacks & Sides', 'Rice & Spice', 'Spiced rice bowl with crispy chicken', 420, 10],
  ['Drinks', 'Cold Drink (Regular)', 'Pepsi / 7Up / Mirinda, 345ml', 180, 1],
  ['Drinks', 'Pepsi 1.5 Litre', 'Chilled Pepsi 1.5 litre bottle', 250, 2],
  ['Drinks', '7Up 1.5 Litre', 'Chilled 7Up 1.5 litre bottle', 250, 3],
  ['Kids', 'Chicky Meal 1', 'Krunch burger, chicky fries & regular drink', 550, 1],
  ['Kids', 'Chicky Meal 2', '4 nuggets, chicky fries & regular drink', 550, 2]
];

const TABLES_PER_BRANCH = 6;

function seedDefaults(db) {
  const defaultSettings = {
    restaurant_name: 'KFC',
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

  // Branches (seed once; owner can rename/add more in the Owner Panel)
  if (db.prepare('SELECT COUNT(*) AS c FROM branches').get().c === 0) {
    const now = Date.now();
    const insertBranch = db.prepare(
      'INSERT INTO branches (name, city, address, is_active, created_at) VALUES (?, ?, ?, 1, ?)'
    );
    for (const b of KFC_BRANCHES) {
      insertBranch.run(b.name, b.city, b.address, now);
    }
  }

  // Real KFC menu (seed once; owner can edit prices/items in the Owner Panel)
  if (db.prepare('SELECT COUNT(*) AS c FROM menu_items').get().c === 0) {
    const now = Date.now();
    const insertItem = db.prepare(
      'INSERT INTO menu_items (category, name, description, price, is_available, sort_order, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
    );
    for (const [category, name, description, price, sortOrder] of KFC_MENU) {
      insertItem.run(category, name, description, price, sortOrder, now);
    }
  }

  // Starter tables per branch — a one-time top-up to TABLES_PER_BRANCH
  // tables per branch (fresh DB: 6 each; migrated DB: old tables stay on
  // branch 1 and are topped up to 6, the new branch gets 6). A flag records
  // that the top-up ran, so later owner deletions are never re-seeded and
  // owner-created branches get no auto tables.
  const tablesSeeded = db
    .prepare("SELECT value FROM settings WHERE key = 'kfc_tables_seeded'")
    .get();
  if (!tablesSeeded) {
    const now = Date.now();
    const branches = db.prepare('SELECT id FROM branches ORDER BY id ASC').all();
    const insertTable = db.prepare(
      'INSERT INTO tables (branch_id, number, label, qr_token, active, created_at) VALUES (?, ?, ?, ?, 1, ?)'
    );
    for (const branch of branches) {
      const existing = new Set(
        db
          .prepare('SELECT number FROM tables WHERE branch_id = ?')
          .all(branch.id)
          .map((r) => r.number)
      );
      for (let n = 1; n <= TABLES_PER_BRANCH; n++) {
        if (!existing.has(n)) {
          insertTable.run(branch.id, n, `Table ${n}`, `t${n}-${generateToken(6)}`, now);
        }
      }
    }
    db.prepare("INSERT INTO settings (key, value) VALUES ('kfc_tables_seeded', '1')").run();
  }
}

module.exports = {
  createDatabase,
  generateToken
};
