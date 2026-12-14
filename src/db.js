const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const connectionString = process.env.DATABASE_URL || '';
if (!connectionString) {
  console.warn('PERINGATAN: DATABASE_URL belum diisi. Isi DATABASE_URL Supabase di .env atau Vercel Environment Variables.');
}

const isLocal =
  connectionString.includes('localhost') || connectionString.includes('127.0.0.1');

const pool = new Pool({
  connectionString,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 20000,
  connectionTimeoutMillis: 10000,
});

async function query(text, params = []) {
  return pool.query(text, params);
}

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

let initPromise = null;

async function initDb() {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    if (!connectionString) {
      throw new Error('DATABASE_URL Supabase belum dikonfigurasi.');
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        full_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'active',
        balance BIGINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS services (
        service_id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'Default',
        cost_rate BIGINT NOT NULL,
        sell_rate BIGINT NOT NULL,
        min INTEGER NOT NULL DEFAULT 10,
        max INTEGER NOT NULL DEFAULT 10000,
        refill INTEGER NOT NULL DEFAULT 0,
        refill_days INTEGER NOT NULL DEFAULT 0,
        cancel INTEGER NOT NULL DEFAULT 0,
        description TEXT DEFAULT '',
        average_time TEXT DEFAULT '-',
        is_active INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS orders (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id),
        service_id INTEGER NOT NULL REFERENCES services(service_id),
        service_name TEXT NOT NULL,
        provider_order_id BIGINT,
        idempotency_key TEXT UNIQUE NOT NULL,
        link TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        charge_user BIGINT NOT NULL,
        cost_api BIGINT NOT NULL DEFAULT 0,
        refund_amount BIGINT NOT NULL DEFAULT 0,
        start_count INTEGER DEFAULT 0,
        remains INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Pending',
        extra_params TEXT DEFAULT '{}',
        error_message TEXT DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS deposits (
        id BIGSERIAL PRIMARY KEY,
        invoice_code TEXT UNIQUE NOT NULL,
        user_id BIGINT NOT NULL REFERENCES users(id),
        method TEXT NOT NULL,
        amount BIGINT NOT NULL,
        fee BIGINT NOT NULL DEFAULT 0,
        total_pay BIGINT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Menunggu',
        gateway_ref TEXT DEFAULT '',
        paid_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS refills (
        id BIGSERIAL PRIMARY KEY,
        order_id BIGINT NOT NULL REFERENCES orders(id),
        user_id BIGINT NOT NULL REFERENCES users(id),
        provider_refill_id BIGINT,
        status TEXT NOT NULL DEFAULT 'Pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id),
        subject TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'Pesanan',
        message TEXT NOT NULL,
        reply TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Menunggu balasan',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const defaultMarkup = process.env.MARKUP_PERCENT || '25';
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('markup_percent', $1) ON CONFLICT (key) DO NOTHING`,
      [String(defaultMarkup)]
    );

    const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM users');
    if (rows[0].cnt === 0) {
      await pool.query(
        `INSERT INTO users (username, email, full_name, password_hash, role, status, balance)
         VALUES ($1, $2, $3, $4, 'user', 'active', 150000),
                ($5, $6, $7, $8, 'admin', 'active', 5000000)
         ON CONFLICT DO NOTHING`,
        [
          'budi_user',
          'budi@indobuzzer.id',
          'Budi Santoso',
          bcrypt.hashSync('user123', 10),
          'admin_utama',
          'admin@brutal.smm',
          'Admin indobuzzer',
          bcrypt.hashSync('admin123', 10),
        ]
      );
    }
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

async function getSetting(key, fallback = null) {
  const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0] ? rows[0].value : fallback;
}

async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, String(value)]
  );
}

module.exports = {
  pool,
  query,
  withTransaction,
  initDb,
  getSetting,
  setSetting,
};
