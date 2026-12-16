# Planning: MQTT Server (Aedes) sebagai Endpoint Utama

Status: **Fase 1 & Fase 2 sudah diimplementasikan**
Target: Menambahkan MQTT broker embedded berbasis **Aedes** di codebase `backend_uas_iot`,
lalu mengintegrasikan endpoint kirim pesan Baileys yang sudah ada dengan MQTT.

> **Catatan (revisi terbaru):** integrasi WhatsApp/Baileys dinonaktifkan sementara.
> Broker MQTT sekarang dipakai langsung untuk menerima data sensor load cell dari
> ESP32. Topik aktif: `iot/loadcell`, `iot/loadcell/ack/<deviceId>`, dan
> `iot/loadcell/latest/<deviceId>`. Dokumen ini disimpan sebagai catatan desain
> fase WhatsApp dan tidak lagi menggambarkan perilaku runtime saat ini. Lihat
> `README.md` dan `agents/testing-code-esp32-mqtt.md` untuk kontrak terbaru.

---

## 1. Tujuan & Ruang Lingkup

### Tujuan

1. Menyediakan **MQTT broker** (Aedes) yang berjalan di proses Node.js yang sama dengan
   Express + Baileys (tanpa service/container tambahan).
2. Menjadikan MQTT sebagai **endpoint utama integrasi device IoT** untuk mengirim perintah
   WhatsApp, menggantikan ketergantungan device pada REST API.
3. Menyatukan logika kirim pesan agar REST (`POST /api/messages/send`) dan MQTT memakai
   **satu service yang sama** (validasi, normalisasi nomor, error mapping).
4. Menyediakan jalur balik (result & status) lewat MQTT supaya device bisa bersifat
   event-driven, bukan polling.
5. Menjaga kompatibilitas: REST API lama tetap berjalan, README & `.env.example` diperbarui.

### Di luar ruang lingkup (fase awal)

- Cluster / multi-instance broker (butuh Redis/Mongo persistence).
- TLS/mTLS produksi (disiapkan sebagai opsi konfigurasi, bukan default).
- Dashboard UI.
- Migrasi total REST ke MQTT (REST tetap ada sebagai fallback/health).

---

## 2. Analisis Codebase Saat Ini

| Komponen | File | Catatan |
| --- | --- | --- |
| Entry point | `src/index.js` | `app.listen()` + `startWhatsApp()` + graceful shutdown (`SIGINT`/`SIGTERM`) |
| HTTP app | `src/app.js` | Express 5, CORS, `/health`, `/api`, 404, error handler |
| Config | `src/config.js` | dotenv + helper `toInt`/`toBool`/`digitsOnly` |
| WhatsApp | `src/whatsapp.js` | Baileys socket, QR/pairing, reconnect manual, `sendWhatsAppMessage()` |
| Route | `src/routes/api.js` | `GET /api/status`, `POST /api/messages/send` |
| Auth | `src/middleware/apiKey.js` | `x-api-key` / Bearer, `timingSafeEqual` |
| Utils | `src/utils/jid.js` | Normalisasi `08xx`/`628xx`/`+62`/JID grup |
| Runtime | `package.json` | ESM (`"type": "module"`), Node `>=20`, Baileys 7, Pino tersedia |

### Temuan penting

- Proyek **sudah ESM** → pakai `import Aedes from 'aedes'` (aedes 1.x sudah ESM).
- `whatsapp.js` **belum mengekspos event** perubahan koneksi. Untuk MQTT status retained,
  perlu event bus kecil (`src/events.js`) agar `whatsapp.js` tidak perlu tahu soal MQTT.
- Validasi + normalisasi JID + mapping error saat ini **menyatu di route**. Ini harus
  diekstrak ke service agar tidak duplikat di handler MQTT.
- `sendWhatsAppMessage()` melempar `error.statusCode = 503` saat WhatsApp belum siap —
  kontrak error ini bisa dipertahankan dan dipetakan ke payload result MQTT.
- Belum ada test runner. Gunakan **`node:test` bawaan Node** (tanpa dependency baru)
  plus paket `mqtt` sebagai devDependency untuk integration test.

