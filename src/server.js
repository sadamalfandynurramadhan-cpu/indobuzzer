require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { query, withTransaction, initDb, getSetting, setSetting } = require('./db');
const { BuzzerPanelClient } = require('./buzzerpanel');

const app = express();
app.set('trust proxy', 1);

const IS_PROD = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET =
  process.env.JWT_SECRET || (IS_PROD ? '' : 'indobuzzer_dev_secret_change_in_production');
const PAYMENT_WEBHOOK_SECRET =
  process.env.PAYMENT_WEBHOOK_SECRET || (IS_PROD ? '' : 'indobuzzer_webhook_secret');

if (IS_PROD && (!JWT_SECRET || JWT_SECRET.includes('ganti_dengan'))) {
  console.warn('PERINGATAN: JWT_SECRET belum diisi dengan secret yang aman.');
}

const buzzer = new BuzzerPanelClient({
  apiUrl: process.env.BUZZERPANEL_API_URL || 'https://buzzerpanel.id/api/v2',
  apiKey: process.env.BUZZERPANEL_API_KEY || '',
});

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

const allowedOrigins = (process.env.CORS_ORIGIN || '*')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
app.use(
  cors({
    origin: allowedOrigins.includes('*') ? true : allowedOrigins,
  })
);

app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true }));

// Static frontend
app.use(express.static(path.join(__dirname, '..', 'public')));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Terlalu banyak percobaan login/daftar. Coba lagi dalam 15 menit.' },
});

const orderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Terlalu banyak permintaan pesanan. Tunggu sebentar.' },
});

