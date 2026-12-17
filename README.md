# Smart Package Box — Backend + Dashboard

Backend **Express + MQTT broker Aedes** untuk Smart Package Box. Menangani:

- **OTP kurir** — kode 6 digit, hash HMAC-SHA256, TTL, sekali pakai, batas
  percobaan, dan rate limit.
- **Alur paket** — verifikasi OTP dari keypad → sesi → validasi berat load cell →
  selesai/timeout/cancel.
- **Kontrol box** — unlock darurat, lock, tare, kalibrasi, reboot lewat MQTT.
- **Log akses & event** — granted/denied beserta alasan, riwayat sesi, riwayat
  event per device.
- **Notifikasi WhatsApp (Baileys)** — OTP ke kurir dan notifikasi paket ke
  pemilik. Nonaktif secara default; kegagalan WhatsApp tidak menggagalkan alur.
- **Dashboard Tailwind** — monitoring berat, pintu, kunci, OTP, sesi, dan log
  akses.
- **Kompatibilitas lama** — topik `iot/loadcell`, `iot/relay/<deviceId>/*`, dan
  endpoint REST lama tetap berfungsi.

## Kebutuhan

- Node.js **>= 20**
- Client MQTT: ESP32, `mqtt.js`, MQTTX, atau `mosquitto_pub/sub`
- ESP32 + HX711 + keypad 4x4 + solenoid (device sungguhan, tanpa sensor pintu)

## Instalasi

```bash
npm install
```

Jika `.env` belum ada:

```bash
copy .env.example .env   # Windows
# cp .env.example .env   # Linux/macOS
```

Untuk production, wajib isi `OTP_HASH_SECRET` (string acak panjang), kredensial
MQTT, dan `API_KEY` bila API diekspos.

## Menjalankan

```bash
npm run dev     # development + auto reload (nodemon)
npm start       # production
```

Saat berjalan:

- Dashboard: `http://localhost:3000`
- REST API: `http://localhost:3000/api`
- MQTT TCP: `mqtt://localhost:1883`
- MQTT WebSocket (opsional): `ws://localhost:8083/mqtt`

## Deploy dengan Docker