### Pemilihan versi Aedes

| Opsi | Node | Catatan |
| --- | --- | --- |
| **`aedes@^1.3.0` (rekomendasi)** | `>=20` | Sesuai `engines` proyek, ESM, API stabil |
| `aedes@^2.0.0` | `>=22.19` | Perlu menaikkan `engines` & dokumentasi; belum perlu untuk fitur saat ini |

**Keputusan:** gunakan `aedes@^1.3.0`. Jika nanti ingin 2.x, cukup bump `engines.node`
dan uji ulang integration test.

---

## 3. Keputusan Desain (ADR Ringkas)

1. **Embedded broker, satu proses**
   - Alasan: deployment sederhana (cukup `npm start`), bisa akses langsung service WhatsApp,
     tidak perlu broker eksternal (Mosquitto/EMQX).
   - Konsekuensi: broker ikut mati saat proses restart; session/persistence default in-memory.
     Untuk kebutuhan durable, siapkan opsi `aedes-persistence` di fase lanjutan.

2. **Port terpisah untuk MQTT**
   - TCP MQTT default `1883` (bukan menumpang di port HTTP 3000).
   - WebSocket MQTT opsional `8083` path `/mqtt` untuk client browser/dashboard.
   - `PORT` (HTTP) tetap `3000`.

3. **Satu service kirim pesan**
   - `src/services/whatsappService.js` menjadi satu-satunya pintu kirim pesan.
   - REST route & MQTT handler hanya melakukan transport-specific parsing + response.

4. **Publish/subscribe dengan topik terstruktur**
   - Prefix default `iot`, dapat diubah lewat `MQTT_TOPIC_PREFIX`.
   - Command topic, result topic, status retained topic dipisah jelas.

5. **QoS 1 + idempotency**
   - Command & result memakai QoS 1 (at-least-once) → wajib ada `id` unik per request
     dan dedupe cache berbasis TTL agar pesan tidak terkirim dua kali.

6. **Auth broker memakai kredensial yang sudah ada**
   - Jika `MQTT_USERNAME`/`MQTT_PASSWORD` diisi → wajib auth.
   - Jika kosong tetapi `API_KEY` diisi → gunakan `API_KEY` sebagai password (username bebas/`device`).
   - Jika semuanya kosong → anonymous **hanya diizinkan saat `NODE_ENV=development`**.

7. **ACL minimal namun aman**
   - `authorizePublish`: client hanya boleh publish ke command topic / namespace miliknya,
     dan **tidak boleh** publish ke result/status topic (mencegah spoofing).
   - `authorizeSubscribe`: client tidak boleh subscribe `#` atau `$SYS/#` kecuali role admin.

8. **Decoupling Baileys ↔ MQTT via event bus**
   - `src/events.js` (EventEmitter) memancarkan `whatsapp:status` dan (fase 3)
     `whatsapp:message`.
   - MQTT layer subscribe event tersebut, bukan sebaliknya.

---

## 4. Arsitektur Target

```
                         ┌──────────────────────── proses Node.js ────────────────────────┐
                         │                                                                │
  Device IoT  ──MQTT────▶ │  Aedes Broker (net :1883 / ws :8083/mqtt)                      │
  (ESP32, dll)            │        │                                                       │
                         │        ├─ auth.js (authenticate/authorize)                     │
                         │        ├─ handlers.js ──▶ services/whatsappService.js          │
                         │        │                        │                               │
  Dashboard   ──WS/MQTT─▶ │        │                        ▼                               │
                         │        │                  whatsapp.js (Baileys socket)         │
                         │        │                        │                               │
                         │        │                  events.js (EventEmitter)             │
                         │        │                        │                               │
                         │        └─ status retained ◀─────┘                               │
                         │                                                                │
  Client HTTP ──REST────▶ │  Express :3000  (/health, /api/status, /api/messages/send)    │
                         └────────────────────────────────────────────────────────────────┘
```

Alur kirim pesan:

```
Device                     Aedes                    Handler                Baileys
  │ publish cmd (QoS1)        │                        │                      │
  ├──────────────────────────▶│                        │                      │
  │                           ├── validate + dedupe ──▶│                      │
  │                           │                        ├── sendText() ───────▶│
  │                           │                        │◀── wa message id ────┤
  │  result/<id> (QoS1)       │◀── publish result ─────┤                      │
  │◀──────────────────────────┤                        │                      │
```

---

## 5. Struktur File yang Akan Ditambahkan/Diubah

### File baru

```
src/
├── events.js                     # EventEmitter tunggal (whatsapp:status, whatsapp:message)
├── services/
│   └── whatsappService.js        # sendText() + error terketik, dipakai REST & MQTT
├── mqtt/
│   ├── index.js                  # startMqtt()/stopMqtt() orkestrasi
│   ├── broker.js                 # buat Aedes + server TCP/WS
│   ├── auth.js                   # authenticate, authorizePublish, authorizeSubscribe
│   ├── topics.js                 # konstanta & builder topik
│   ├── handlers.js               # handler command, publish result/status
│   ├── validate.js               # validasi payload command
│   ├── idempotency.js            # dedupe cache TTL (Map + timer)
│   └── rateLimit.js              # rate limit command per client
test/
└── mqtt.test.js                  # integration test broker + send sukses/gagal
```

### File yang diubah

```
src/index.js        # startMqtt() sebelum/bersamaan HTTP, shutdown berurutan
src/config.js       # tambah konfigurasi MQTT
src/whatsapp.js     # emit event status ke events.js
src/routes/api.js   # pakai whatsappService + tambah GET /api/mqtt/status
src/app.js          # daftarkan info topik MQTT di GET /
package.json        # dependency aedes, ws; devDependency mqtt; script test
.env.example        # variabel MQTT
README.md           # dokumentasi topik, contoh mosquitto_pub/sub
```

---

## 6. Konfigurasi Environment

Tambahan di `src/config.js` dan `.env.example`:

```env
# ===== MQTT Broker (Aedes) =====
MQTT_ENABLED=true
MQTT_HOST=0.0.0.0
MQTT_PORT=1883

# MQTT over WebSocket (untuk browser/dashboard). Kosongkan untuk menonaktifkan.
MQTT_WS_ENABLED=false
MQTT_WS_PORT=8083
MQTT_WS_PATH=/mqtt

# Kredensial broker. Kosong = anonymous (hanya direkomendasikan saat development).
# Jika MQTT_PASSWORD kosong dan API_KEY diisi, API_KEY dipakai sebagai password.
MQTT_USERNAME=
MQTT_PASSWORD=

# Prefix topik. Default: iot
MQTT_TOPIC_PREFIX=iot

# Batas panjang payload teks pesan WhatsApp (byte). Default 16384.
MQTT_MAX_PAYLOAD_BYTES=16384

# Interval heartbeat broker (ms) dan batas klien.
MQTT_HEARTBEAT_MS=30000
MQTT_MAX_CLIENTS=500
```

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `MQTT_ENABLED` | `true` | Matikan untuk rollback cepat |
| `MQTT_HOST` | `0.0.0.0` | Bind address broker |
| `MQTT_PORT` | `1883` | Port TCP MQTT |
| `MQTT_WS_ENABLED` | `false` | Aktifkan MQTT over WebSocket |
| `MQTT_WS_PORT` | `8083` | Port WebSocket |
| `MQTT_WS_PATH` | `/mqtt` | Path upgrade WebSocket |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | kosong | Kredensial broker |
| `MQTT_TOPIC_PREFIX` | `iot` | Prefix seluruh topik |
| `MQTT_MAX_PAYLOAD_BYTES` | `16384` | Validasi ukuran pesan teks |
| `MQTT_HEARTBEAT_MS` | `30000` | Keepalive broker |
| `MQTT_MAX_CLIENTS` | `500` | Guard jumlah koneksi |

Catatan: `MQTT_PORT` wajib berbeda dari `PORT` HTTP; validasi saat startup dan log error
yang jelas jika bentrok.

---

## 7. Kontrak Topik & Payload

Semua topik memakai prefix `MQTT_TOPIC_PREFIX` (contoh di bawah pakai `iot`).

### 7.1 Command: kirim pesan