// Pastikan database Supabase siap sebelum memproses rute API
app.get('/api/health', async (_req, res) => {
  try {
    await initDb();
    res.json({ ok: true, service: 'indobuzzer-api', db: 'supabase-postgres', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use('/api', async (_req, res, next) => {
  try {
    await initDb();
    next();
  } catch (err) {
    res.status(500).json({ error: `Koneksi database Supabase gagal: ${err.message}` });
  }
});

// ---------------------------------------------------------------------------
// Middleware Auth & Role
// ---------------------------------------------------------------------------
function signToken(user) {
  return jwt.sign(
    { id: Number(user.id), username: user.username, role: user.role },
    JWT_SECRET || 'fallback_jwt_secret',
    { expiresIn: '7d' }
  );
}

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: Number(user.id),
    username: user.username,
    email: user.email,
    full_name: user.full_name,
    role: user.role,
    status: user.status,
    balance: Number(user.balance || 0),
    created_at: user.created_at,
  };
}

function mapOrderRow(o) {
  if (!o) return null;
  return {
    ...o,
    id: Number(o.id),
    user_id: Number(o.user_id),
    service_id: Number(o.service_id),
    provider_order_id: o.provider_order_id ? Number(o.provider_order_id) : null,
    charge_user: Number(o.charge_user),
    cost_api: Number(o.cost_api),
    refund_amount: Number(o.refund_amount),
  };
}

function mapDepositRow(d) {
  if (!d) return null;
  return {
    ...d,
    id: Number(d.id),
    user_id: Number(d.user_id),
    amount: Number(d.amount),
    fee: Number(d.fee),
    total_pay: Number(d.total_pay),
  };
}

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({ error: 'Token autentikasi diperlukan.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET || 'fallback_jwt_secret');
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [Number(decoded.id)]);
    const user = rows[0];
    if (!user) {
      return res.status(401).json({ error: 'Akun tidak ditemukan.' });
    }
    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Akun Anda sedang dinonaktifkan.' });
    }
    req.user = user;
    next();
  } catch (_err) {
    return res.status(401).json({ error: 'Token tidak valid atau sudah kedaluwarsa.' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Akses khusus admin.' });
  }
  next();
}

// ---------------------------------------------------------------------------
// Helper: Refund & Status Sync BuzzerPanel
// ---------------------------------------------------------------------------
function normalizeProviderStatus(statusStr = '') {
  const s = String(statusStr).trim();
  const map = {
    completed: 'Completed',
    success: 'Completed',
    sukses: 'Completed',
    partial: 'Partial',
    canceled: 'Canceled',
    cancelled: 'Canceled',
    error: 'Error',
    'in progress': 'In progress',
    in_progress: 'In progress',
    processing: 'Processing',
    pending: 'Pending',
  };
  return map[s.toLowerCase()] || s || 'Pending';
}

async function applyProviderStatusUpdate(order, providerData) {
  return withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
      Number(order.id),
    ]);
    const current = rows[0];
    if (!current) return null;

    const nextStatus = normalizeProviderStatus(providerData.status);
    const startCount = Number(providerData.start_count ?? current.start_count ?? 0);
    const remains = Number(providerData.remains ?? current.remains ?? 0);
    const chargeUser = Number(current.charge_user);
    const currentRefund = Number(current.refund_amount || 0);

    let additionalRefund = 0;
    if (currentRefund === 0) {
      if (nextStatus === 'Canceled' || nextStatus === 'Error') {
        additionalRefund = chargeUser;
      } else if (nextStatus === 'Partial' && remains > 0 && current.quantity > 0) {
        const cappedRemains = Math.min(remains, current.quantity);
        additionalRefund = Math.floor((chargeUser * cappedRemains) / current.quantity);
      }
    }

    if (additionalRefund > 0) {
      await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [
        additionalRefund,
        Number(current.user_id),
      ]);
    }

    const totalRefund = currentRefund + additionalRefund;
    const updatedRes = await client.query(
      `UPDATE orders
       SET status = $1, start_count = $2, remains = $3, refund_amount = $4, updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [nextStatus, startCount, remains, totalRefund, Number(current.id)]
    );

    return mapOrderRow(updatedRes.rows[0]);
  });
}

// ---------------------------------------------------------------------------
// 1. Auth Endpoints
// ---------------------------------------------------------------------------
app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const { username, email, full_name, password } = req.body || {};
    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Username, email, dan password wajib diisi.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password minimal 6 karakter.' });
    }

    const cleanUsername = String(username).trim().toLowerCase();
    const cleanEmail = String(email).trim().toLowerCase();
    const cleanName = String(full_name || username).trim();

    const existing = await query(
      'SELECT id FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $2',
      [cleanUsername, cleanEmail]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Username atau email sudah terdaftar.' });
    }

    const hash = bcrypt.hashSync(String(password), 10);
    const inserted = await query(
      `INSERT INTO users (username, email, full_name, password_hash, role, status, balance)
       VALUES ($1, $2, $3, $4, 'user', 'active', 0)
       RETURNING *`,
      [cleanUsername, cleanEmail, cleanName, hash]
    );

    const user = inserted.rows[0];
    const token = signToken(user);
    res.status(201).json({ token, user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const { identifier, email, username, password } = req.body || {};
    const loginKey = String(identifier || email || username || '').trim().toLowerCase();
    if (!loginKey || !password) {
      return res.status(400).json({ error: 'Email/username dan password wajib diisi.' });
    }

    const { rows } = await query(
      'SELECT * FROM users WHERE LOWER(email) = $1 OR LOWER(username) = $1',
      [loginKey]
    );
    const user = rows[0];

    if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
      return res.status(401).json({ error: 'Email/username atau password salah.' });
    }
    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Akun Anda sedang ditangguhkan.' });
    }

    const token = signToken(user);
    res.json({ token, user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

// ---------------------------------------------------------------------------
// 2. Services (Consumer-facing: hanya sell_rate, tanpa cost_rate)
// ---------------------------------------------------------------------------
app.get('/api/services', requireAuth, async (req, res) => {
  try {
    const { category, q } = req.query;
    const isAdmin = req.user.role === 'admin' && req.query.include_inactive === '1';

    let sql = isAdmin
      ? 'SELECT * FROM services WHERE 1=1'
      : 'SELECT service_id, name, category, type, sell_rate AS rate, min, max, refill, refill_days, cancel, description, average_time FROM services WHERE is_active = 1';
    const params = [];

    if (category && category !== 'Semua') {
      params.push(category);
      sql += ` AND category = $${params.length}`;
    }
    if (q) {
      params.push(`%${String(q).toLowerCase()}%`);
      sql += ` AND (LOWER(name) LIKE $${params.length} OR CAST(service_id AS TEXT) LIKE $${params.length})`;
    }

    sql += ' ORDER BY category ASC, service_id ASC';
    const { rows } = await query(sql, params);
    res.json({
      services: rows.map((s) => ({
        ...s,
        rate: s.rate !== undefined ? Number(s.rate) : undefined,
        cost_rate: s.cost_rate !== undefined ? Number(s.cost_rate) : undefined,
        sell_rate: s.sell_rate !== undefined ? Number(s.sell_rate) : undefined,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 3. Orders (Buat Pesanan, Riwayat, Sync Status, Refill, Cancel)
// ---------------------------------------------------------------------------
app.post('/api/orders', requireAuth, orderLimiter, async (req, res) => {
  const {
    service_id,
    link,
    quantity,
    comments,
    usernames,
    username,
    hashtags,
    keywords,
    media,
    groups,
    answer_number,
    country,
    device,
    type_of_traffic,
    google_keyword,
    referring_url,
    idempotency_key,
  } = req.body || {};

  if (!service_id || !link) {
    return res.status(400).json({ error: 'Layanan dan target/link wajib diisi.' });
  }

  try {
    const svcRes = await query(
      'SELECT * FROM services WHERE service_id = $1 AND is_active = 1',
      [Number(service_id)]
    );
    const service = svcRes.rows[0];
    if (!service) {
      return res.status(404).json({ error: 'Layanan tidak ditemukan atau sedang nonaktif.' });
    }

    if (String(service.type).toLowerCase() === 'custom comments package') {
      return res.status(400).json({
        error: 'Layanan bertipe Custom Comments Package tidak mendukung pemesanan via API otomatis.',
      });
    }

    const isPackage = String(service.type).toLowerCase() === 'package';
    const qty = isPackage ? Number(quantity || service.min || 1000) : Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ error: 'Jumlah pesanan harus berupa angka positif.' });
    }
    if (!isPackage && (qty < service.min || qty > service.max)) {
      return res.status(400).json({
        error: `Jumlah pesanan harus antara ${service.min} dan ${service.max}.`,
      });
    }

    const sellRate = Number(service.sell_rate);
    const costRate = Number(service.cost_rate);
    const chargeUser = isPackage ? sellRate : Math.ceil((sellRate / 1000) * qty);
    const costApi = isPackage ? costRate : Math.ceil((costRate / 1000) * qty);

    const idemKey = String(idempotency_key || crypto.randomUUID());
    const extraParams = {
      comments,
      usernames,
      username,
      hashtags,
      keywords,
      media,
      groups,
      answer_number,
      country,
      device,
      type_of_traffic,
      google_keyword,
      referring_url,
    };

    let localOrderId;
    try {
      localOrderId = await withTransaction(async (client) => {
        const userRes = await client.query('SELECT id, balance FROM users WHERE id = $1 FOR UPDATE', [
          Number(req.user.id),
        ]);
        const freshUser = userRes.rows[0];
        if (!freshUser || Number(freshUser.balance) < chargeUser) {
          throw new Error('SALDO_TIDAK_CUKUP');
        }

        await client.query('UPDATE users SET balance = balance - $1 WHERE id = $2', [
          chargeUser,
          Number(req.user.id),
        ]);

        const ins = await client.query(
          `INSERT INTO orders (
             user_id, service_id, service_name, idempotency_key,
             link, quantity, charge_user, cost_api, status, extra_params
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Pending', $9)
           RETURNING id`,
          [
            Number(req.user.id),
            service.service_id,
            service.name,
            idemKey,
            String(link).trim(),
            qty,
            chargeUser,
            costApi,
            JSON.stringify(extraParams),
          ]
        );
        return Number(ins.rows[0].id);
      });
    } catch (err) {
      if (err.message === 'SALDO_TIDAK_CUKUP') {
        return res.status(400).json({ error: 'Saldo Anda tidak mencukupi untuk pesanan ini.' });
      }
      throw err;
    }

    try {
      const providerPayload = {
        service: service.service_id,
        link: String(link).trim(),
        quantity: isPackage ? undefined : qty,
        idempotency_key: idemKey,
        ...extraParams,
      };
      const providerRes = await buzzer.createOrder(providerPayload);

      const updatedOrderRes = await query(
        `UPDATE orders
         SET provider_order_id = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [Number(providerRes.order), localOrderId]
      );
      const updatedUserRes = await query('SELECT balance FROM users WHERE id = $1', [
        Number(req.user.id),
      ]);

      return res.status(201).json({
        message: 'Pesanan berhasil dibuat.',
        order: mapOrderRow(updatedOrderRes.rows[0]),
        balance: Number(updatedUserRes.rows[0].balance),
      });
    } catch (err) {
      await withTransaction(async (client) => {
        await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [
          chargeUser,
          Number(req.user.id),
        ]);
        await client.query(
          `UPDATE orders
           SET status = 'Error', refund_amount = $1, error_message = $2, updated_at = NOW()
           WHERE id = $3`,
          [chargeUser, String(err.message || 'Gagal mengirim pesanan ke provider'), localOrderId]
        );
      });
      return res.status(502).json({
        error: `Pesanan gagal dikirim ke provider (saldo dikembalikan): ${err.message}`,
      });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const isAdminAll = req.user.role === 'admin' && req.query.scope === 'all';
    const { rows } = isAdminAll
      ? await query(
          `SELECT o.*, u.username, u.email
           FROM orders o
           JOIN users u ON u.id = o.user_id
           ORDER BY o.id DESC
           LIMIT 500`
        )
      : await query('SELECT * FROM orders WHERE user_id = $1 ORDER BY id DESC LIMIT 300', [
          Number(req.user.id),
        ]);

    res.json({ orders: rows.map(mapOrderRow) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/:id/sync', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE id = $1', [Number(req.params.id)]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
    if (req.user.role !== 'admin' && Number(order.user_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'Tidak memiliki akses ke pesanan ini.' });
    }
    if (!order.provider_order_id) {
      return res.status(400).json({ error: 'Pesanan belum memiliki ID provider.' });
    }

    const providerData = await buzzer.getOrderStatus(Number(order.provider_order_id));
    const updated = await applyProviderStatusUpdate(order, providerData);
    const userRes = await query('SELECT balance FROM users WHERE id = $1', [Number(req.user.id)]);
    res.json({ order: updated, balance: Number(userRes.rows[0].balance) });
  } catch (err) {
    res.status(502).json({ error: `Gagal sinkronisasi status: ${err.message}` });
  }
});

