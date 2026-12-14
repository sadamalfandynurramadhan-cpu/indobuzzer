-- Skema Database PostgreSQL (Supabase) untuk indobuzzer
-- Opsional dijalankan di Supabase SQL Editor (atau otomatis dibuat saat backend pertama kali berjalan)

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
  role TEXT NOT NULL DEFAULT 'user', -- 'user' | 'admin'
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'suspended'
  balance BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS services (
  service_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'Default',
  cost_rate BIGINT NOT NULL, -- Harga modal BuzzerPanel per 1.000 (IDR)
  sell_rate BIGINT NOT NULL, -- Harga jual ke konsumen per 1.000 (IDR)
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
  status TEXT NOT NULL DEFAULT 'Menunggu', -- 'Menunggu' | 'Berhasil' | 'Dibatalkan'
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
  status TEXT NOT NULL DEFAULT 'Menunggu balasan', -- 'Menunggu balasan' | 'Sudah dibalas' | 'Ditutup'
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_provider_id ON orders(provider_order_id);
CREATE INDEX IF NOT EXISTS idx_deposits_user_id ON deposits(user_id);
CREATE INDEX IF NOT EXISTS idx_tickets_user_id ON tickets(user_id);