- **Topic:** `iot/whatsapp/outbound/send`
- **QoS disarankan:** 1
- **Retain:** `false`

```json
{
  "id": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "to": "08123456789",
  "message": "Halo dari device IoT",
  "meta": { "deviceId": "esp32-01" }
}
```

Aturan validasi (`src/mqtt/validate.js`):

| Field | Wajib | Aturan |
| --- | --- | --- |
| `id` | ya | string 8–128 char, unik per request (dipakai untuk idempotency) |
| `to` | ya | string, dinormalisasi dengan `normalizeJid()` |
| `message` | ya | string non-kosong, `Buffer.byteLength <= MQTT_MAX_PAYLOAD_BYTES` |
| `meta` | tidak | objek bebas, maksimal 1 KB, hanya untuk logging/echo |

Payload non-JSON atau gagal validasi → publish result error, **jangan** crash handler.

### 7.2 Result: hasil kirim

- **Topic utama:** `iot/whatsapp/outbound/result`
- **Topic per-request (opsional, untuk korelasi mudah):** `iot/whatsapp/outbound/result/<id>`
- **QoS:** 1
- **Retain:** `false`

Sukses:

```json
{
  "id": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "success": true,
  "status": "sent",
  "to": "628123456789@s.whatsapp.net",
  "waMessageId": "3EB0XXXXXXXXXXXX",
  "timestamp": 1700000000,
  "error": null
}
```

Gagal:

```json
{
  "id": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "success": false,
  "status": "failed",
  "to": null,
  "waMessageId": null,
  "timestamp": null,
  "error": {
    "code": "WHATSAPP_UNAVAILABLE",
    "message": "WhatsApp belum terhubung. Scan QR terlebih dahulu.",
    "retryable": true
  }
}
```

Kode error yang disepakati:

| Code | Sumber | Retryable |
| --- | --- | --- |
| `INVALID_PAYLOAD` | JSON/field tidak valid | tidak |
| `INVALID_DESTINATION` | `normalizeJid()` gagal | tidak |
| `WHATSAPP_UNAVAILABLE` | socket belum connected | ya |
| `SEND_FAILED` | exception Baileys | ya |
| `DUPLICATE_REQUEST` | id sudah pernah diproses (result = hasil sebelumnya) | tidak |

### 7.3 Status: status koneksi WhatsApp

- **Topic:** `iot/whatsapp/status`
- **QoS:** 1
- **Retain:** `true` (client baru langsung dapat status terakhir)

```json
{
  "connected": true,
  "user": { "id": "628xxx@s.whatsapp.net", "name": "Bot" },
  "updatedAt": "2026-12-09T10:00:00.000Z"
}
```

QR **tidak** dipublish (rahasia & cepat kedaluwarsa); QR tetap lewat `GET /api/status`.

### 7.4 (Fase 3) Inbound pesan WhatsApp → MQTT

- **Topic:** `iot/whatsapp/inbound/message`
- **QoS:** 1, **Retain:** `false`
- Payload: `{ id, from, chatType, text, timestamp, pushName }`
- Sumber: event `messages.upsert` Baileys (filter `type === 'notify'`, abaikan `fromMe` bila perlu).
- Belum masuk fase 1 agar integrasi kirim lebih dulu stabil.

---

## 8. Desain Modul MQTT

### 8.1 `src/mqtt/broker.js`

- `createBroker()` membuat instance `Aedes` dengan opsi:
  - `heartbeatInterval`, `connectTimeout`, `queueLimit`, `maxClientsIdLength`,
    `concurrency` (default aman), `authenticate`, `authorizePublish`, `authorizeSubscribe`.
- `startTcpServer(broker)` → `net.createServer(broker.handle)` pada `MQTT_HOST:MQTT_PORT`.
- `startWsServer(broker)` (opsional) → `WebSocketServer` dari `ws`, di setiap koneksi:
  `createWebSocketStream(socket)` lalu `broker.handle(stream)`.
- Semua server mengembalikan handle agar bisa ditutup saat shutdown.
- Error `EADDRINUSE` → log jelas + `throw` agar startup gagal cepat (fail fast).

