# Planning: Implementasi Full Flow — Smart Package Box

Status: **PLANNING (belum diimplementasikan)**
Target: Mengubah `backend_uas_iot` + `D:\project_uas_iot` menjadi sistem
**Smart Package Box** end-to-end: OTP → keypad 4x4 → solenoid door lock →
load cell → MQTT → notifikasi WhatsApp.

Dokumen ini adalah rencana kerja. **Tidak ada kode yang diubah pada tahap ini.**
Recap hasil implementasi nanti ditulis terpisah di
[`agents/full-recap-changes.md`](full-recap-changes.md) (sesuai Rules #4).

---

## 1. Tujuan & Ruang Lingkup

### 1.1 Tujuan

1. Menambahkan alur **titip paket** yang aman: OTP sekali-pakai → buka solenoid →
   taruh paket → tekan "Selesai" → kunci otomatis → kirim data ke MQTT.
2. Menambahkan **keypad 4x4** + **solenoid** pada firmware ESP32
   dengan struktur **modular** (satu modul = satu tanggung jawab). Tidak memakai
   sensor pintu/reed switch: solenoid tetap ON sampai kurir menekan `D`.
3. Mengaktifkan kembali **WhatsApp/Baileys** untuk:
   - mengirim OTP ke kurir,
   - mengirim notifikasi paket masuk ke pemilik.
4. Mengganti dashboard menjadi **Tailwind CSS** dengan:
   - pembuat kode OTP,
   - kontrol kunci (termasuk buka kunci darurat),
   - card berat load cell + status pintu,
   - tabel riwayat aktivitas & log akses,
   - panel kalibrasi load cell (input calibration factor).
5. Menjaga **kompatibilitas** fitur lama (load cell telemetry + relay) agar test
   yang sudah ada tetap hijau.

### 1.2 Di luar ruang lingkup (fase ini)

- Multi-tenant / multi-rumah dalam satu broker.
- Database durable (fase awal tetap in-memory; disiapkan jalur migrasi).
- TLS MQTT, cluster broker, aplikasi mobile native.
- Pengiriman foto/bukti paket.

---

## 2. Analisis Codebase Saat Ini

### 2.1 Backend `backend_uas_iot`

| Komponen | File | Kondisi saat ini |
| --- | --- | --- |
| Entry point | `src/index.js` | Express + `startMqtt()`; WhatsApp **tidak** dijalankan |
| HTTP app | `src/app.js` | Express 5, CORS, static `public/`, `/health`, `/api` |
| Config | `src/config.js` | `toInt`/`toBool`, blok `mqtt`, `loadcell`, `relay` |
| Broker | `src/mqtt/broker.js` | Aedes + TCP :1883 + WS opsional :8083/mqtt |
| Auth/ACL | `src/mqtt/auth.js` | Login + ACL per client (`client.id` = `deviceId`) |
| Topik | `src/mqtt/topics.js` | Prefix `iot`; loadcell + relay + legacy WhatsApp |
| Load cell | `src/mqtt/loadcellHandlers.js` | Validasi → store → ack + retained latest |
| Relay | `src/mqtt/relayHandlers.js` | `set` → device `state`/`ack` → `relayStore` |
| Store | `src/loadcell/store.js`, `src/relay/store.js` | In-memory (latest/history/command) |
| REST | `src/routes/api.js` | status, mqtt, loadcell, relay |
| WhatsApp | `src/whatsapp.js`, `src/services/whatsappService.js` | **Ada tapi tidak diimpor/dijalankan** |
| Handler WA lama | `src/mqtt/handlers.js`, `validate.js`, `idempotency.js` | Ada, belum dipakai entry point |
| Dashboard | `public/index.html`, `public/app.js`, `public/styles.css` | Vanilla JS + CSS custom (bukan Tailwind) |
| Test | `test/*.test.js` | `node:test` integration + unit; semua untuk loadcell/relay |

**Temuan penting:**

- Arsitektur sudah ESM, Node >= 20, Aedes 1.x — cocok untuk penambahan modul.
- WhatsApp sudah lengkap (QR/pairing, reconnect, `sendText`) → cukup di-*wiring*
  ulang dan dipanggil dari service notifikasi.
- ACL memakai `client.id === deviceId`. Firmware **wajib** memakai `MQTT_DEVICE_ID`
  sebagai MQTT client id (sudah benar di `mqtt_module.cpp`).
- Store masih in-memory → restart menghapus OTP/session/log. Diterima untuk UAS,
  tapi dicatat sebagai risiko + jalur migrasi.
- `MQTT_MAX_PAYLOAD_BYTES` ada di config tetapi belum tercantum di `.env.example`.

**Inkonsistensi yang harus dibereskan saat implementasi (Rules #1):**

| Lokasi | Masalah |
| --- | --- |
| `project_uas_iot/config.h` vs `README.md` | `RELAY_PIN` = **17** di config, tetapi wiring README menulis **26**. |
| `project_uas_iot/config.h` vs `agents/testing-code-esp32-mqtt.md` | HX711 = **19/18** di config, tetapi dokumen panduan menulis **4/5**. |
| `agents/testing-code-esp32-mqtt.md` | Contoh client id `esp32-<DEVICE_ID>` ≠ ACL yang butuh `clientId == deviceId`. |
| `.env.example` | Belum memuat `MQTT_MAX_PAYLOAD_BYTES`; akan disamakan. |

### 2.2 Firmware `D:\project_uas_iot`

| Modul | Tanggung jawab | Catatan |
| --- | --- | --- |
| `project_uas_iot.ino` | `setup()`/`loop()` | Publish berat berkala, relay via Serial |
| `config.h` | Semua pin/credential/topik/kalibrasi | Pusat konfigurasi |
| `wifi_module` | Connect + reconnect WiFi | Siap dipakai |
| `mqtt_module` | Connect, publish sample, subscribe ack/latest/relay | Perlu diperluas untuk topik box |
| `loadcell_module` | HX711 init/tare/read | Faktor kalibrasi **hardcoded** |
| `lcd_module` | LCD I2C 16x2 | Perlu helper prompt/menu |
| `relay_module` | Relay ON/OFF/toggle | Belum ada safety timeout solenoid |

**Belum ada:** keypad 4x4, state machine alur paket, input OTP,
penyimpanan kalibrasi (NVS), event/status box.

**Batasan teknis Arduino IDE:** file modul sebaiknya tetap **flat** di folder
sketch (bukan subfolder bebas), karena Arduino IDE hanya andal mengompilasi file
di root sketch dan folder `src/`. Rencana ini mempertahankan gaya modular flat
yang sudah ada.

---

## 3. Arsitektur Target

```text
┌─────────────────────── proses Node.js (backend_uas_iot) ────────────────────────┐
│                                                                                 │
│  ESP32 (Smart Package Box)                                                      │
│   keypad 4x4 ─┐                                                                  │
│   load cell  ─┼─► box_flow_module ──MQTT──► Aedes Broker (TCP :1883 / WS :8083)   │
│   solenoid   ─┤                              │                                   │
│              ─┘                              ├─ loadcellHandlers  → loadcellStore │
│                                              ├─ relayHandlers     → relayStore    │
│                                              ├─ boxHandlers       → otpStore      │
│                                              │                     boxStore      │
│                                              │                     accessLog     │
│                                              │                                   │
│                                              ▼                                   │
│                                       notifications ──► whatsappService (Baileys) │
│                                              │                                   │
│  Dashboard Tailwind (browser) ──REST──► Express :3000 ──► stores + sendRelayCommand│
│                                                                                 │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Alur end-to-end (mapping ke brief)

```text
1. Kurir datang          → dashboard/HP pemilik membuat OTP
2. Pemilik kirim OTP     → backend kirim OTP ke WhatsApp kurir (Baileys) / tampil di dashboard
3. Kurir input OTP       → keypad 4x4, tekan '#'
4. OTP valid             → device publish access/request → backend verifikasi →
                           access/result(granted) → solenoid unlock (relay ON)
5. Paket ditaruh         → load cell membaca berat; device publikasikan event berat stabil
6. Kurir tekan Selesai   → tombol 'D' di keypad → event flow_completed
7. Box langsung mengunci  → relay OFF → event locked (tanpa sensor pintu)
8. Data ke MQTT          → status + event (berat, pintu logis, kunci, sessionId) ke broker
9. Notifikasi WhatsApp   → backend validasi berat → kirim notifikasi ke pemilik
```

### 3.2 Pemisahan domain

| Domain | Fungsi | Status |
| --- | --- | --- |
| `loadcell` | Telemetri berat terus-menerus | Dipertahankan |
| `relay` | Aktuator solenoid (perintah/state/ack) | Dipertahankan, dipakai ulang untuk unlock darurat & OTP |
| `box` (baru) | Status pintu/kunci, sesi paket, event aktivitas | Baru |
| `otp` (baru) | Pembuatan, verifikasi, revoke OTP | Baru |
| `notification` (baru) | Pengiriman WhatsApp (OTP + paket masuk) | Baru (mengaktifkan ulang Baileys) |

---

## 4. Keputusan Desain (ADR Ringkas)

1. **OTP diverifikasi di backend, bukan disimpan di device.**
   - Device hanya mengirim kode yang diketik ke broker; backend memverifikasi
     (hash + TTL + single-use + attempt limit).
   - Alasan: audit terpusat, kode tidak tersimpan di device, mudah revoke,
     mencegah brute force, single source of truth.
   - Konsekuensi: butuh koneksi saat unlock. Mitigasi: timeout + pesan di LCD +
     fallback unlock darurat dari dashboard (butuh koneksi juga) dan opsi
     "offline mode" di fase lanjutan.

2. **Solenoid memakai relay yang sudah ada.**
   - `relay` tetap menjadi aktuator. "Buka kunci darurat" = perintah relay `on`
     dengan `source: "emergency"`.
   - Tambah modul `lock_module` di firmware: solenoid ON saat OTP valid dan
     tetap ON sampai kurir menekan `D`; tidak ada auto-OFF.

3. **Domain `box` terpisah dari `loadcell`.**
   - Load cell tetap di `iot/loadcell` (kompatibel test lama).
   - Status pintu/kunci/sesi di `iot/box/<deviceId>/...`.
   - Berat paket final disalin ke sesi saat `flow_completed`/`locked`.

4. **WhatsApp diaktifkan ulang lewat service yang sudah ada.**
   - `src/whatsapp.js` dijalankan dari `index.js` bila `WHATSAPP_ENABLED=true`.
   - Semua kirim pesan lewat `whatsappService.sendText()`.
   - Kegagalan WhatsApp **tidak** menggagalkan alur box; dicatat & di-retry.

5. **Tailwind CSS via build CLI, bukan CDN.**
   - Tambah `tailwindcss` + `@tailwindcss/cli` sebagai devDependency.
   - Source `public/input.css` → compile ke `public/styles.css` (di-commit agar
     demo tidak wajib build).
   - Alasan: produksi-ready, tidak bergantung internet saat runtime.
   - Fallback cepat untuk demo: Tailwind Play CDN (hanya jika build tidak bisa).

6. **Dashboard tetap vanilla JS (ESM), bukan framework.**
   - Konsisten dengan kode yang ada; cukup pisah file per fitur.

7. **Persistence tetap in-memory (fase ini).**
   - Store dibuat dengan API `create*Store()` agar mudah ditukar ke SQLite
     nanti. Risiko restart dicatat.

8. **Backward compatibility dijaga.**
   - Topik `iot/loadcell*` dan `iot/relay/<deviceId>/*` tidak berubah.
   - Endpoint REST lama tetap ada; endpoint baru bersifat aditif.

---

## 5. Kontrak MQTT (Penambahan)

Prefix default `iot`. Semua topik lama **tidak berubah**.

### 5.1 Tabel topik baru

| Topik | Arah | QoS | Retain | Keterangan |
| --- | --- | --- | --- | --- |
| `iot/box/<deviceId>/access/request` | device → server | 1 | tidak | Device mengirim OTP yang diketik |
| `iot/box/<deviceId>/access/result` | server → device | 1 | tidak | Hasil verifikasi OTP |
| `iot/box/<deviceId>/event` | device → server | 1 | tidak | Event alur (unlock, open, placed, completed, locked, dll) |
| `iot/box/<deviceId>/status` | device → server | 1 | **ya** | Snapshot pintu/kunci/berat/state |
| `iot/box/<deviceId>/command` | server → device | 1 | tidak | `unlock` / `lock` / `tare` / `set_calibration` / `reboot` |
| `iot/box/<deviceId>/command/ack` | device → server | 1 | tidak | Hasil perintah |

Topik lama yang tetap dipakai:

| Topik | Arah | Keterangan |
| --- | --- | --- |
| `iot/loadcell` | device → server | Sample berat periodik |
| `iot/loadcell/ack/<deviceId>` | server → device | Ack sample |
| `iot/loadcell/latest/<deviceId>` | server → device (retained) | Berat terakhir |
| `iot/relay/<deviceId>/set|state|ack` | server ↔ device | Kontrol solenoid / buka darurat |

### 5.2 Payload

**Access request (device → server)**

```json
{
  "requestId": "b1e6...",
  "deviceId": "esp32-package-box-01",
  "code": "482913",
  "enteredAt": "2026-12-10T10:00:00.000Z"
}
```

Aturan: `code` 4–8 digit angka; `requestId` unik per percobaan; rate limit per
device (mis. 10 percobaan/menit).

**Access result (server → device)**

```json
{
  "requestId": "b1e6...",
  "granted": true,
  "reason": "OK",
  "sessionId": "9f2c...",
  "expiresAt": "2026-12-10T10:15:00.000Z"
}
```

Gagal:

```json
{
  "requestId": "b1e6...",
  "granted": false,
  "reason": "INVALID_CODE",
  "attemptsLeft": 3
}
```

`reason` yang disepakati:

| Reason | Arti |
| --- | --- |
| `OK` | OTP valid, sesi dibuka |
| `INVALID_CODE` | Kode salah |
| `EXPIRED` | OTP kedaluwarsa |
| `ALREADY_USED` | OTP sudah dipakai |
| `REVOKED` | OTP dicabut pemilik |
| `TOO_MANY_ATTEMPTS` | Percobaan melebihi batas |
| `NO_ACTIVE_OTP` | Tidak ada OTP aktif untuk device |
| `RATE_LIMITED` | Terlalu banyak percobaan/menit |

**Event (device → server)**

```json
{
  "eventId": "evt-...",
  "deviceId": "esp32-package-box-01",
  "sessionId": "9f2c...",
  "type": "flow_completed",
  "door": "open",
  "lock": "unlocked",
  "weight": 1240.5,
  "unit": "g",
  "ts": "2026-12-10T10:05:00.000Z",
  "meta": { "firmware": "2.0.0" }
}
```

`type`: `unlocked`, `flow_completed`, `locked`, `flow_cancelled`, `error`.
Backend tetap menerima `door_opened`, `package_placed`, `door_closed` untuk
kompatibilitas firmware lama, tetapi firmware baru tidak mengirimnya.

**Status (device → server, retained)**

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
  "firmware": "2.0.0",
  "ts": "2026-12-10T10:06:00.000Z"
}
```

**Command (server → device)**

```json
{
  "requestId": "cmd-...",
  "command": "set_calibration",
  "factor": 101.785,
  "source": "web"
}
```

`command`: `unlock`, `lock`, `tare`, `set_calibration`, `reboot`.

**Command ack (device → server)**

```json
{
  "requestId": "cmd-...",
  "command": "set_calibration",
  "success": true,
  "ts": "2026-12-10T10:06:01.000Z"
}
```

### 5.3 Aturan ACL tambahan (`src/mqtt/auth.js`)

| Aksi | Device (client.id = deviceId) | Admin (`admin-*`) |
| --- | --- | --- |
| publish `box/<id>/access/request` | hanya id sendiri | boleh |
| publish `box/<id>/event` | hanya id sendiri | boleh |
| publish `box/<id>/status` | hanya id sendiri | boleh |
| publish `box/<id>/command/ack` | hanya id sendiri | boleh |
| subscribe `box/<id>/access/result` | hanya id sendiri | boleh |
| subscribe `box/<id>/command` | hanya id sendiri | boleh |
| publish topik server (`access/result`, `command`) | **ditolak** | boleh |
| subscribe `box/#` | **ditolak** | boleh |

Topik device lain / wildcard tetap ditolak. Aturan loadcell & relay lama tidak
berubah.

---

## 6. Backend — File Baru & Perubahan

### 6.1 File baru

```text
src/
├── otp/
│   ├── store.js            # OTP record in-memory + statistik
│   ├── service.js          # generate/verify/revoke, hash, TTL, single-use
│   └── validate.js         # validasi input pembuatan OTP
├── box/
│   ├── store.js            # device state + package sessions + events + access log
│   ├── stateMachine.js     # transisi sesi paket (backend view)
│   └── notifications.js    # komposer pesan WA (OTP & paket masuk)
├── mqtt/
│   ├── boxHandlers.js      # access/request, event, status, command/ack
│   └── authorization.js    # (opsional) helper ACL box, atau perluas auth.js
└── services/
    └── notificationService.js # kirim WA + retry + idempotency per sessionId
```

### 6.2 File yang diubah

| File | Perubahan |
| --- | --- |
| `src/config.js` | Tambah blok `whatsapp.enabled`, `ownerNumber`, `otp`, `package`, `calibration` |
| `src/mqtt/topics.js` | Tambah builder/parser topik `box/*` + helper `isBoxTopic` |
| `src/mqtt/auth.js` | Tambah aturan ACL topik box (device hanya miliknya sendiri) |
| `src/mqtt/index.js` | Buat `otpStore`, `boxStore`, `boxHandlers`; sambungkan ke `broker.on('publish')`; expose `sendBoxCommand`, status box di `getMqttStatus` |
| `src/routes/api.js` | Endpoint OTP, box, access log, calibration, unlock darurat, WhatsApp status |
| `src/app.js` | Info endpoint + `/health` memuat ringkasan box/OTP/WhatsApp |
| `src/index.js` | Jalankan `startWhatsApp()` bila enabled; shutdown berurutan; wiring event |
| `src/whatsapp.js` | Emit status ke event bus (sudah ada) + pastikan start/stop aman |
| `src/mqtt/handlers.js` | (Opsional) dipakai ulang untuk kirim pesan manual via REST |
| `src/loadcell/store.js` | Tambah penyimpanan `calibrationFactor` per device (in-memory) |
| `.env.example` | Variabel baru + `MQTT_MAX_PAYLOAD_BYTES` |
| `package.json` | devDependency Tailwind + script build CSS |
| `README.md` | Dokumentasi alur, topik, endpoint, dashboard baru |

### 6.3 Tanggung jawab modul inti

**`src/otp/store.js`**

- `create({ deviceId, codeHash, expiresAt, maxAttempts, courierName, courierPhone, createdBy })`
- `findActiveByDevice(deviceId)`
- `getById(id)`, `list({ deviceId, status })`
- `revoke(id)`, `markUsed(id, sessionId)`
- `recordAttempt(id)`
- `getStats()`, `clear()`

**`src/otp/service.js`**

- `generateOtp({ deviceId, ttlSeconds, maxAttempts, courierName, courierPhone })`
  → `{ id, code /* full, sekali return */, codeMasked, expiresAt }`
- Hash: `HMAC-SHA256(secret, code)` atau `scrypt`; perbandingan `timingSafeEqual`.
- `verifyOtp({ deviceId, code })` → `{ granted, reason, otpId, sessionId, attemptsLeft }`.
- `revokeOtp(id)`.
- Rate limit per device (token bucket yang sudah ada, `createRateLimiter`).

**`src/box/store.js`**

- **Device state**: `upsertStatus(deviceId, status)`, `getDevice`, `listDevices`.
- **Session**: `openSession({ deviceId, otpId, courierName, courierPhone })`,
  `completeSession(sessionId, { weight, ... })`, `cancelSession`, `listSessions`,
  `getSession`.
- **Event log**: `addEvent(event)`, `listEvents({ deviceId, limit })`.
- **Access log**: `addAccessLog(entry)`, `listAccessLogs({ deviceId, limit })`.
- **Notification state**: `markNotification(sessionId, { status, sentAt, error })`.
- Statistik: total paket, grant/deny, notifikasi terkirim/gagal.

**`src/mqtt/boxHandlers.js`**

- `handleAccessRequest(raw, { clientId })`:
  parse → rate limit → `verifyOtp` → publish `access/result` → tulis access log →
  bila granted: buka `session` + `openSession`.
- `handleEvent(raw, { clientId })`:
  parse → validasi `type` → `boxStore.addEvent` → update state/sesi:
  - `unlocked` → update door/lock (pintu logis terbuka).
  - `flow_completed` → validasi berat (threshold) → simpan `packageWeight`.
  - `locked` → `completeSession` + trigger notifikasi WhatsApp.
  - Event legacy `door_opened`/`package_placed`/`door_closed` tetap diterima.
- `handleStatus(raw, { clientId })`: update device state + snapshot.
- `handleCommandAck(raw, { clientId })`: update status command (opsional audit).

**`src/services/notificationService.js`**

- `sendOtpToCourier({ to, code, deviceId, expiresAt })` → `whatsappService.sendText`.
- `notifyPackageReceived({ session })` → pesan ke `OWNER_WHATSAPP_NUMBER`.
- Idempotency per `sessionId` (pakai `createTtlCache`) agar tidak kirim ganda.
- Retry terbatas (mis. 2x) dengan backoff; simpan hasil ke `boxStore`.
- Bila WhatsApp belum connect: `status: 'pending'`, tidak crash; bisa di-retry
  manual lewat `POST /api/notifications/:sessionId/resend`.

---

## 7. Data Model (In-Memory)

### 7.1 OTP

```js
{
  id, deviceId,
  codeHash,            // HMAC/scrypt, TIDAK pernah disimpan plaintext
  codeMasked,          // "••••13" (opsional untuk list)
  courierName, courierPhone,
  createdAt, expiresAt,
  maxAttempts, attempts,
  status: 'active' | 'used' | 'expired' | 'revoked',
  usedAt, sessionId, createdBy,
  whatsapp: { status: 'sent'|'pending'|'failed', sentAt, error }
}
```

### 7.2 Package Session

```js
{
  id, deviceId, otpId,
  courierName, courierPhone,
  status: 'awaiting_package' | 'ready_to_lock' | 'completed' | 'cancelled' | 'timeout',
  openedAt, completedAt,
  weightBefore, packageWeight,
  door: 'open'|'closed',
  lock: 'unlocked'|'locked',
  notification: { status, sentAt, error, attempts },
  events: [eventId]
}
```

### 7.3 Event

```js
{ id, deviceId, sessionId, type, weight, unit, door, lock, ts, meta }
```

### 7.4 Access Log

```js
{
  id, deviceId, sessionId, otpId,
  at, result: 'granted' | 'denied',
  reason, codeMasked,
  courierName, clientId
}
```

### 7.5 Device Box State

```js
{
  deviceId, door, lock, weight, unit, state,
  sessionId, calibrationFactor, firmware,
  lastSeenAt, online,
  lastEventAt, lastAccessAt
}
```

---

## 8. REST API (Penambahan)

Semua di bawah `/api`, tetap dilindungi `x-api-key` bila `API_KEY` diisi.

| Method | Endpoint | Body / Query | Keterangan |
| --- | --- | --- | --- |
| POST | `/api/otp` | `{ deviceId, ttlSeconds?, maxAttempts?, courierName?, courierPhone?, sendWhatsApp? }` | Buat OTP; kode penuh dikembalikan **sekali** |
| GET | `/api/otp` | `?deviceId=&status=&limit=` | Daftar OTP (kode ter-mask) |
| GET | `/api/otp/:id` | — | Detail OTP |
| POST | `/api/otp/:id/revoke` | — | Cabut OTP |
| GET | `/api/box/devices` | — | Device + door/lock/weight/online |
| GET | `/api/box/:deviceId` | — | Detail device + sesi terakhir |
| GET | `/api/box/:deviceId/sessions` | `?limit=` | Riwayat sesi paket |
| GET | `/api/box/:deviceId/events` | `?limit=` | Riwayat aktivitas |
| GET | `/api/access-logs` | `?deviceId=&limit=` | Log akses (semua / per device) |
| POST | `/api/box/:deviceId/unlock` | `{ reason? }` | Buka kunci darurat (source `emergency`) |
| POST | `/api/box/:deviceId/lock` | — | Kunci manual |
| POST | `/api/box/:deviceId/calibrate` | `{ factor }` atau `{ knownWeight, raw }` | Kirim kalibrasi ke device |
| POST | `/api/box/:deviceId/tare` | — | Tare remote |
| GET | `/api/whatsapp/status` | — | Status koneksi + QR (bila ada) |
| POST | `/api/whatsapp/send` | `{ to, message }` | Kirim pesan manual (mengaktifkan route lama) |
| POST | `/api/notifications/:sessionId/resend` | — | Retry notifikasi paket |

Endpoint lama **tetap**:

| Method | Endpoint |
| --- | --- |
| GET | `/api/loadcell/latest`, `/history`, `/devices`, `/stats` |
| GET | `/api/relay/devices`, `/api/relay/:deviceId`, `/api/relay/stats` |
| POST | `/api/relay/:deviceId` |
| GET | `/api/mqtt/status`, `/api/status`, `/api/info`, `/health` |

Catatan: `/api/status` diubah agar melaporkan WhatsApp **aktif** (bukan hardcoded
`enabled:false`) dengan fallback aman bila belum connect.

---

## 9. Environment Variables (Penambahan)

```env
# ===== WhatsApp =====
WHATSAPP_ENABLED=true
OWNER_WHATSAPP_NUMBER=628xxxxxxxxxx
NOTIFY_OWNER_ON_PACKAGE=true

# ===== OTP =====
OTP_LENGTH=6
OTP_TTL_SECONDS=300
OTP_MAX_ATTEMPTS=5
OTP_HASH_SECRET=ganti-dengan-string-acak-panjang
OTP_RATE_LIMIT_PER_MINUTE=10

# ===== Paket / Load Cell =====
PACKAGE_MIN_WEIGHT_G=50
PACKAGE_WEIGHT_STABLE_MS=1500
PACKAGE_FLOW_TIMEOUT_MS=600000

# ===== Kalibrasi =====
LOADCELL_DEFAULT_FACTOR=101.785
LOADCELL_MIN_FACTOR=0.001
LOADCELL_MAX_FACTOR=1000000

# ===== Dashboard/Tailwind (build time) =====
# tidak dibaca runtime; hanya untuk script build CSS
```

`WHATSAPP_ENABLED` default **false** agar broker tetap bisa jalan tanpa login
(bukan breaking change), dinyalakan eksplisit untuk demo.

---

## 10. WhatsApp / Baileys

### 10.1 Aktivasi

1. `src/index.js`: setelah config dibaca, bila `config.whatsapp.enabled` →
   `await startWhatsApp()` (atau fire-and-forget + log), lalu `startMqtt()`.
2. `src/whatsapp.js` sudah memancarkan `EVENTS.WHATSAPP_STATUS`; di
   `src/mqtt/index.js` listener memanggil `publishStatus()` ke
   `iot/whatsapp/status` (retained). Topik legacy sudah ada di `topics.js`.
3. `stopWhatsApp()` dipanggil saat shutdown (setelah `stopMqtt()`).

### 10.2 Notifikasi yang dikirim

| Kejadian | Penerima | Isi |
| --- | --- | --- |
| OTP dibuat + `sendWhatsApp: true` | Nomor kurir | Kode, device, masa berlaku |
| Paket selesai & valid | `OWNER_WHATSAPP_NUMBER` | Device, berat, waktu, sesi |
| Gagal kirim | — | Status `failed` + retry manual |

### 10.3 Degradasi & idempotency

- WhatsApp belum connect → `sendText` melempar `WHATSAPP_UNAVAILABLE`; tangkap,
  simpan status `pending/failed`, alur box tetap sukses.
- Dedupe per `sessionId` (QoS 1 bisa duplikat).
- Rate limit pengiriman global (mis. 30/menit) untuk melindungi nomor.

---

## 11. Kalibrasi Load Cell

### 11.1 Backend

- Simpan `calibrationFactor` per device di `loadcellStore` (in-memory).
- `POST /api/box/:deviceId/calibrate`:
  - Jika `{ factor }`: validasi rentang → kirim command `set_calibration`.
  - Jika `{ knownWeight, raw }`: hitung `factor = raw / knownWeight` (atau sesuai
    rumus firmware) → kirim command.
- `POST /api/box/:deviceId/tare` → command `tare`.
- Tunggu `command/ack`; simpan hasil & tampilkan status di dashboard.
- Endpoint bisa membaca factor terakhir via `GET /api/box/:deviceId`.

### 11.2 Firmware

- `loadcell_module` menerima `loadcellSetFactor(float)`, `loadcellGetFactor()`,
  `loadcellTare()`.
- Factor disimpan di **NVS** (`storage_module`, library `Preferences`) agar
  bertahan setelah reboot.
- Saat boot: baca factor dari NVS; bila kosong pakai default `config.h`.
- Command `set_calibration`/`tare` men-trigger fungsi di atas lalu publish ack.

### 11.3 Dashboard

- Panel "Kalibrasi":
  - tampilkan factor tersimpan,
  - input factor manual,
  - mode dua titik (berat diketahui + raw opsional),
  - tombol Tare dengan konfirmasi "pastikan timbangan kosong".

---

## 12. Firmware ESP32 — Desain Modular

### 12.1 Struktur file (flat, konsisten dengan gaya sekarang)

```text
project_uas_iot/
├── project_uas_iot.ino      # setup/loop: inisialisasi + orkestrasi ringan
├── config.h                 # semua pin/credential/topik/konstanta
├── wifi_module.h/.cpp       # WiFi + reconnect (tetap)
├── mqtt_module.h/.cpp       # MQTT; diperluas untuk topik box
├── loadcell_module.h/.cpp   # HX711; tambah set/get factor + persist
├── lcd_module.h/.cpp        # LCD; tambah helper prompt/menu
├── relay_module.h/.cpp      # aktuator solenoid (tetap)
├── keypad_module.h/.cpp     # BARU: scan keypad 4x4 + debounce
├── lock_module.h/.cpp       # BARU: buka/kunci (ON sampai D, tanpa auto-OFF)
├── storage_module.h/.cpp    # BARU: NVS (factor, config)
├── box_flow_module.h/.cpp   # BARU: state machine alur paket
├── otp_input_module.h/.cpp  # BARU: buffer input OTP + format LCD
└── event_module.h/.cpp      # BARU: builder & publisher event/status
```

### 12.2 Tanggung jawab modul

| Modul | Fungsi utama |
| --- | --- |
| `keypad_module` | `keypadInit()`, `keypadPoll()` → `char` (0 kalau tidak ada), mapping 4x4, debounce |
| `lock_module` | `lockInit()`, `lockUnlock(reason)`, `lockLock()`, `lockIsUnlocked()`; solenoid ON sampai `D` |
| `otp_input_module` | `otpInputReset()`, `otpInputHandleKey(char)`, `otpInputGetCode()`, `otpInputIsComplete()` |
| `box_flow_module` | state machine: `boxFlowInit()`, `boxFlowLoop()`, `boxFlowHandleKey()`, `boxFlowOnAccessResult()`, `boxFlowOnWeight()` |
| `event_module` | `eventPublish(type, extra)`, `statusPublish()`, builder JSON |
| `storage_module` | `storageBegin()`, `storageLoadFactor()`, `storageSaveFactor()` |
| `mqtt_module` | `mqttSubscribe(topic, qos)`, `mqttPublish(topic, payload, retain)`, dispatch callback ke modul |

Pola dispatch: `mqtt_module` menyimpan daftar callback `(topic, message)`.
Modul `box_flow_module` mendaftarkan handler untuk `access/result` dan
`command`. Ini menghindari `mqtt_module` mengetahui detail box.

### 12.3 Pin & wiring (contoh — samakan di `config.h`)

| Komponen | Pin ESP32 | Catatan |
| --- | --- | --- |
| HX711 DOUT | 19 | tetap |
| HX711 SCK | 18 | tetap |
| Relay / Solenoid | 17 | **samakan dengan README (perbaiki 26 → 17)** |
| LCD SDA / SCL | 21 / 22 | tetap |
| Keypad Row 1–4 | 13, 12, 14, 27 | output scan |
| Keypad Col 1–4 | 26, 25, 33, 32 | input pull-up |
| Buzzer (opsional) | 2 | feedback |
| LED indikator (opsional) | 15 | status |

Hindari GPIO 6–11 (flash) dan hati-hati strapping pin (0, 2, 12, 15). Pin di atas
hanya contoh; final disesuaikan board.

### 12.4 Keypad 4x4 — mapping tombol

Menggunakan library **Keypad** (Mark Stanley / Alexander Brevig) atau scan
manual. Keymap:

```text
[1] [2] [3] [A]     A = Info/Status
[4] [5] [6] [B]     B = Tare (maintenance, hanya saat IDLE/LOCKED)
[7] [8] [9] [C]     C = Batal / kembali
[*] [0] [#] [D]     * = Hapus, # = Kirim OTP, D = Selesai
```

Perilaku:

| Konteks | Tombol | Aksi |
| --- | --- | --- |
| IDLE/LOCKED | `0-9` | Tambah digit OTP |
| IDLE/LOCKED | `*` | Hapus digit terakhir |
| IDLE/LOCKED | `#` | Kirim OTP (publish `access/request`) |
| IDLE/LOCKED | `C` | Reset input |
| IDLE/LOCKED | `A` | Tampilkan status (door/lock/berat) |
| WAIT_PACKAGE | `D` | Selesai (validasi berat lalu `flow_completed`) |
| WAIT_PACKAGE | `C` | Batal (event `flow_cancelled`) |
| WAIT_PACKAGE | `A` | Tampilkan berat & status |
| semua state non-IDLE | `B` | Diabaikan (hindari tare saat paket di dalam) |

### 12.5 State machine firmware

```text
            (boot)
              │
              ▼
   ┌─────────────────────┐   OTP valid (access/result granted)
   │        IDLE         │ ──────────────────────────────────────┐
   │  LCD: "Masukkan OTP"│                                       │
   └─────────┬───────────┘                                       ▼
             │ OTP salah/timeout                        ┌────────────────┐
             └──► tampilkan error, kembali IDLE         │   VERIFYING    │
                                                       │ tunggu result  │
                                                       └───────┬────────┘
                                                               │ granted
                                                               ▼
                                                     ┌────────────────────┐
                                                     │   WAIT_PACKAGE     │
                                                     │ relay ON (terbuka) │
                                                     │ LCD: berat + "D"   │
                                                     └───────┬────────────┘
                                        tombol 'D' & berat valid
                                                               ▼
                                                     ┌────────────────────┐
                                                     │      LOCKING       │
                                                     │ flow_completed →   │
                                                     │ relay OFF → locked │
                                                     └───────┬────────────┘
                                                               ▼
                                                     ┌────────────────────┐
                                                     │        IDLE        │
                                                     │ publish status     │
                                                     └────────────────────┘
```

Aturan tambahan:

- `flow_completed` hanya dikirim bila `weight >= PACKAGE_MIN_WEIGHT_G` dan stabil
  selama `PACKAGE_WEIGHT_STABLE_MS`. Jika tidak, LCD menampilkan peringatan dan
  tetap di `WAIT_PACKAGE`.
- Tidak ada sensor pintu/reed switch dan tidak ada auto-OFF solenoid. Relay tetap
  ON selama `WAIT_PACKAGE` sampai kurir menekan `D`.
- Menekan `D` langsung mengunci: firmware mengirim `flow_completed` lalu `locked`.
- Timeout alur (`PACKAGE_FLOW_TIMEOUT_MS`) → event `flow_cancelled` + kembali
  IDLE; backend menandai sesi `timeout`.
- Semua transisi memanggil `statusPublish()` (retained) agar dashboard sinkron.

### 12.6 Event & status publish

- Subscribe: `iot/box/<id>/access/result`, `iot/box/<id>/command`.
- Publish: `access/request`, `event`, `status`, `command/ack`.
- `status` di-publish minimal saat: boot, connect, setiap transisi state, dan
  periodik (mis. 10s) sebagai heartbeat.

### 12.7 `config.h` tambahan (contoh)

```cpp
// Keypad 4x4
constexpr int KEYPAD_ROWS = 4;
constexpr int KEYPAD_COLS = 4;
constexpr int KEYPAD_ROW_PINS[KEYPAD_ROWS] = {13, 12, 14, 27};
constexpr int KEYPAD_COL_PINS[KEYPAD_COLS] = {26, 25, 33, 32};
constexpr char KEYPAD_KEYS[KEYPAD_ROWS][KEYPAD_COLS] = {
  {'1','2','3','A'},
  {'4','5','6','B'},
  {'7','8','9','C'},
  {'*','0','#','D'},
};

// Aktuator
constexpr int BUZZER_PIN = 2;
constexpr int SOLENOID_PIN = RELAY_PIN;

// Keamanan & alur
constexpr uint8_t OTP_LENGTH = 6;
constexpr unsigned long OTP_VERIFY_TIMEOUT_MS = 8000;
constexpr unsigned long PACKAGE_FLOW_TIMEOUT_MS = 10UL * 60UL * 1000UL;
constexpr unsigned long EMERGENCY_OPEN_MAX_MS = 60UL * 1000UL;
constexpr float PACKAGE_MIN_WEIGHT_G = 50.0f;

// Topik box
constexpr const char* MQTT_TOPIC_BOX_BASE = "iot/box";
constexpr const char* MQTT_DEVICE_ID = "esp32-package-box-01";
```

---

## 13. Web Dashboard (Tailwind CSS)

### 13.1 Pendekatan build

- Tambah devDependency: `tailwindcss`, `@tailwindcss/cli`.
- Source: `public/input.css` (`@import "tailwindcss";` + `@theme`/custom layer).
- Output: `public/styles.css` (di-commit agar demo tanpa build).
- Script:

```json
{
  "scripts": {
    "build:css": "npx @tailwindcss/cli -i ./public/input.css -o ./public/styles.css --minify",
    "watch:css": "npx @tailwindcss/cli -i ./public/input.css -o ./public/styles.css --watch"
  }
}
```

- `npm run dev` disarankan menjalankan `watch:css` + nodemon (opsional via
  `concurrently`, atau dokumentasikan dua terminal agar tidak menambah dependency).
- Fallback demo cepat: Play CDN (`https://cdn.tailwindcss.com`) — dicatat sebagai
  alternatif, bukan default.

### 13.2 Struktur frontend

```text
public/
├── index.html          # markup Tailwind (dashboard)
├── input.css           # source Tailwind
├── styles.css          # hasil build (di-commit)
└── app.js              # ESM; boleh dipecah:
    ├── js/api.js       # fetch helper + API key
    ├── js/dashboard.js # render card + polling
    ├── js/otp.js       # form & list OTP
    ├── js/access.js    # log akses + riwayat sesi
    ├── js/lock.js      # kontrol kunci + emergency
    └── js/calibration.js
```

Untuk kesederhanaan, boleh tetap satu `app.js` dengan bagian bernama jelas.
Pemecahan file bersifat opsional namun disarankan agar konsisten modular.

### 13.3 Tata letak & komponen

```text
┌─────────────────────────────────────────────────────────────────────┐
│ Header: logo | Broker badge | WhatsApp badge | Device selector | ⚙  │
├─────────────────────────────────────────────────────────────────────┤
│ [ Card Berat Load Cell ] [ Card Status Pintu ] [ Card Kunci/Online ] │
├─────────────────────────────────────────────────────────────────────┤
│ Panel OTP                         │ Panel Kontrol Kunci             │
│ - form buat OTP                   │ - Kunci   (relay off)           │
│ - kode + copy                     │ - Buka Darurat (konfirmasi)     │
│ - daftar OTP aktif + revoke       │ - status command (pending/ok)   │
├───────────────────────────────────┴─────────────────────────────────┤
│ Panel Kalibrasi Load Cell (factor, tare, dua titik)                  │
├─────────────────────────────────────────────────────────────────────┤
│ Tabel Riwayat Aktivitas (sesi paket)                                 │
│ Tabel Log Akses (granted/denied + reason)                            │
└─────────────────────────────────────────────────────────────────────┘
```

Komponen wajib:

1. **Card berat** — nilai besar `weight` + unit + `raw` + waktu update + status
   online device.
2. **Card status pintu** — `Tertutup/Terbuka`, `Terkunci/Terbuka`, ikon & warna
   (hijau/merah/kuning).
3. **Panel OTP** — device, nama/HP kurir, TTL, toggle "kirim via WhatsApp";
   hasil kode ditampilkan sekali + tombol salin; tabel OTP aktif dengan revoke.
4. **Panel kunci** — tombol Kunci / Buka Darurat (modal konfirmasi + alasan),
   tampilkan status command terakhir.
5. **Tabel riwayat** — waktu, kurir, device, berat, status sesi, status notifikasi.
6. **Tabel log akses** — waktu, device, hasil, alasan, kode ter-mask.
7. **Panel kalibrasi** — input factor, tombol tare, status ack.
8. **Toast/banner** — error API key, WhatsApp belum connect, device offline.

### 13.4 Perilaku

- Polling tetap (2s) untuk ringan; opsional SSE/WebSocket di fase lanjut.
- `x-api-key` disimpan di `localStorage` (mekanisme lama dipertahankan).
- Konfirmasi wajib untuk "Buka Darurat" dan "Tare".
- Semua nilai dari server di-escape sebelum masuk DOM (pola `escapeHtml` lama
  tetap dipakai) untuk mencegah XSS.

---

## 14. Strategi Pengujian

### 14.1 Backend unit (`node:test`)

- OTP: generate format/length, hash tidak plaintext, verify benar/salah,
  expired, single-use, attempts limit, revoke.
- Access log tercatat untuk granted & denied.
- Box store: transisi sesi (`awaiting_package` → `completed`, `timeout`,
  `cancelled`), validasi berat minimum.
- Kalibrasi: hitung factor dari `knownWeight`/`raw`, validasi rentang.
- Notification idempotency: `sessionId` sama tidak kirim dua kali (mock send).

### 14.2 Backend integration (`test/box.test.js`, `test/otp.test.js`)

- Start broker port 0 + WhatsApp di-mock.
- Publish `access/request` kode benar → terima `access/result granted` + sesi dibuat.
- Kode salah → `denied INVALID_CODE`, access log `denied`.
- OTP dipakai dua kali → `ALREADY_USED`.
- OTP expired → `EXPIRED`.
- > max attempts → `TOO_MANY_ATTEMPTS`.
- Event `unlocked → flow_completed → locked` dengan berat valid → sesi
  `completed` + notifikasi dipanggil sekali.
- Berat di bawah minimum → sesi **tidak** completed, tidak ada notifikasi.
- ACL: device A tidak bisa publish event device B; subscribe `box/#` ditolak.
- Retained `box/<id>/status` diterima client baru.
- Command `set_calibration` → device ack → factor tersimpan.
- Regression: seluruh test loadcell & relay lama tetap lulus.

### 14.3 Firmware (manual test matrix)

| No | Skenario | Ekspektasi |
| --- | --- | --- |
| 1 | Boot, WiFi+MQTT connect | Status retained terkirim, LCD "Masukkan OTP" |
| 2 | Input OTP salah | LCD error, backend log `denied`, tetap IDLE |
| 3 | Input OTP benar | Relay ON, LCD "Taruh paket", event `unlocked` |
| 4 | Taruh beban, tekan D | `flow_completed` terkirim dengan berat |
| 5 | Tekan D setelah paket stabil | Relay OFF, event `flow_completed` + `locked`, sesi completed |
| 6 | Tekan D saat kosong | Ditolak, LCD peringatan |
| 7 | Diamkan alur > `PACKAGE_FLOW_TIMEOUT_MS` | Timeout → `flow_cancelled`, relay OFF |
| 8 | Kalibrasi dari dashboard | Factor tersimpan di NVS, ack sukses |
| 9 | Reboot setelah kalibrasi | Factor tetap (NVS) |
| 10 | Buka darurat dari dashboard | Relay ON + event + access log |
| 11 | MQTT putus saat input OTP | Timeout LCD, tidak crash |
| 12 | WhatsApp belum login | Alur box tetap sukses, notifikasi pending |

### 14.4 Dashboard (manual)

- Buat OTP → tampil & bisa disalin; OTP muncul di list.
- Buka darurat → konfirmasi → status command berubah.
- Card berat & pintu update setelah event.
- Kalibrasi factor → ack sukses.
- Tabel riwayat & log akses terisi.
- Responsif mobile (Tailwind breakpoints).

---

## 15. Rencana Implementasi Bertahap

> Status implementasi per 10 Desember 2026. Item hardware/E2E yang belum
> dijalankan di alat nyata tetap tidak dicentang.

### Fase 0 — Persiapan & konsistensi

- [x] Perbaiki inkonsistensi pin & dokumentasi (§2.1).
- [x] Tambah `MQTT_MAX_PAYLOAD_BYTES` ke `.env.example`.
- [ ] Backup kedua project (git init/commit atau salinan folder).
      Catatan: kedua folder belum berupa repo git; backup manual belum dibuat.
- [x] Siapkan `agents/full-recap-changes.md` (diisi di Fase 6).

**Acceptance:** dokumentasi pin konsisten; `.env.example` lengkap; tidak ada
perubahan perilaku runtime.

### Fase 1 — Backend OTP + domain box (tanpa WhatsApp & tanpa dashboard)

- [x] `src/otp/store.js`, `service.js`, `validate.js`.
- [x] `src/box/store.js`, `stateMachine.js`, `notifications.js`.
- [x] `src/mqtt/topics.js`: builder/parser topik box.
- [x] `src/mqtt/auth.js`: ACL box.
- [x] `src/mqtt/boxHandlers.js` + wiring di `src/mqtt/index.js`.
- [x] `src/config.js`: blok `otp`, `package`, `calibration`.
- [x] REST: OTP CRUD, box devices/state, sessions, events, access logs,
      unlock/lock, calibrate/tare.
- [x] `src/app.js`: info + health ringkas.
- [x] Test unit + integration box/otp; test lama tetap hijau.

**Acceptance:** OTP bisa dibuat & diverifikasi via MQTT; sesi paket terbentuk dari
event; REST menampilkan data; ACL box benar; `npm test` hijau.

### Fase 2 — WhatsApp & notifikasi

- [x] `WHATSAPP_ENABLED` + start/stop di `src/index.js`.
- [x] `src/mqtt/index.js`: publish status WhatsApp retained.
- [x] `src/services/notificationService.js` + `src/box/notifications.js`.
- [x] Kirim OTP ke kurir (opsional per request).
- [x] Notifikasi paket masuk ke pemilik saat sesi `completed`.
- [x] Idempotency + retry + status notifikasi di store.
- [x] REST `/api/whatsapp/status`, `/api/whatsapp/send`, resend notifikasi.
- [x] `src/routes/api.js` `/api/status` melaporkan WhatsApp sebenarnya.

**Acceptance:** OTP & notifikasi terkirim saat WhatsApp connect; bila belum
connect alur box tetap sukses dan status tercatat; tidak ada kirim ganda.

### Fase 3 — Firmware ESP32 modular

- [x] `keypad_module`, `lock_module`, `storage_module`,
      `otp_input_module`, `event_module`, `box_flow_module`.
- [x] Perluas `mqtt_module` (subscribe/publish/dispatch).
- [x] Perluas `loadcell_module` (set/get factor + NVS).
- [x] Perluas `lcd_module` (helper `showText`/`showLines` + render state machine).
- [x] `config.h`: pin keypad/solenoid/buzzer + konstanta alur.
- [x] `project_uas_iot.ino`: orkestrasi state machine.
- [x] Compile firmware dengan `arduino-cli` (board `esp32:esp32:esp32`).
- [ ] Uji manual matriks §14.3 di hardware nyata.

**Acceptance:** Alur OTP → buka → taruh → selesai → kunci berjalan penuh; data
berat/pintu terkirim; safety solenoid aktif; factor kalibrasi persist.
Catatan: kode sudah lengkap dan compile sukses; pengujian alat nyata menunggu
hardware.

### Fase 4 — Dashboard Tailwind

- [x] Setup Tailwind build + script (`build:css`, `watch:css`).
- [x] Rewrite `public/index.html` dengan komponen §13.3.
- [x] Refactor `public/app.js` (API, polling, render).
- [x] Panel OTP, kunci darurat, card berat/pintu, dua tabel, kalibrasi.
- [x] Empty state, loading, error, toast, modal konfirmasi.
- [x] Responsif mobile (`sm`/`md`/`lg` breakpoint Tailwind).

**Acceptance:** Semua fungsi dashboard berjalan; tidak ada regresi API; tampilan
Tailwind konsisten; build CSS sukses.

### Fase 5 — Hardening & integrasi

- [x] Rate limit OTP & brute force.
- [x] Validasi input ketat + pesan error konsisten.
- [x] Logging terstruktur (`[OTP]`, `[BOX]`, `[NOTIFY]`).
- [ ] Uji end-to-end dengan ESP32 nyata.
- [x] Update `README.md` kedua project + `.env.example`.
- [x] Update `agents/planning-implementasi-full-flow.md` (status).

### Fase 6 — Dokumentasi recap

- [x] Tulis `agents/full-recap-changes.md` sesuai Rules #4:
      daftar file baru/diubah, kontrak topik final, endpoint, env, cara uji,
      screenshot/log, catatan migrasi & risiko.

**Acceptance:** Recap lengkap; semua fase di atas tercentang (kecuali uji
hardware nyata); `npm test` hijau; alur end-to-end terbukti lewat simulasi
MQTT.

---

## 16. Risiko & Mitigasi

| Risiko | Dampak | Mitigasi |
| --- | --- | --- |
| OTP brute force | Paket dibuka orang tak berhak | Attempt limit, TTL pendek, rate limit, log akses |
| Solenoid panas (energized lama) | Kerusakan hardware | Solenoid tetap ON sampai `D`; pakai driver/self-latching yang aman, fuse, dan timeout alur `PACKAGE_FLOW_TIMEOUT_MS` |
| MQTT/network putus saat input OTP | Kurir tidak bisa buka | Timeout jelas di LCD, retry, opsi buka darurat |
| WhatsApp session logout | OTP/notifikasi gagal | Status retained, retry, fallback tampil kode di dashboard |
| Kirim notifikasi ganda (QoS 1) | Spam WA | Idempotency per `sessionId` |
| Store in-memory hilang saat restart | OTP/sesi/log hilang | Catat risiko; siapkan migrasi SQLite (fase lanjut) |
| Berat tidak stabil / drift | Validasi paket salah | Threshold + stable window, kalibrasi & tare |
| Keypad ghosting/bounce | Input salah | Debounce + keymap library Keypad |
| ACL salah → device terputus | Device tidak bisa publish | Uji ACL; pertahankan `clientId == deviceId` |
| Tailwind build butuh dependency | Demo gagal build | Commit `public/styles.css`; fallback CDN |
| Perubahan merusak test lama | Regresi | Jangan ubah topik/endpoint lama; jalankan `npm test` tiap fase |

---

## 17. Keamanan

1. OTP disimpan **hash** (HMAC/scrypt) + `timingSafeEqual`; plaintext hanya
   dikembalikan sekali saat pembuatan.
2. OTP single-use, TTL pendek (default 5 menit), attempt terbatas.
3. Rate limit pembuatan OTP dan percobaan verifikasi.
4. ACL box: device hanya topik miliknya; wildcard & topik server ditolak.
5. Buka kunci darurat wajib API key (bila aktif) + konfirmasi UI + alasan +
   tercatat di access log.
6. Jangan log kode OTP penuh; gunakan mask.
7. `OTP_HASH_SECRET` wajib diisi di production (startup error bila kosong +
   `NODE_ENV=production`).
8. Port 1883 tetap plaintext — jangan diekspos ke internet (sama seperti catatan
   lama).

---

## 18. Pertanyaan Terbuka (perlu konfirmasi sebelum implementasi)

1. **Sumber OTP untuk kurir:** dikirim otomatis via WhatsApp oleh sistem, atau
   pemilik menyalin dari dashboard lalu mengirim manual? (Rencana mendukung
   keduanya; default: dashboard menampilkan + opsi kirim WA.)
2. **Nomor tujuan notifikasi pemilik:** satu nomor tetap (`OWNER_WHATSAPP_NUMBER`)
   atau per device? (Rencana: satu nomor global untuk fase ini.)
3. **Kunci fail-safe vs fail-secure:** solenoid aktif = terbuka (fail-secure)
   atau aktif = terkunci (fail-safe)? (Asumsi: relay ON = solenoid unlock.)
4. **Batas berat minimum paket** (`PACKAGE_MIN_WEIGHT_G`) — nilai final?
5. **Apakah butuh database durable** untuk UAS, atau in-memory cukup?
6. **Pin final keypad/solenoid** — apakah mengikuti contoh di §12.3 atau board
   tertentu?

Jika tidak ada konfirmasi, implementasi memakai default yang tertulis di dokumen
ini.

---

## 19. Definition of Done

- Alur brief §3.1 berjalan end-to-end dengan ESP32 nyata.
- OTP dibuat dari dashboard, diverifikasi backend, single-use & TTL.
- Keypad 4x4, solenoid, load cell bekerja modular (tanpa sensor pintu).
- Data berat + status pintu/kunci terkirim ke MQTT dan tampil di dashboard.
- Notifikasi WhatsApp terkirim saat paket valid (dan OTP bila diaktifkan).
- Dashboard Tailwind memiliki: OTP, kunci darurat, card berat/pintu, tabel
  riwayat & log akses, kalibrasi factor.
- `npm test` hijau (lama + baru).
- Dokumentasi (`README`, `.env.example`, plan) diperbarui.
- `agents/full-recap-changes.md` dibuat dan lengkap.