app.post('/api/orders/sync-batch', requireAuth, async (req, res) => {
  try {
    const { rows: activeOrders } = await query(
      `SELECT * FROM orders
       WHERE user_id = $1
         AND provider_order_id IS NOT NULL
         AND status IN ('Pending', 'Processing', 'In progress')
       ORDER BY id DESC
       LIMIT 100`,
      [Number(req.user.id)]
    );

    if (activeOrders.length === 0) {
      return res.json({ synced: 0, orders: [] });
    }

    const providerIds = activeOrders.map((o) => Number(o.provider_order_id));
    const batchRes = await buzzer.getBatchOrderStatus(providerIds);
    const updatedOrders = [];

    for (const order of activeOrders) {
      const pData = batchRes[String(order.provider_order_id)];
      if (pData && !pData.error) {
        updatedOrders.push(await applyProviderStatusUpdate(order, pData));
      }
    }

    const userRes = await query('SELECT balance FROM users WHERE id = $1', [Number(req.user.id)]);
    res.json({
      synced: updatedOrders.length,
      orders: updatedOrders,
      balance: Number(userRes.rows[0].balance),
    });
  } catch (err) {
    res.status(502).json({ error: `Gagal sinkronisasi batch: ${err.message}` });
  }
});

app.post('/api/orders/:id/refill', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE id = $1', [Number(req.params.id)]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
    if (req.user.role !== 'admin' && Number(order.user_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'Akses ditolak.' });
    }
    if (!order.provider_order_id) {
      return res.status(400).json({ error: 'Pesanan tidak memiliki ID provider.' });
    }

    const svcRes = await query('SELECT refill FROM services WHERE service_id = $1', [
      order.service_id,
    ]);
    if (!svcRes.rows[0] || svcRes.rows[0].refill !== 1) {
      return res.status(400).json({ error: 'Layanan ini tidak mendukung fitur refill.' });
    }

    const refillRes = await buzzer.requestRefill(Number(order.provider_order_id));
    const ins = await query(
      `INSERT INTO refills (order_id, user_id, provider_refill_id, status)
       VALUES ($1, $2, $3, 'Pending')
       RETURNING *`,
      [Number(order.id), Number(order.user_id), Number(refillRes.refill || 0)]
    );

    res.status(201).json({ message: 'Permintaan refill dikirim.', refill: ins.rows[0] });
  } catch (err) {
    res.status(502).json({ error: `Gagal meminta refill: ${err.message}` });
  }
});