### 8.2 `src/mqtt/auth.js`

- `authenticate(client, username, password, done)`:
  - Bandingkan dengan `timingSafeEqual` (pola sama seperti `apiKey.js`).
  - Anonymous hanya jika tidak ada kredensial terkonfigurasi **dan** `nodeEnv === 'development'`.
  - `done(null, false)` untuk gagal; log alasan tanpa membocorkan kredensial.
- `authorizePublish(client, packet, done)`:
  - Tolak publish ke topik result/status.
  - Izinkan command topic; validasi tidak mengandung wildcard `+`/`#`.
- `authorizeSubscribe(client, subscription, done)`:
  - Tolak `#` dan `$SYS/#` untuk role device.
  - Izinkan `iot/whatsapp/outbound/result/#` dan `iot/whatsapp/status`.
- Role ditentukan dari `client.id`/username (mis. prefix `admin-`), didokumentasikan
  dan mudah diganti bila nanti butuh tabel device.

### 8.3 `src/mqtt/handlers.js`

- `handleSendCommand(payloadBuffer)`:
  1. Parse JSON (batas ukuran).
  2. Validasi via `validate.js`.
  3. Cek idempotency cache; jika duplikat → publish ulang result sebelumnya.
  4. Panggil `whatsappService.sendText({ to, message })`.
  5. Publish result ke topic utama dan topic per-id.
  6. Simpan result ke cache; catat metrik counter.
- `publishStatus(status)` dipanggil dari listener `whatsapp:status` dengan `retain: true`.
- Semua error ditangkap; handler tidak boleh melempar ke event loop.

### 8.4 `src/mqtt/idempotency.js`

- `createTtlCache({ ttlMs = 10 * 60_000, max = 1000 })`.
- Struktur: `Map<id, { result, expiresAt }>` + lazy cleanup (tanpa timer global agar
  mudah di-shutdown), atau satu interval yang di-`unref()`.
- API: `get(id)`, `set(id, result)`, `clear()`.
- Alasan: QoS 1 bisa mengirim duplikat; device yang retry tidak boleh memicu kirim ganda.

### 8.5 `src/mqtt/index.js`

- `startMqtt()`:
  - Jika `!config.mqtt.enabled` → log & return.
  - Buat broker + server, daftarkan listener `broker.on('client'|'clientDisconnect'|'subscribe'|'publish')`
    untuk logging level `debug` dan metrik.
  - Subscribe event `whatsapp:status` → `publishStatus`.
  - Simpan referensi di module-level untuk `stopMqtt()`.
- `stopMqtt()`:
  - Tutup server (berhenti terima koneksi).
  - `broker.close()` (tunggu drain).
  - Bersihkan cache & listener.

---

## 9. Integrasi dengan Baileys & REST

### 9.1 `src/events.js`

```js
import { EventEmitter } from 'node:events';
export const events = new EventEmitter();
// events.setMaxListeners(50) bila perlu
```

### 9.2 `src/whatsapp.js`

- Import `events`.
- Emit `events.emit('whatsapp:status', getWhatsAppStatus())` pada:
  - `connection === 'open'`
  - `connection === 'close'`
  - saat QR baru muncul (status `connected: false`)
- Tidak ada import MQTT di sini → tetap decoupled.
- (Fase 3) emit `whatsapp:message` dari `sock.ev.on('messages.upsert', ...)`.

### 9.3 `src/services/whatsappService.js`

- `sendText({ to, message })`:
  - `normalizeJid(to, config.defaultCountryCode)`; gagal → `AppError('INVALID_DESTINATION', 400)`.
  - Panggil `sendWhatsAppMessage(jid, message)`.
  - Return objek seragam: `{ to: jid, waMessageId, timestamp }`.
- `src/utils/errors.js` (opsional): `AppError` dengan `code`, `statusCode`, `retryable`.
- `src/routes/api.js` diubah memakai service ini; bentuk response REST **tidak berubah**
  agar backward compatible.

### 9.4 Endpoint REST tambahan