Prasyarat: [Docker](https://docs.docker.com/get-docker/) + Docker Compose.

```bash
# 1. (Opsional) siapkan env untuk production
cp .env.example .env
# lalu edit .env (minimal ganti MQTT_PASSWORD dan OTP_HASH_SECRET)

# 2. Build & jalankan
docker compose up --build -d
```

Itu saja. Service akan jalan di:

- Dashboard/API: `http://localhost:3000`
- MQTT TCP Aedes: `mqtt://127.0.0.1:1883` (loopback, dipakai bridge Mosquitto)
- MQTT WebSocket: `ws://127.0.0.1:8083/mqtt` (aktifkan dengan `MQTT_WS_ENABLED=true`)

Untuk akses ESP32 via WSS/LAN, ikuti panduan `mosquitto/README.md`: ESP32 →
Cloudflare Tunnel → Mosquitto `127.0.0.1:9001` → bridge → Aedes loopback.

Perintah berguna:

```bash
docker compose logs -f app      # lihat log
docker compose ps               # status container
docker compose down             # stop
docker compose down -v          # stop + hapus volume sesi WhatsApp
```

Catatan Docker:
- `docker-compose.yml` sudah punya default aman untuk boot (`MQTT_USERNAME/PASSWORD`, `OTP_HASH_SECRET`). **Ganti nilai-nilai ini di `.env` sebelum diekspos ke publik.**
- Sesi WhatsApp/Baileys disimpan di named volume `sessions_data` sehingga tetap ada saat container di-restart.
- Port host bisa diubah lewat env: `HTTP_PORT`, `MQTT_TCP_PORT`, `MQTT_WS_PORT` (contoh: `HTTP_PORT=8080 docker compose up --build -d`). Port MQTT Aedes/WS sengaja dibind hanya di `127.0.0.1`; port 1883 untuk LAN dipakai Mosquitto pada `192.168.1.200` (lihat `mosquitto/README.md`).
- Jika WhatsApp diaktifkan (`WHATSAPP_ENABLED=true`), login QR/pairing dilakukan lewat log container (`docker compose logs -f app`).

### Build CSS dashboard

`public/styles.css` sudah di-commit, jadi demo bisa langsung jalan. Setelah
mengubah `public/index.html` atau `public/input.css`:

```bash
npm run build:css     # build sekali, minified
npm run watch:css     # rebuild otomatis saat development
```

Saat development, jalankan `npm run watch:css` di terminal terpisah dari
`npm run dev`.

### Mengaktifkan WhatsApp

```env
WHATSAPP_ENABLED=true
OWNER_WHATSAPP_NUMBER=628xxxxxxxxxx
NOTIFY_OWNER_ON_PACKAGE=true
```

Login Baileys lewat QR di terminal (atau pairing code bila
`USE_PAIRING_CODE=true`). Status koneksi juga dipublish retained ke
`iot/whatsapp/status` dan ditampilkan di dashboard. Jika WhatsApp belum
terhubung, notifikasi paket disimpan berstatus `pending`/`failed` dan bisa
dikirim ulang dari dashboard.

## Alur Smart Package Box

```text
Dashboard: POST /api/otp
   │ kode OTP (plaintext hanya di response ini)
   ▼
Kurir ketik OTP di keypad → device publish iot/box/<id>/access/request
   │
   ▼
Backend verifikasi (hash + TTL + attempts + single-use)
   │ granted  → buat sesi, publish access/result + sessionId
   │ denied   → publish reason (INVALID_CODE, EXPIRED, ...)
   ▼
Device buka solenoid → event unlocked (pintu tetap terbuka)
   ▼
Kurir taruh paket, tunggu stabil → tekan D
   ▼
Device kirim flow_completed (berat ≥ minimum) lalu langsung locked
   ▼
Backend selesaikan sesi → WhatsApp ke pemilik (jika aktif)
   ▼
Device kembali IDLE (tanpa sensor pintu)
```

Alasan akses yang dipakai backend: `OK`, `INVALID_CODE`, `EXPIRED`,
`ALREADY_USED`, `REVOKED`, `NO_ACTIVE_OTP`, `TOO_MANY_ATTEMPTS`, `RATE_LIMITED`,
`INVALID_DEVICE_ID`.

## MQTT

### Koneksi & autentikasi

| Transport | URL | Aktif jika |
| --- | --- | --- |
| TCP | `mqtt://<host>:1883` | `MQTT_ENABLED=true` |
| WebSocket | `ws://<host>:8083/mqtt` | `MQTT_WS_ENABLED=true` |

- Isi `MQTT_USERNAME` + `MQTT_PASSWORD` untuk mewajibkan login.
- Jika `MQTT_PASSWORD` kosong tetapi `API_KEY` diisi, `API_KEY` dipakai sebagai
  password.
- Tanpa kredensial sama sekali, broker hanya mengizinkan anonymous saat
  `NODE_ENV=development`.
- Client dengan username/client id berawalan `admin-` mendapat akses penuh.

### Topik

Semua topik memakai prefix `MQTT_TOPIC_PREFIX` (default `iot`).

#### Load cell (legacy, tetap didukung)

| Topik | Arah | QoS | Retain |
| --- | --- | --- | --- |
| `iot/loadcell` | device → server | 0/1 | tidak |
| `iot/loadcell/<deviceId>` | device → server | 0/1 | tidak |
| `iot/loadcell/ack/<deviceId>` | server → device | 1 | tidak |
| `iot/loadcell/latest/<deviceId>` | server → device | 1 | ya |

#### Relay (legacy, tetap didukung)

| Topik | Arah | QoS | Retain |
| --- | --- | --- | --- |
| `iot/relay/<deviceId>/set` | server → device | 1 | tidak |
| `iot/relay/<deviceId>/state` | device → server | 1 | ya |
| `iot/relay/<deviceId>/ack` | device → server | 1 | tidak |

#### Smart Package Box

| Topik | Arah | QoS | Retain |
| --- | --- | --- | --- |
| `iot/box/<deviceId>/access/request` | device → server | 1 | tidak |
| `iot/box/<deviceId>/access/result` | server → device | 1 | tidak |
| `iot/box/<deviceId>/event` | device → server | 1 | tidak |
| `iot/box/<deviceId>/status` | device → server | 1 | ya |
| `iot/box/<deviceId>/command` | server → device | 1 | tidak |
| `iot/box/<deviceId>/command/ack` | device → server | 1 | tidak |
| `iot/whatsapp/status` | server → semua | 1 | ya |

### Payload box

`access/request` (device → server):

```json
{ "requestId": "req-1", "deviceId": "esp32-package-box-01", "code": "123456" }
```

`access/result` (server → device):

```json
{
  "requestId": "req-1",
  "granted": true,
  "reason": "OK",
  "sessionId": "b753bad5-a9af-46fa-a67c-c2b5845cd7e4",
  "expiresAt": "2026-12-10T10:05:00.000Z",
  "attemptsLeft": 3
}
```

`event` (device → server):

```json
{
  "deviceId": "esp32-package-box-01",
  "sessionId": "b753bad5-a9af-46fa-a67c-c2b5845cd7e4",
  "type": "locked",
  "weight": 1250.0,
  "unit": "g",
  "door": "closed",
  "lock": "locked",
  "meta": { "firmware": "2.0.0" }
}
```

Firmware baru mengirim `flow_completed` (berat, pintu masih terbuka) lalu
`locked` (pintu tertutup) dalam satu rangkaian saat kurir menekan `D`.

Tipe event firmware baru: `unlocked`, `flow_completed`, `locked`,
`flow_cancelled`, `error`. Backend juga masih menerima `door_opened`,
`package_placed`, dan `door_closed` untuk firmware lama. `flow_cancelled` boleh
membawa `reason` (mis. `FLOW_TIMEOUT` → sesi ditandai `timeout`).

`status` (retained, heartbeat ±10 detik):

```json
{
  "deviceId": "esp32-package-box-01",
  "door": "closed",
  "lock": "locked",
  "weight": 0,
  "unit": "g",
  "state": "IDLE",
  "sessionId": null,
  "calibrationFactor": 101.785,
  "firmware": "2.0.0"
}
```

`command` (server → device):

```json
{ "requestId": "cmd-1", "command": "unlock", "source": "web" }
```

| Command | Payload tambahan | Keterangan |
| --- | --- | --- |
| `unlock` | — | buka darurat; tercatat di access log |
| `lock` | — | kunci sekarang |
| `tare` | — | tare load cell |
| `set_calibration` | `factor` | simpan faktor ke NVS device |
| `reboot` | — | restart ESP32 |

`command/ack`:

```json
{ "requestId": "cmd-1", "command": "unlock", "success": true }
```

Ack gagal membawa `error` (`BUSY`, `INVALID_FACTOR`, `INVALID_COMMAND`, ...).

### Payload sample load cell

```json
{
  "deviceId": "esp32-package-box-01",
  "weight": 1234.5,
  "unit": "g",
  "raw": 8388607,
  "meta": { "firmware": "2.0.0" }
}
```

Aturan utama: `weight` wajib angka valid; `deviceId` 1–64 karakter
(`A-Z a-z 0-9 . _ : -`), fallback ke deviceId dari topik/client id. Payload
maksimal `LOADCELL_MAX_PAYLOAD_BYTES` dan dibatasi
`LOADCELL_RATE_LIMIT_PER_MINUTE`.

### ACL

Client non-admin (`client.id` = `deviceId`):

- **boleh publish** `iot/loadcell`, `iot/loadcell/<deviceId>`,
  `iot/relay/<deviceId>/state|ack`, dan
  `iot/box/<deviceId>/access/request|event|status|command/ack` — hanya untuk
  device miliknya sendiri.
- **boleh subscribe** `iot/loadcell/ack/#`, `iot/loadcell/latest/#`,
  `iot/relay/<deviceId>/set`, `iot/box/<deviceId>/access/result`, dan
  `iot/box/<deviceId>/command`.
- **ditolak** untuk `#`, `$SYS/#`, topik ack/latest (spoofing), dan topik
  device lain.

> **Penting:** ACL mencocokkan `client id` MQTT dengan `<deviceId>`. Firmware
> harus memakai `MQTT_DEVICE_ID` sebagai MQTT client id, bukan MAC/acak.

### Catatan keamanan

- Port `1883` plaintext. Jangan ekspos ke internet; gunakan firewall/VPN.
- Selalu isi kredensial broker di production.
- Kode OTP tidak pernah disimpan plaintext di backend; hanya hash + masked.
- Jangan bagikan `.env`.

## REST API

Semua endpoint `/api` dilindungi `x-api-key` jika `API_KEY` diisi.

### Status

| Method | Endpoint | Keterangan |
| --- | --- | --- |
| GET | `/health` | Health check + ringkasan MQTT/box/OTP |
| GET | `/api/info` | Info API + topik MQTT (tanpa API key) |
| GET | `/api/status` | Status server, WhatsApp, OTP, box |
| GET | `/api/mqtt/status` | Status broker + metrik + topik |

### OTP

| Method | Endpoint | Body / Query |
| --- | --- | --- |
| POST | `/api/otp` | `{ deviceId, ttlSeconds?, maxAttempts?, courierName?, courierPhone?, sendWhatsApp? }` |
| GET | `/api/otp` | `?deviceId=&status=&limit=` |
| GET | `/api/otp/:id` | — |
| POST | `/api/otp/:id/revoke` | — |

Kode penuh hanya dikembalikan **sekali** di response `POST /api/otp` (field
`data.code`). Response berikutnya hanya `codeMasked`.

### Box & sesi

| Method | Endpoint | Body / Query |
| --- | --- | --- |
| GET | `/api/box/devices` | gabungan device box + relay + load cell |
| GET | `/api/box/:deviceId` | detail + sesi/event terakhir |
| GET | `/api/box/:deviceId/sessions` | `?limit=` |
| GET | `/api/box/:deviceId/events` | `?limit=` |
| GET | `/api/access-logs` | `?deviceId=&result=&limit=` |
| POST | `/api/box/:deviceId/unlock` | `{ reason? }` — buka darurat |
| POST | `/api/box/:deviceId/lock` | — |
| POST | `/api/box/:deviceId/calibrate` | `{ factor }` atau `{ knownWeight, raw }` |
| POST | `/api/box/:deviceId/tare` | — |

### WhatsApp & notifikasi

| Method | Endpoint | Body |
| --- | --- | --- |
| GET | `/api/whatsapp/status` | — |
| POST | `/api/whatsapp/send` | `{ to, message }` |
| POST | `/api/notifications/:sessionId/resend` | — |

`POST /api/whatsapp/send` mengembalikan **503** `WHATSAPP_UNAVAILABLE` bila
WhatsApp belum terhubung. Resend notifikasi paket aman dipanggil berulang.

### Load cell & relay (legacy)

| Method | Endpoint |
| --- | --- |
| GET | `/api/loadcell/latest?deviceId=` |
| GET | `/api/loadcell/history?deviceId=&limit=` |
| GET | `/api/loadcell/devices` |
| GET | `/api/loadcell/stats` |
| GET | `/api/relay/devices` |
| GET | `/api/relay/:deviceId` |
| GET | `/api/relay/stats` |
| POST | `/api/relay/:deviceId` — `{ "state": "on" \| "off" \| "toggle" }` |

Contoh:

```bash
# Buat OTP
curl -X POST "http://localhost:3000/api/otp" \
  -H "Content-Type: application/json" \
  -d '{"deviceId":"esp32-package-box-01","courierName":"JNE","courierPhone":"62812..."}'

# Buka darurat
curl -X POST "http://localhost:3000/api/box/esp32-package-box-01/unlock" \
  -H "Content-Type: application/json" \
  -d '{"reason":"EMERGENCY_UNLOCK"}'

# Kalibrasi dua titik
curl -X POST "http://localhost:3000/api/box/esp32-package-box-01/calibrate" \
  -H "Content-Type: application/json" \
  -d '{"knownWeight":1000,"raw":101785}'

# Riwayat sesi & log akses
curl "http://localhost:3000/api/box/esp32-package-box-01/sessions?limit=20"
curl "http://localhost:3000/api/access-logs?deviceId=esp32-package-box-01&limit=20"
```

## Environment Variables

| Variable | Default | Keterangan |
| --- | --- | --- |
| `PORT` | `3000` | Port Express |
| `NODE_ENV` | `development` | Mode aplikasi |
| `CORS_ORIGIN` | `*` | Origin diizinkan, pisahkan koma |
| `API_KEY` | _(kosong)_ | Jika diisi, `/api` wajib `x-api-key` |
| `SESSION_DIR` | `./sessions` | Folder sesi Baileys |
| `DEFAULT_COUNTRY_CODE` | `62` | Normalisasi nomor lokal |
| `USE_PAIRING_CODE` | `false` | Login WA tanpa QR |
| `WHATSAPP_NUMBER` | _(kosong)_ | Nomor untuk pairing code |
| `WHATSAPP_ENABLED` | `false` | Aktifkan Baileys |
| `OWNER_WHATSAPP_NUMBER` | _(kosong)_ | Penerima notifikasi paket |
| `NOTIFY_OWNER_ON_PACKAGE` | `true` | Kirim notifikasi paket |
| `OTP_LENGTH` | `6` | Panjang OTP (4–8) |
| `OTP_TTL_SECONDS` | `300` | Masa berlaku OTP |
| `OTP_MAX_ATTEMPTS` | `5` | Batas percobaan per OTP |
| `OTP_HASH_SECRET` | _(kosong)_ | Secret HMAC; wajib di production |
| `OTP_RATE_LIMIT_PER_MINUTE` | `10` | Batas verifikasi per device |
| `PACKAGE_MIN_WEIGHT_G` | `50` | Berat minimum paket |
| `PACKAGE_WEIGHT_STABLE_MS` | `1500` | Lama berat harus stabil |
| `PACKAGE_FLOW_TIMEOUT_MS` | `600000` | Timeout total alur |
| `LOADCELL_DEFAULT_FACTOR` | `101.785` | Faktor fallback |
| `LOADCELL_MIN_FACTOR` | `0.001` | Batas bawah faktor |
| `LOADCELL_MAX_FACTOR` | `1000000` | Batas atas faktor |
| `LOG_LEVEL` | `warn` | Level log Pino |
| `MQTT_ENABLED` | `true` | Aktifkan broker |
| `MQTT_HOST` | `0.0.0.0` | Bind address |
| `MQTT_PORT` | `1883` | Port TCP |
| `MQTT_WS_ENABLED` | `false` | MQTT over WebSocket |
| `MQTT_WS_PORT` | `8083` | Port WebSocket |
| `MQTT_WS_PATH` | `/mqtt` | Path WebSocket |
| `MQTT_USERNAME` | _(kosong)_ | Username broker |
| `MQTT_PASSWORD` | _(kosong)_ | Password; fallback `API_KEY` |
| `MQTT_TOPIC_PREFIX` | `iot` | Prefix topik |
| `MQTT_HEARTBEAT_MS` | `30000` | Heartbeat broker |
| `MQTT_MAX_CLIENTS` | `500` | Batas client |
| `MQTT_MAX_PAYLOAD_BYTES` | `16384` | Batas payload broker |
| `LOADCELL_HISTORY_LIMIT` | `1000` | Sample terakhir di memory |
| `LOADCELL_MAX_PAYLOAD_BYTES` | `4096` | Batas payload sample |
| `LOADCELL_RATE_LIMIT_PER_MINUTE` | `600` | Sample/client/menit (`0` off) |
| `RELAY_ACK_TIMEOUT_MS` | `5000` | Timeout ack relay |
| `RELAY_ONLINE_TIMEOUT_MS` | `30000` | Batas device offline |

## Testing

```bash
npm test
```

Cakupan saat ini:

- validasi & store load cell, rate limiter, relay, kalibrasi
- broker MQTT: auth, ack, retained latest, ACL load cell/relay/box
- OTP: format, hash (bukan plaintext), verify, expired, single-use,
  attempts, revoke, rate limit
- box: transisi sesi, access log granted/denied, berat minimum
- notifikasi: idempotensi per sesi, WhatsApp unavailable tidak menggagalkan
  alur, resend manual

Smoke test manual (server harus berjalan):

```bash
node scripts/mqtt-smoke.mjs
```

Simulasi alur box end-to-end **tanpa hardware** (server harus berjalan):

```bash
npm run sim:box
```

Script memakai device `esp32-package-box-sim` agar tidak berebut client id
dengan ESP32 asli. Script membuat OTP, mencoba kode salah, menjalankan alur
sampai `locked`, memeriksa sesi/access log lewat REST, lalu menguji command
`tare` + ack. Override device/target bila perlu:

```powershell
$env:DEVICE_ID='box-lain'; $env:PORT='3000'; $env:MQTT_PORT='1883'; npm run sim:box
```

## Firmware ESP32

Firmware lengkap Smart Package Box (keypad, OTP, solenoid, kalibrasi NVS)
ada di `D:\project_uas_iot`. Dokumentasi wiring, topik, dan alur:
`D:\project_uas_iot\README.md`.

Panduan load cell legacy (sketch mandiri) tetap tersedia di
[`agents/testing-code-esp32-mqtt.md`](agents/testing-code-esp32-mqtt.md).

## Struktur Project

```text
backend_uas_iot/
├── src/
│   ├── index.js                 # Entry point + graceful shutdown
│   ├── app.js                   # Express, static UI, /health, /api/info
│   ├── config.js                # Semua env
│   ├── box/
│   │   ├── store.js             # Device, sesi, event, access log (in-memory)
│   │   ├── stateMachine.js      # Transisi sesi dari event device
│   │   └── notifications.js     # Composer pesan WhatsApp
│   ├── otp/
│   │   ├── service.js           # Generate/verify/revoke + rate limit
│   │   ├── store.js             # Record OTP (hash + masked)
│   │   └── validate.js          # Validasi input API
│   ├── loadcell/
│   │   ├── validate.js          # Validasi payload sample
│   │   └── store.js             # Latest/history + faktor kalibrasi
│   ├── relay/
│   │   └── store.js             # State relay + status perintah
│   ├── mqtt/
│   │   ├── index.js             # start/stop broker, metrik, sendCommand
│   │   ├── broker.js            # Aedes + TCP/WebSocket
│   │   ├── auth.js              # Autentikasi + ACL
│   │   ├── topics.js            # Builder/parser topik
│   │   ├── loadcellHandlers.js  # Sample → store → ack + latest
│   │   ├── relayHandlers.js     # Perintah/state/ack relay
│   │   ├── boxHandlers.js       # OTP, event, status, command/ack box
│   │   └── rateLimit.js         # Rate limiter
│   ├── routes/api.js            # Seluruh endpoint REST
│   ├── services/
│   │   ├── notificationService.js
│   │   └── whatsappService.js
│   ├── whatsapp.js              # Koneksi Baileys
│   ├── middleware/apiKey.js
│   └── utils/errors.js
├── public/
│   ├── index.html               # Dashboard (Tailwind)
│   ├── input.css                # Source Tailwind
│   ├── styles.css               # Hasil build (di-commit)
│   └── app.js                   # Polling REST + aksi dashboard
├── test/
│   ├── mqtt.test.js
│   ├── relay.test.js
│   ├── loadcell.test.js
│   ├── otp.test.js
│   ├── box.test.js
│   └── notification.test.js
├── scripts/mqtt-smoke.mjs
├── agents/
│   ├── planning-implementasi-full-flow.md
│   ├── testing-code-esp32-mqtt.md
│   └── full-recap-changes.md
├── .env.example
└── package.json
```

## Catatan & Batasan

- Semua data (OTP, sesi, event, access log) **in-memory**. Restart proses
  menghapus data. Factory store sudah dipisah agar mudah diganti SQLite/
  PostgreSQL pada fase berikutnya.
- QoS 1 bersifat at-least-once; gunakan `requestId`/`sessionId` untuk
  deduplikasi di sisi pembaca.
- Notifikasi WhatsApp yang gagal tidak memblokir penyelesaian sesi; statusnya
  dicatat dan bisa di-resend.
- Dashboard memakai polling 2 detik (bukan SSE/WebSocket).
- Jangan bagikan `.env` — isinya kredensial.
# MQTT Broker for IoT Semester Project