app.get('/api/refills', requireAuth, async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT r.*, o.service_name, o.link, o.provider_order_id
       FROM refills r
       JOIN orders o ON o.id = r.order_id
       WHERE r.user_id = $1
       ORDER BY r.id DESC`,
      [Number(req.user.id)]
    );
    res.json({ refills: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/refills/:id/sync', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM refills WHERE id = $1', [Number(req.params.id)]);
    const refill = rows[0];
    if (!refill) return res.status(404).json({ error: 'Data refill tidak ditemukan.' });
    if (req.user.role !== 'admin' && Number(refill.user_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'Akses ditolak.' });
    }
    if (!refill.provider_refill_id) {
      return res.status(400).json({ error: 'ID refill provider tidak tersedia.' });
    }

    const statusRes = await buzzer.getRefillStatus(Number(refill.provider_refill_id));
    const nextStatus = String(statusRes.status || refill.status);
    const updated = await query(
      'UPDATE refills SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
      [nextStatus, Number(refill.id)]
    );
    res.json({ refill: updated.rows[0] });
  } catch (err) {
    res.status(502).json({ error: `Gagal cek status refill: ${err.message}` });
  }
});

app.post('/api/orders/:id/cancel', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE id = $1', [Number(req.params.id)]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
    if (req.user.role !== 'admin' && Number(order.user_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'Akses ditolak.' });
    }
    if (!order.provider_order_id) {
      return res.status(400).json({ error: 'Pesanan tidak memiliki ID provider.' });
    }

    const svcRes = await query('SELECT cancel FROM services WHERE service_id = $1', [
      order.service_id,
    ]);
    if (!svcRes.rows[0] || svcRes.rows[0].cancel !== 1) {
      return res.status(400).json({ error: 'Layanan ini tidak mendukung pembatalan otomatis.' });
    }

    const cancelRes = await buzzer.cancelOrders([Number(order.provider_order_id)]);
    res.json({ message: 'Permintaan pembatalan dikirim ke provider.', result: cancelRes });
  } catch (err) {
    res.status(502).json({ error: `Gagal membatalkan pesanan: ${err.message}` });
  }
});

// ---------------------------------------------------------------------------
// 4. Deposits & Payment Gateway Webhook (HMAC-SHA256 Idempotent)
// ---------------------------------------------------------------------------
function calcDepositFee(method, amount) {
  const m = String(method || '').toLowerCase();
  if (m.includes('qris')) return Math.ceil(amount * 0.007);
  if (m.includes('va') || m.includes('virtual')) return 2500;
  if (m.includes('dana') || m.includes('ovo') || m.includes('gopay')) return Math.ceil(amount * 0.015);
  return 0;
}

app.get('/api/deposits', requireAuth, async (req, res) => {
  try {
    const { rows } = await query(
      'SELECT * FROM deposits WHERE user_id = $1 ORDER BY id DESC LIMIT 100',
      [Number(req.user.id)]
    );
    res.json({ deposits: rows.map(mapDepositRow) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/deposits', requireAuth, async (req, res) => {
  try {
    const { method, amount } = req.body || {};
    const nominal = Number(amount);
    if (!method || !Number.isFinite(nominal) || nominal < 10000) {
      return res
        .status(400)
        .json({ error: 'Metode pembayaran wajib diisi dan nominal minimal Rp 10.000.' });
    }

    const fee = calcDepositFee(method, nominal);
    const totalPay = nominal + fee;
    const invoiceCode = `INV-${Date.now().toString().slice(-6)}-${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;

    const ins = await query(
      `INSERT INTO deposits (invoice_code, user_id, method, amount, fee, total_pay, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'Menunggu')
       RETURNING *`,
      [invoiceCode, Number(req.user.id), String(method), nominal, fee, totalPay]
    );

    res.status(201).json({ deposit: mapDepositRow(ins.rows[0]) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function settleDepositAtomic(invoiceCode, gatewayRef) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM deposits WHERE invoice_code = $1 FOR UPDATE',
      [invoiceCode]
    );
    const deposit = rows[0];
    if (!deposit) return { status: 'NOT_FOUND' };
    if (deposit.status === 'Berhasil') {
      return { status: 'ALREADY_SETTLED', deposit: mapDepositRow(deposit) };
    }
    if (deposit.status !== 'Menunggu') {
      return { status: 'INVALID_STATE', deposit: mapDepositRow(deposit) };
    }

    const upd = await client.query(
      `UPDATE deposits
       SET status = 'Berhasil', gateway_ref = $1, paid_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [String(gatewayRef || ''), Number(deposit.id)]
    );

    await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [
      Number(deposit.amount),
      Number(deposit.user_id),
    ]);

    return { status: 'SETTLED', deposit: mapDepositRow(upd.rows[0]) };
  });
}

app.post('/api/webhook/payment', async (req, res) => {
  try {
    const sigHeader = String(
      req.headers['x-signature'] || req.headers['x-callback-signature'] || ''
    ).trim();
    const payloadBytes = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    const expectedSig = crypto
      .createHmac('sha256', PAYMENT_WEBHOOK_SECRET || 'fallback_webhook_secret')
      .update(payloadBytes)
      .digest('hex');

    if (
      !sigHeader ||
      sigHeader.length !== expectedSig.length ||
      !crypto.timingSafeEqual(Buffer.from(sigHeader), Buffer.from(expectedSig))
    ) {
      return res.status(401).json({ error: 'Signature webhook tidak valid.' });
    }

    const { invoice_code, status, gateway_ref } = req.body || {};
    if (!invoice_code) {
      return res.status(400).json({ error: 'invoice_code wajib ada di payload webhook.' });
    }

    const normStatus = String(status || '').toUpperCase();
    if (['PAID', 'SETTLED', 'BERHASIL', 'SUCCESS'].includes(normStatus)) {
      const result = await settleDepositAtomic(String(invoice_code), gateway_ref);
      if (result.status === 'NOT_FOUND') {
        return res.status(404).json({ error: 'Invoice tidak ditemukan.' });
      }
      return res.json({ ok: true, result: result.status, deposit: result.deposit });
    }

    if (['EXPIRED', 'FAILED', 'CANCELED', 'DIBATALKAN'].includes(normStatus)) {
      await query(
        `UPDATE deposits SET status = 'Dibatalkan' WHERE invoice_code = $1 AND status = 'Menunggu'`,
        [String(invoice_code)]
      );
      return res.json({ ok: true, result: 'CANCELED' });
    }

    res.json({ ok: true, result: 'IGNORED' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 5. Tickets & Statistik Konsumen
// ---------------------------------------------------------------------------
app.get('/api/tickets', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM tickets WHERE user_id = $1 ORDER BY id DESC', [
      Number(req.user.id),
    ]);
    res.json({ tickets: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tickets', requireAuth, async (req, res) => {
  try {
    const { subject, category, message } = req.body || {};
    if (!subject || !message) {
      return res.status(400).json({ error: 'Subjek dan pesan tiket wajib diisi.' });
    }

    const ins = await query(
      `INSERT INTO tickets (user_id, subject, category, message, status)
       VALUES ($1, $2, $3, $4, 'Menunggu balasan')
       RETURNING *`,
      [Number(req.user.id), String(subject).trim(), String(category || 'Pesanan'), String(message).trim()]
    );

    res.status(201).json({ ticket: ins.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stats', requireAuth, async (req, res) => {
  try {
    const startDate = req.query.start_date || '2000-01-01';
    const endDate = req.query.end_date || '2099-12-31';

    const [ordersRes, depositsRes, ticketsRes, refillsRes] = await Promise.all([
      query(
        `SELECT * FROM orders
         WHERE user_id = $1 AND created_at::date >= $2::date AND created_at::date <= $3::date
         ORDER BY created_at ASC`,
        [Number(req.user.id), startDate, endDate]
      ),
      query(
        `SELECT * FROM deposits
         WHERE user_id = $1 AND created_at::date >= $2::date AND created_at::date <= $3::date`,
        [Number(req.user.id), startDate, endDate]
      ),
      query(
        `SELECT * FROM tickets
         WHERE user_id = $1 AND created_at::date >= $2::date AND created_at::date <= $3::date`,
        [Number(req.user.id), startDate, endDate]
      ),
      query(
        `SELECT COUNT(*)::int AS cnt FROM refills
         WHERE user_id = $1 AND created_at::date >= $2::date AND created_at::date <= $3::date`,
        [Number(req.user.id), startDate, endDate]
      ),
    ]);

    const orders = ordersRes.rows;
    const deposits = depositsRes.rows;
    const tickets = ticketsRes.rows;

    let totalSpendAfterRefund = 0;
    let totalRefund = 0;
    let refundedOrdersCount = 0;
    let totalUnits = 0;

    const statusBreakdown = {
      Completed: 0,
      Partial: 0,
      Canceled: 0,
      Error: 0,
      'In progress': 0,
      Processing: 0,
      Pending: 0,
    };

    const serviceAgg = {};
    const dailyAgg = {};

    for (const o of orders) {
      const chargeUser = Number(o.charge_user);
      const refundAmt = Number(o.refund_amount);
      const netSpend = Math.max(0, chargeUser - refundAmt);
      totalSpendAfterRefund += netSpend;
      totalRefund += refundAmt;
      if (refundAmt > 0) refundedOrdersCount += 1;
      totalUnits += Number(o.quantity);

      statusBreakdown[o.status] = (statusBreakdown[o.status] || 0) + 1;

      if (!serviceAgg[o.service_id]) {
        serviceAgg[o.service_id] = {
          service_id: o.service_id,
          service_name: o.service_name,
          order_count: 0,
          unit_total: 0,
        };
      }
      serviceAgg[o.service_id].order_count += 1;
      serviceAgg[o.service_id].unit_total += Number(o.quantity);

      const dayKey = new Date(o.created_at).toISOString().slice(0, 10);
      if (!dailyAgg[dayKey]) {
        dailyAgg[dayKey] = { date: dayKey, orders: 0, spend: 0, refund: 0 };
      }
      dailyAgg[dayKey].orders += 1;
      dailyAgg[dayKey].spend += netSpend;
      dailyAgg[dayKey].refund += refundAmt;
    }

    const topServices = Object.values(serviceAgg)
      .sort((a, b) => b.order_count - a.order_count || b.unit_total - a.unit_total)
      .slice(0, 10);

    res.json({
      total_orders: orders.length,
      total_spend_after_refund: totalSpendAfterRefund,
      refunded_orders_count: refundedOrdersCount,
      total_refund: totalRefund,
      total_units: totalUnits,
      status_breakdown: statusBreakdown,
      daily_trend: Object.values(dailyAgg),
      top_services: topServices,
      deposit_summary: {
        total_success_amount: deposits
          .filter((d) => d.status === 'Berhasil')
          .reduce((acc, d) => acc + Number(d.amount), 0),
        success: deposits.filter((d) => d.status === 'Berhasil').length,
        pending: deposits.filter((d) => d.status === 'Menunggu').length,
        canceled: deposits.filter((d) => d.status === 'Dibatalkan').length,
      },
      ticket_summary: {
        waiting: tickets.filter((t) => t.status === 'Menunggu balasan').length,
        replied: tickets.filter((t) => t.status === 'Sudah dibalas').length,
        closed: tickets.filter((t) => t.status === 'Ditutup').length,
      },
      refills_count: refillsRes.rows[0].cnt,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 6. Admin Endpoints
// ---------------------------------------------------------------------------
app.get('/api/admin/provider-balance', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const data = await buzzer.getBalance();
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: `Gagal cek saldo BuzzerPanel: ${err.message}` });
  }
});

app.post('/api/admin/services/sync', requireAuth, requireAdmin, async (req, res) => {
  try {
    const markupPercent = Number(
      req.body?.markup_percent ?? (await getSetting('markup_percent', '25'))
    );
    const providerServices = await buzzer.getServices();
    if (!Array.isArray(providerServices)) {
      return res.status(502).json({ error: 'Format respons layanan BuzzerPanel tidak valid.' });
    }

    await withTransaction(async (client) => {
      for (const s of providerServices) {
        const costRate = Math.ceil(Number(s.rate || 0));
        const sellRate = Math.ceil(costRate * (1 + markupPercent / 100));
        await client.query(
          `INSERT INTO services (
             service_id, name, category, type, cost_rate, sell_rate,
             min, max, refill, refill_days, cancel, description, average_time, is_active, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1, NOW())
           ON CONFLICT(service_id) DO UPDATE SET
             name = EXCLUDED.name,
             category = EXCLUDED.category,
             type = EXCLUDED.type,
             cost_rate = EXCLUDED.cost_rate,
             sell_rate = EXCLUDED.sell_rate,
             min = EXCLUDED.min,
             max = EXCLUDED.max,
             refill = EXCLUDED.refill,
             refill_days = EXCLUDED.refill_days,
             cancel = EXCLUDED.cancel,
             description = EXCLUDED.description,
             average_time = EXCLUDED.average_time,
             updated_at = NOW()`,
          [
            Number(s.service),
            String(s.name || ''),
            String(s.category || 'Lainnya'),
            String(s.type || 'Default'),
            costRate,
            sellRate,
            Number(s.min || 10),
            Number(s.max || 10000),
            s.refill ? 1 : 0,
            Number(s.refill_days || 0),
            s.cancel ? 1 : 0,
            String(s.description || ''),
            String(s.average_time || s['average_time*'] || '-'),
          ]
        );
      }
    });

    res.json({
      message: `Berhasil sinkronisasi ${providerServices.length} layanan dari BuzzerPanel.`,
      count: providerServices.length,
      markup_percent: markupPercent,
    });
  } catch (err) {
    res.status(502).json({ error: `Gagal sinkronisasi layanan: ${err.message}` });
  }
});

app.patch('/api/admin/services/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const serviceId = Number(req.params.id);
    const { rows } = await query('SELECT * FROM services WHERE service_id = $1', [serviceId]);
    const existing = rows[0];
    if (!existing) return res.status(404).json({ error: 'Layanan tidak ditemukan.' });

    const { sell_rate, is_active, name, category } = req.body || {};
    const upd = await query(
      `UPDATE services
       SET sell_rate = $1, is_active = $2, name = $3, category = $4, updated_at = NOW()
       WHERE service_id = $5
       RETURNING *`,
      [
        sell_rate !== undefined ? Number(sell_rate) : Number(existing.sell_rate),
        is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
        name !== undefined ? String(name) : existing.name,
        category !== undefined ? String(category) : existing.category,
        serviceId,
      ]
    );

    res.json({ service: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/settings', requireAuth, requireAdmin, async (_req, res) => {
  try {
    res.json({
      markup_percent: Number(await getSetting('markup_percent', '25')),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/settings/margin', requireAuth, requireAdmin, async (req, res) => {
  try {
    const markup = Number(req.body?.markup_percent);
    const recalculate = Boolean(req.body?.recalculate);
    if (!Number.isFinite(markup) || markup < 0 || markup > 500) {
      return res.status(400).json({ error: 'Margin harus berada antara 0% hingga 500%.' });
    }

    await setSetting('markup_percent', markup);

    if (recalculate) {
      await query('UPDATE services SET sell_rate = CEIL(cost_rate * (1 + $1::numeric / 100))', [
        markup,
      ]);
    }

    res.json({ message: 'Margin default berhasil diperbarui.', markup_percent: markup });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/users', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { rows } = await query(
      'SELECT id, username, email, full_name, role, status, balance, created_at FROM users ORDER BY id DESC'
    );
    res.json({ users: rows.map(sanitizeUser) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/balance', requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const delta = Number(req.body?.amount);
    if (!Number.isFinite(delta) || delta === 0) {
      return res.status(400).json({ error: 'Nominal penyesuaian saldo tidak valid.' });
    }

    const { rows } = await query('SELECT * FROM users WHERE id = $1', [userId]);
    const user = rows[0];
    if (!user) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });

    const nextBalance = Math.max(0, Number(user.balance) + delta);
    const upd = await query('UPDATE users SET balance = $1 WHERE id = $2 RETURNING *', [
      nextBalance,
      userId,
    ]);

    res.json({ user: sanitizeUser(upd.rows[0]) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { status } = req.body || {};
    if (!['active', 'suspended'].includes(status)) {
      return res.status(400).json({ error: 'Status harus active atau suspended.' });
    }

    const upd = await query('UPDATE users SET status = $1 WHERE id = $2 RETURNING *', [
      status,
      userId,
    ]);
    if (!upd.rows[0]) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });

    res.json({ user: sanitizeUser(upd.rows[0]) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/deposits', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { rows } = await query(
      `SELECT d.*, u.username, u.email
       FROM deposits d
       JOIN users u ON u.id = d.user_id
       ORDER BY d.id DESC`
    );
    res.json({ deposits: rows.map(mapDepositRow) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/deposits/:id/approve', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM deposits WHERE id = $1', [Number(req.params.id)]);
    const deposit = rows[0];
    if (!deposit) return res.status(404).json({ error: 'Deposit tidak ditemukan.' });

    const result = await settleDepositAtomic(
      deposit.invoice_code,
      `MANUAL-ADMIN-${req.user.id}`
    );
    if (result.status === 'ALREADY_SETTLED') {
      return res.status(400).json({ error: 'Deposit ini sudah disetujui sebelumnya.' });
    }
    res.json({ message: 'Deposit disetujui dan saldo ditambahkan.', deposit: result.deposit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/deposits/:id/reject', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM deposits WHERE id = $1', [Number(req.params.id)]);
    const deposit = rows[0];
    if (!deposit) return res.status(404).json({ error: 'Deposit tidak ditemukan.' });
    if (deposit.status !== 'Menunggu') {
      return res.status(400).json({ error: 'Hanya deposit berstatus Menunggu yang dapat ditolak.' });
    }

    const upd = await query(
      `UPDATE deposits SET status = 'Dibatalkan' WHERE id = $1 RETURNING *`,
      [Number(deposit.id)]
    );
    res.json({ message: 'Deposit ditolak.', deposit: mapDepositRow(upd.rows[0]) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/tickets', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { rows } = await query(
      `SELECT t.*, u.username, u.email
       FROM tickets t
       JOIN users u ON u.id = t.user_id
       ORDER BY t.id DESC`
    );
    res.json({ tickets: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/tickets/:id/reply', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM tickets WHERE id = $1', [Number(req.params.id)]);
    const ticket = rows[0];
    if (!ticket) return res.status(404).json({ error: 'Tiket tidak ditemukan.' });

    const { reply, status } = req.body || {};
    const upd = await query(
      `UPDATE tickets
       SET reply = $1, status = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [String(reply || ticket.reply), status || 'Sudah dibalas', Number(ticket.id)]
    );

    res.json({ ticket: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/orders/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE id = $1', [Number(req.params.id)]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });

    const { status, remains } = req.body || {};
    if (!status) return res.status(400).json({ error: 'Status baru wajib diisi.' });

    const updated = await applyProviderStatusUpdate(order, {
      status,
      remains: remains !== undefined ? Number(remains) : order.remains,
      start_count: order.start_count,
    });

    res.json({ message: 'Status pesanan diperbarui oleh admin.', order: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fallback SPA
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

if (require.main === module) {
  initDb()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`indobuzzer full-stack server berjalan di http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Gagal inisialisasi database:', err);
      process.exit(1);
    });
}

module.exports = app;