| Method | Endpoint | Keterangan |
| --- | --- | --- |
| GET | `/api/mqtt/status` | `{ enabled, port, wsEnabled, clients, startedAt, uptime }` |
| POST | `/api/messages/send` | tetap ada, sekarang memakai service bersama |

Opsional (development saja): `POST /api/mqtt/publish` untuk debugging command tanpa
client MQTT. Tidak wajib dan bisa ditunda.

### 9.5 Perubahan `src/index.js`

Urutan startup:

1. `startWhatsApp()`
2. `startMqtt()`
3. `app.listen()`

Urutan shutdown (kebalikan, dengan `try/finally`):

1. `server.close()` (berhenti terima HTTP)
2. `stopMqtt()`
3. `stopWhatsApp()`
4. `process.exit(0)` / exit code non-zero bila ada error

Tambahkan penanganan `unhandledRejection`/`uncaughtException`? Minimal log + shutdown
terkontrol untuk menjaga broker tidak menggantung.

---

## 10. Keamanan

1. **Jangan anonymous di produksi**: jika `NODE_ENV=production` dan tidak ada
   `MQTT_PASSWORD`/`API_KEY`, startup menolak mengaktifkan broker (kecuali `MQTT_ENABLED=false`).
2. **Timing-safe compare** untuk kredensial.
3. **ACL publish/subscribe** seperti §8.2; tolak topik dengan wildcard.
4. **Batasi ukuran payload** (`MQTT_MAX_PAYLOAD_BYTES`) dan jumlah client (`MQTT_MAX_CLIENTS`).
5. **Rate limit** (fase 3): token bucket per `client.id` untuk mencegah spam kirim WhatsApp
   (juga melindungi dari pemblokiran nomor).
6. **TLS** (fase 3): dukung `MQTT_TLS_CERT`/`MQTT_TLS_KEY` + `net.createServer({ key, cert })`;
   dokumentasikan bahwa default `1883` adalah plaintext dan tidak boleh diekspos ke internet.
7. **Logging tanpa rahasia**: jangan log password, isi pesan penuh, atau QR.
   Log `clientId`, topik, `id`, dan status saja.

---

## 11. Observability & Operasional

- Log terstruktur via Pino (sudah ada) dengan prefix `[MQTT]`:
  - startup: host/port/ws
  - client connect/disconnect (level `info`/`debug`)
  - command diproses: `{ id, to, durationMs, success }`
  - error publish/handler
- Metrik in-memory (dipakai `GET /api/mqtt/status`):
  `clients`, `commandsReceived`, `commandsSucceeded`, `commandsFailed`, `startedAt`.
- Health check HTTP tidak berubah; status MQTT bisa ditambahkan ke `/health` opsional
  (mis. `mqtt: { enabled, clients }`) — jaga kompatibilitas field lama.
- Graceful shutdown diuji: tidak ada `EADDRINUSE` saat restart cepat.

---

## 12. Rencana Implementasi Bertahap

### Fase 1 — Broker + integrasi kirim (MVP)

- [x] Tambah dependency: `aedes@^1.3.0`, `ws` (opsional WS); devDependency `mqtt`.
- [x] `src/config.js`: blok `mqtt` + validasi port bentrok.
- [x] `src/mqtt/topics.js`, `validate.js`, `idempotency.js`.
- [x] `src/mqtt/auth.js` (auth + ACL dasar).
- [x] `src/mqtt/broker.js` (TCP; WS menyusul).
- [x] `src/mqtt/handlers.js` (command → service → result).
- [x] `src/events.js` + emit status dari `whatsapp.js`.
- [x] `src/services/whatsappService.js` + refactor `routes/api.js`.
- [x] `src/mqtt/index.js` + wiring di `src/index.js`.
- [x] `GET /api/mqtt/status`.
- [x] Log startup & shutdown.

**Acceptance criteria Fase 1**

- `npm run dev` menyalakan HTTP `:3000` dan MQTT `:1883`.
- `mosquitto_pub` ke `iot/whatsapp/outbound/send` (QoS 1) → pesan WhatsApp terkirim.
- `mosquitto_sub` ke `iot/whatsapp/outbound/result` menerima payload sukses.
- Publish id duplikat → hanya satu pesan WhatsApp terkirim.
- Saat WhatsApp belum login → result `WHATSAPP_UNAVAILABLE`, broker tetap hidup.
- `POST /api/messages/send` tetap berfungsi dengan response yang sama.
- Client tanpa kredensial ditolak saat auth dikonfigurasi; `#` ditolak.
- Ctrl+C menutup broker & server tanpa error.

