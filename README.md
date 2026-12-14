# indobuzzer — Full-Stack SMM Panel (Supabase + Vercel + BuzzerPanel API v2)

Backend Node.js + Express + **Supabase (PostgreSQL)** yang terintegrasi dengan **BuzzerPanel API v2** dan siap di-deploy ke **Vercel** dalam satu project.

## Struktur Proyek

```
indobuzzer-fullstack/
├── api/
│   └── index.js          # Entrypoint Serverless Function Vercel
├── public/
│   ├── assets/           # Gambar QRIS resmi MASDAM - FOOD
│   └── index.html        # Frontend indobuzzer (Neo-Brutalism)
├── src/
│   ├── buzzerpanel.js    # Client BuzzerPanel API v2
│   ├── db.js             # Koneksi PostgreSQL Supabase (pg Pool) & seed awal
│   └── server.js         # REST API, Auth JWT, Webhook HMAC-SHA256, & Rute Admin
├── supabase/
│   └── schema.sql        # Skema PostgreSQL (otomatis dibuat atau jalankan manual)
├── .env.example          # Template environment variables
├── package.json
└── vercel.json           # Routing API & static frontend untuk Vercel
```

## Panduan Deploy ke Vercel + Supabase

### 1. Siapkan Database di Supabase
1. Buat project baru di [supabase.com](https://supabase.com).
2. Buka menu **Project Settings → Database → Connection string → URI**.
3. Pilih mode **Transaction Pooler (port 6543)** agar cocok untuk *serverless* Vercel, lalu salin URI-nya (ganti `[YOUR-PASSWORD]` dengan password database Anda).
   *(Opsional: Anda juga bisa menempel isi `supabase/schema.sql` ke **SQL Editor** Supabase, atau membiarkan backend membuatnya otomatis saat pertama kali diakses.)*

### 2. Push ke GitHub & Import ke Vercel
1. Ekstrak `indobuzzer-fullstack.zip` lalu upload ke repositori GitHub Anda (`.gitignore` sudah mengecualikan `.env` dan `node_modules`).
2. Buka [vercel.com](https://vercel.com) → **Add New Project** → pilih repositori tersebut.
3. Di menu **Environment Variables**, tambahkan variabel berikut:
   - `NODE_ENV` = `production`
   - `DATABASE_URL` = *(URI Transaction Pooler Supabase Anda)*
   - `BUZZERPANEL_API_URL` = `https://buzzerpanel.id/api/v2`
   - `BUZZERPANEL_API_KEY` = `D3a702021872fd98857cbbecf7605d86ef10fc01`
   - `JWT_SECRET` = *(string acak minimal 32 karakter)*
   - `PAYMENT_WEBHOOK_SECRET` = *(secret webhook payment gateway Anda)*
   - `MARKUP_PERCENT` = `25`
   - `CORS_ORIGIN` = `https://nama-domain-vercel-anda.vercel.app`
4. Klik **Deploy**.

### 3. Aktivasi Awal Setelah Deploy
1. Buka `https://nama-project.vercel.app/api/health` untuk memastikan status `{"ok": true, "db": "supabase-postgres"}`.
2. Login sebagai Admin (`admin@brutal.smm` / `admin123`), lalu klik **Sync Layanan API** di Admin Panel untuk menarik seluruh layanan BuzzerPanel v2 ke Supabase.
3. Segera ganti password Admin bawaan di database Supabase.