### Fase 2 — Hardening

- [x] MQTT over WebSocket (`ws` + `createWebSocketStream`).
- [x] Retained status terverifikasi untuk client baru.
- [x] Batas payload, maksimal client, rate limit sederhana.
- [x] Integration test `node:test` (auth, validasi, sukses, gagal, duplikat, status retained).
- [x] Update `.env.example`, README (tabel topik + contoh `mosquitto_pub/sub`),
      struktur project, endpoint baru.

### Fase 3 — Fitur lanjutan (opsional)

- [ ] Inbound WhatsApp → `iot/whatsapp/inbound/message`.
- [ ] Persistence session MQTT (`aedes-persistence-level`) agar offline queue tahan restart.
- [ ] TLS/mTLS.
- [ ] ACL per-device berbasis daftar device (config/DB).
- [ ] Dashboard WebSocket.

---

## 13. Rencana Pengujian

### Integration test (`test/mqtt.test.js`, `node --test`)

1. Start broker di port acak (`0`) + service WhatsApp di-mock.
2. Connect client `mqtt` dengan kredensial benar → berhasil.
3. Connect tanpa kredensial → ditolak.
4. Publish command valid → result `success: true` dengan `waMessageId` mock.
5. Publish JSON rusak → result `INVALID_PAYLOAD` (broker tidak crash).
6. Publish `to` tidak valid → `INVALID_DESTINATION`.
7. Service melempar 503 → `WHATSAPP_UNAVAILABLE` + `retryable: true`.
8. Publish `id` duplikat → service hanya dipanggil sekali.
9. Subscribe `iot/whatsapp/status` → menerima retained message setelah event status.
10. Client publish ke topik result → ditolak (ACL).
11. Shutdown → `broker.close()` selesai, port bisa dipakai ulang.

### Manual test (mosquitto)

```bash
mosquitto_sub -h localhost -p 1883 -u device -P rahasia \
  -t "iot/whatsapp/outbound/result/#" -v -q 1

mosquitto_pub -h localhost -p 1883 -u device -P rahasia \
  -t "iot/whatsapp/outbound/send" -q 1 \
  -m '{"id":"test-1","to":"08123456789","message":"Halo MQTT"}'
```

Lalu verifikasi pesan masuk WhatsApp dan result muncul di subscriber.

---

## 14. Risiko & Mitigasi

| Risiko | Dampak | Mitigasi |
| --- | --- | --- |
| Device retry → pesan ganda | Spam WhatsApp / blokir | Idempotency `id` + QoS 1 + rate limit |
| Broker terekspos tanpa auth | Penyalahgunaan kirim pesan | Tolak anonymous di production, ACL, dokumentasi TLS |
| WhatsApp belum login | Command gagal | Result `WHATSAPP_UNAVAILABLE` + status retained |
| Restart proses → offline message hilang | Command hilang | QoS 1 + `clean: false` (fase 2), persistence (fase 3) |
| Port bentrok (HTTP/MQTT/WS) | Startup gagal | Validasi config saat startup, fail fast + pesan jelas |
| Handler error mematikan proses | Downtime | Try/catch di handler, log, result error |
| Perubahan route merusak REST lama | Klien existing rusak | Service refactor menjaga bentuk response; regression test manual |

---

## 15. Definition of Done

- MQTT broker berjalan bersama aplikasi dan menjadi jalur utama kirim pesan untuk device.
- Kontrak topik/payload §7 terdokumentasi di README dan `.env.example` lengkap.
- REST lama tetap berfungsi tanpa perubahan response.
- Semua acceptance criteria Fase 1 lulus; integration test Fase 2 hijau.
- Auth, ACL, batas payload, dan idempotency aktif serta teruji.
- Shutdown/restart bersih tanpa `EADDRINUSE` atau proses menggantung.
