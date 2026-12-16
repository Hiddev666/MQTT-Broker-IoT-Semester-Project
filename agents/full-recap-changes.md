# Full Recap — Smart Package Box (Backend + Firmware + Dashboard)

Dokumen ini merangkum implementasi penuh sesuai
`agents/planning-implementasi-full-flow.md`: alur titip paket end-to-end dari
OTP kurir → keypad 4x4 → verifikasi backend → solenoid → load cell → MQTT →
notifikasi WhatsApp → dashboard Tailwind.

Status: **selesai untuk perangkat lunak**; pengujian di hardware nyata masih
menunggu alat (lihat §9).

---

## 1. Ringkasan hasil

| Area | Hasil |
| --- | --- |
| Backend | OTP (hash + TTL + single-use + attempt + rate limit), domain box (sesi/event/access log), MQTT box + ACL, REST baru, notifikasi WhatsApp, kalibrasi |
| Firmware | Modular flat: keypad, kunci/solenoid, NVS, state machine alur paket, event/status; topik legacy tetap |
| Dashboard | Rewrite Tailwind (build CLI, `styles.css` di-commit), `app.js` vanilla ESM, polling 2 detik |
| Kompatibilitas | Topik `iot/loadcell*`, `iot/relay/<deviceId>/*`, dan endpoint REST lama tetap berfungsi |
| Test | `npm test` **58/58 lulus**; build CSS sukses; `node --check public/app.js` sukses; firmware compile sukses (sebelum helper LCD terakhir) |

---

## 2. File baru / diubah

### 2.1 Backend (`D:\backend_uas_iot`)

**Baru**

| File | Isi |
| --- | --- |
| `src/otp/store.js` | Penyimpanan record OTP (hash, masked, status, attempts) in-memory + factory |
| `src/otp/service.js` | Generate/verify/revoke OTP, HMAC-SHA256, TTL, single-use, attempt, rate limit |
| `src/otp/validate.js` | Validasi input create OTP & deviceId |
| `src/box/store.js` | Device, sesi paket, event, access log, status notifikasi (in-memory + factory) |
| `src/box/stateMachine.js` | Transisi sesi dari event device (`unlocked` … `flow_cancelled`) |
| `src/box/notifications.js` | Composer pesan WhatsApp (OTP kurir, paket masuk pemilik) |
| `src/mqtt/boxHandlers.js` | Handler `access/request`, `event`, `status`, `command/ack`; `sendCommand` |
| `src/services/notificationService.js` | Kirim notifikasi, idempotensi per sesi, status pending/failed, resend |
| `src/services/whatsappService.js` | Pembungkus pengiriman teks + status koneksi |
| `public/input.css` | Source Tailwind v4 (theme + komponen) |
| `public/styles.css` | Hasil build minified (di-commit) |
| `test/otp.test.js` | Format, hash bukan plaintext, verify, expired, single-use, attempts, revoke, rate limit |
| `test/box.test.js` | Transisi sesi, access log granted/denied, berat minimum, timeout/cancel |
| `test/notification.test.js` | Idempotensi, WhatsApp unavailable tidak menggagalkan alur, resend |
| `scripts/box-sim.mjs` | Simulator device E2E tanpa hardware (`npm run sim:box`) |
| `agents/full-recap-changes.md` | Dokumen ini |

**Diubah**

| File | Perubahan |
| --- | --- |
| `src/config.js` | Blok `whatsapp`, `otp`, `package`, `calibration`; env baru |
| `src/app.js` | Info API + `/health` ringkas (MQTT, WhatsApp, OTP, box) |
| `src/index.js` | Start/stop WhatsApp sesuai `WHATSAPP_ENABLED`; publish status WA ke MQTT |
| `src/mqtt/topics.js` | Builder/parser topik box + status WhatsApp |
| `src/mqtt/auth.js` | ACL publish/subscribe topik box per device |
| `src/mqtt/index.js` | Wiring handler box, `sendBoxCommand`, `publishWhatsAppStatus`, metrik/topik |
| `src/loadcell/store.js` | Faktor kalibrasi per device (get/set, validasi batas) |
| `src/routes/api.js` | Endpoint OTP, box, access log, WhatsApp, notifikasi, kalibrasi |
| `src/whatsapp.js` | Status/QR terstruktur + start/stop aman |
| `public/index.html` | Dashboard Tailwind penuh |
| `public/app.js` | Polling REST, render aman (escape), aksi OTP/unlock/lock/tare/kalibrasi |
| `package.json` | Tailwind + `build:css`/`watch:css` |
| `.env.example` | Env OTP/package/kalibrasi/WhatsApp/MQTT payload |
| `README.md` | Dokumentasi backend + dashboard + firmware baru |
| `agents/testing-code-esp32-mqtt.md` | Pin HX711 19/18, client id = deviceId, catatan topik box |
| `agents/planning-implementasi-full-flow.md` | Checklist status implementasi |

### 2.2 Firmware (`D:\project_uas_iot`)

**Baru**

| File | Isi |
| --- | --- |
| `keypad_module.h/.cpp` | Scan keypad 4x4 + debounce |
| `lock_module.h/.cpp` | Buka/kunci solenoid; ON sampai `D` (tanpa auto-OFF) |
| `storage_module.h/.cpp` | NVS (Preferences) faktor kalibrasi |
| `otp_input_module.h/.cpp` | Buffer OTP + masking LCD |
| `box_flow_module.h/.cpp` | State machine alur paket + handler command |
| `event_module.h/.cpp` | Builder/publisher event + status retained |

**Diubah**

| File | Perubahan |
| --- | --- |
| `config.h` | Semua pin, topik box, device id, timeout, mapping keypad |
| `project_uas_iot.ino` | Orkestrasi modul + state machine |
| `mqtt_module.h/.cpp` | Subscribe `access/result` & `command`; publish request/event/status/ack |
| `loadcell_module.h/.cpp` | Set/get faktor, tare, baca stabil |
| `lcd_module.h/.cpp` | Helper `showLines` untuk prompt dua baris |
| `relay_module.h/.cpp` | Tetap dipakai sebagai aktuator solenoid |
| `README.md` | Ditulis ulang: wiring, kontrak MQTT box, keypad, alur, troubleshooting |

---

## 3. Kontrak MQTT final

Prefix default `iot`; `<id>` = `MQTT_DEVICE_ID` (contoh `esp32-package-box-01`).

| Topik | Arah | QoS | Retain | Isi |
| --- | --- | --- | --- | --- |
| `iot/loadcell` | device → server | 0/1 | tidak | sample berat (legacy) |
| `iot/loadcell/ack/<id>` | server → device | 1 | tidak | ack sample |
| `iot/loadcell/latest/<id>` | server → device | 1 | ya | sample terakhir |
| `iot/relay/<id>/set` | server → device | 1 | tidak | perintah relay legacy |
| `iot/relay/<id>/state` | device → server | 1 | ya | state relay |
| `iot/relay/<id>/ack` | device → server | 1 | tidak | ack relay |
| `iot/box/<id>/access/request` | device → server | 1 | tidak | OTP dari keypad |
| `iot/box/<id>/access/result` | server → device | 1 | tidak | hasil verifikasi |
| `iot/box/<id>/event` | device → server | 1 | tidak | event alur paket |
| `iot/box/<id>/status` | device → server | 1 | ya | status + heartbeat 10 dtk |
| `iot/box/<id>/command` | server → device | 1 | tidak | perintah dashboard |
| `iot/box/<id>/command/ack` | device → server | 1 | tidak | konfirmasi perintah |
| `iot/whatsapp/status` | server → semua | 1 | ya | status koneksi Baileys |

### 3.1 Payload kunci

```json
// access/request
{ "requestId": "req-1", "deviceId": "esp32-package-box-01", "code": "123456" }

// access/result
{ "requestId": "req-1", "granted": true, "reason": "OK",
  "sessionId": "uuid", "expiresAt": "ISO", "attemptsLeft": 3 }

// event (final; flow_completed dikirim tepat sebelum locked)
{ "deviceId": "esp32-package-box-01", "sessionId": "uuid",
  "type": "locked", "weight": 1250.0, "unit": "g",
  "door": "closed", "lock": "locked", "meta": { "firmware": "2.0.0" } }

// status (retained)
{ "deviceId": "esp32-package-box-01", "door": "closed", "lock": "locked",
  "weight": 0, "unit": "g", "state": "IDLE", "sessionId": null,
  "calibrationFactor": 101.785, "firmware": "2.0.0" }

// command
{ "requestId": "cmd-1", "command": "unlock", "source": "web" }
```

- Event firmware baru: `unlocked`, `flow_completed`, `locked`, `flow_cancelled`,
  `error`. Backend tetap menerima `door_opened`, `package_placed`, dan
  `door_closed` untuk firmware lama.
- `flow_cancelled` membawa `reason` (`USER_CANCEL`, `FLOW_TIMEOUT`,
  `REMOTE_LOCK`); `FLOW_TIMEOUT` menandai sesi `timeout`.
- Alasan akses: `OK`, `INVALID_CODE`, `EXPIRED`, `ALREADY_USED`, `REVOKED`,
  `NO_ACTIVE_OTP`, `TOO_MANY_ATTEMPTS`, `RATE_LIMITED`, `INVALID_DEVICE_ID`.
- Command: `unlock`, `lock`, `tare`, `set_calibration` (+`factor`), `reboot`.
  Ack gagal membawa `error` (`BUSY`, `INVALID_FACTOR`, `INVALID_COMMAND`, ...).

### 3.2 ACL

- Client id **wajib** sama dengan `deviceId` (firmware memakai `MQTT_DEVICE_ID`).
- Device hanya boleh publish topik miliknya: `access/request`, `event`,
  `status`, `command/ack` (+ legacy loadcell/relay miliknya).
- Device hanya boleh subscribe `access/result` dan `command` miliknya
  (+ legacy ack/latest/set).
- Publish ke topik server/device lain ditolak dan tercatat.

---

## 4. REST API final

Semua `/api` dilindungi `x-api-key` bila `API_KEY` diisi.

### Status

| Method | Endpoint |
| --- | --- |
| GET | `/health` |
| GET | `/api/info` |
| GET | `/api/status` |
| GET | `/api/mqtt/status` |

### OTP

| Method | Endpoint | Body / Query |
| --- | --- | --- |
| POST | `/api/otp` | `{ deviceId, ttlSeconds?, maxAttempts?, courierName?, courierPhone?, sendWhatsApp? }` |
| GET | `/api/otp` | `?deviceId=&status=&limit=` |
| GET | `/api/otp/:id` | — |
| POST | `/api/otp/:id/revoke` | — |

Kode penuh hanya ada di response `POST /api/otp` (`data.code`); selanjutnya
`codeMasked` (contoh `••••23`).

### Box, sesi, log

| Method | Endpoint | Body / Query |
| --- | --- | --- |
| GET | `/api/box/devices` | gabungan box + relay + load cell |
| GET | `/api/box/:deviceId` | detail + sesi/event terakhir |
| GET | `/api/box/:deviceId/sessions` | `?limit=` |
| GET | `/api/box/:deviceId/events` | `?limit=` |
| GET | `/api/access-logs` | `?deviceId=&result=&limit=` |
| POST | `/api/box/:deviceId/unlock` | `{ reason? }` |
| POST | `/api/box/:deviceId/lock` | — |
| POST | `/api/box/:deviceId/calibrate` | `{ factor }` atau `{ knownWeight, raw }` |
| POST | `/api/box/:deviceId/tare` | — |

### WhatsApp & notifikasi

| Method | Endpoint | Catatan |
| --- | --- | --- |
| GET | `/api/whatsapp/status` | status + QR bila menunggu login |
| POST | `/api/whatsapp/send` | `{ to, message }`; **503** `WHATSAPP_UNAVAILABLE` bila belum connect |
| POST | `/api/notifications/:sessionId/resend` | kirim ulang notifikasi paket; aman berulang |

### Legacy (tidak berubah)

`/api/loadcell/latest|history|devices|stats`,
`/api/relay/devices|stats|:deviceId` (GET/POST).

---

## 5. Environment variables baru

| Variable | Default | Keterangan |
| --- | --- | --- |
| `WHATSAPP_ENABLED` | `false` | Aktifkan Baileys (non-breaking) |
| `OWNER_WHATSAPP_NUMBER` | _(kosong)_ | Penerima notifikasi paket |
| `NOTIFY_OWNER_ON_PACKAGE` | `true` | Kirim notifikasi saat sesi selesai |
| `OTP_LENGTH` | `6` | 4–8 digit |
| `OTP_TTL_SECONDS` | `300` | Masa berlaku |
| `OTP_MAX_ATTEMPTS` | `5` | Batas percobaan |
| `OTP_HASH_SECRET` | _(kosong)_ | Secret HMAC; wajib production |
| `OTP_RATE_LIMIT_PER_MINUTE` | `10` | Verifikasi per device |
| `PACKAGE_MIN_WEIGHT_G` | `50` | Berat minimum paket valid |
| `PACKAGE_WEIGHT_STABLE_MS` | `1500` | Lama berat harus stabil |
| `PACKAGE_FLOW_TIMEOUT_MS` | `600000` | Timeout total alur |
| `LOADCELL_DEFAULT_FACTOR` | `101.785` | Faktor fallback |
| `LOADCELL_MIN_FACTOR` | `0.001` | Batas bawah |
| `LOADCELL_MAX_FACTOR` | `1000000` | Batas atas |
| `MQTT_MAX_PAYLOAD_BYTES` | `16384` | Batas payload broker |

---

## 6. Firmware

### 6.1 Alur state machine

```text
IDLE → (OTP + '#') → VERIFYING → (granted) → WAIT_PACKAGE (solenoid ON)
  → ('D' + berat valid/stabil) → flow_completed → locked → IDLE
```

- Tidak ada sensor pintu/reed switch. Status `door` diturunkan dari solenoid:
  ON = `open`, OFF = `closed`.
- Selama `WAIT_PACKAGE`, solenoid tetap ON sampai kurir menekan `D`; tidak ada
  auto-OFF 8 detik.
- `D` langsung mengunci box: firmware mengirim `flow_completed` (dengan berat)
  lalu `locked` dalam satu rangkaian.
- Timeout total `PACKAGE_FLOW_TIMEOUT_MS` → `flow_cancelled` (`FLOW_TIMEOUT`)
  dan solenoid OFF.
- `flow_completed` hanya dikirim bila berat ≥ minimum dan stabil; selain itu
  LCD memberi peringatan dan tetap di `WAIT_PACKAGE`.
- `unlock` darurat dari dashboard: buka solenoid, kunci kembali otomatis setelah
  `EMERGENCY_OPEN_MAX_MS` (60 detik).

### 6.2 Keypad 4x4

```text
[1] [2] [3] [A]     A = status
[4] [5] [6] [B]     B = tare (IDLE)
[7] [8] [9] [C]     C = batal / reset
[*] [0] [#] [D]     * = backspace, # = kirim OTP, D = selesai
```

### 6.3 Wiring (default `config.h`)

| Komponen | Pin |
| --- | --- |
| HX711 DOUT / SCK | GPIO 19 / 18 |
| Relay / Solenoid | GPIO 17 (aktif LOW) |
| LCD SDA / SCL | GPIO 21 / 22 |
| Keypad Row 1–4 | GPIO 13, 12, 14, 27 |
| Keypad Col 1–4 | GPIO 26, 25, 33, 32 |
| Buzzer / LED (opsional) | GPIO 2 / 15 |

Kalibrasi faktor disimpan di NVS dan bisa diubah dari dashboard
(`set_calibration`), sehingga tidak perlu upload ulang.

---

## 7. Dashboard

- Tailwind CSS v4 via build CLI (`npm run build:css`); `public/styles.css`
  di-commit agar demo langsung jalan.
- `public/app.js` vanilla ESM: polling 2 dtk untuk devices/detail/sesi/log,
  API key disimpan di `localStorage`, semua output di-escape.
- Panel: kartu berat/pintu/kunci/status, form OTP, tombol unlock/lock/tare,
  kalibrasi (faktor langsung atau dua titik), tabel sesi, tabel log akses,
  status WhatsApp.
- Konfirmasi memakai `<dialog>`; `returnValue` di-reset sebelum `showModal()`
  agar Esc/backdrop tidak memicu aksi lama.
- `GET /api/loadcell/latest` 404 ditangani `Promise.allSettled` (raw `—`).
- Layout responsif (`sm`/`md`/`lg`).

---

## 8. Keputusan implementasi

1. **Banyak OTP aktif per device diperbolehkan**; verifikasi memakai OTP aktif
   terbaru. Test mengisolasi store lewat `beforeEach` (bukan auto-revoke).
2. **`WHATSAPP_ENABLED` default false** agar tidak breaking; status tetap
   dipublish retained ke `iot/whatsapp/status`.
3. **Satu `public/app.js`** dengan section bernama (plan mengizinkan), bukan
   dipecah ke `public/js/*`.
4. **Persistence in-memory**; factory store dipertahankan untuk migrasi
   SQLite/PostgreSQL nanti.
5. **Firmware flat** di folder sketch (batasan Arduino IDE).
6. **`lcd_module` helper** `showLines` ditambahkan untuk prompt dua baris.
7. **Alasan pembatalan** (`reason`) diteruskan dari event firmware ke store,
   sesi, dan payload REST.

---

## 9. Pengujian & bukti

### 9.1 Otomatis

```text
npm test            → 58 tests, 58 pass, 0 fail
node --check public/app.js → OK
npm run build:css   → sukses (Tailwind v4.3.5, ±31 KB minified)
arduino-cli compile --fqbn esp32:esp32:esp32 → sukses
  (flash ±954.6 KB / 72%, RAM 14%, warning arsitektur LiquidCrystal I2C saja)
```

Cakupan test: validasi/store load cell, rate limiter, relay, broker MQTT
(auth, ack, retained latest, ACL load cell/relay/box), OTP (format, hash,
verify, expired, single-use, attempts, revoke, rate limit), box (transisi
sesi, access log granted/denied, berat minimum), notifikasi (idempotensi,
WhatsApp unavailable, resend).

### 9.2 Simulasi end-to-end (tanpa hardware)

Tersedia script permanen:

```bash
npm run sim:box   # server harus sudah berjalan
```

Script memakai device `esp32-package-box-sim` (tidak berebut client id dengan
ESP32 asli), membuat OTP lewat REST, menguji kode salah, menjalankan alur
`unlocked → flow_completed → locked` (tanpa event sensor pintu), memvalidasi
sesi/access log lewat REST, lalu menguji command `tare` + `command/ack`.
Hasil terakhir: **sukses** (sesi `completed`, berat 1250 g, access log
granted/denied, ack tercatat).

Dijalankan ulang dengan `PORT=3999`, `MQTT_PORT=18884`,
`WHATSAPP_ENABLED=false`:

1. `POST /api/otp` → kode dibuat.
2. Publish `access/request` → `access/result` granted + `sessionId`.
3. Publish event `unlocked` → `flow_completed` (1250 g) → `locked`.
4. `GET /api/box/:id`, `/sessions`, `/access-logs`, `/api/box/devices`
   menampilkan data yang sama dengan yang dirender dashboard.
5. Status retained `iot/box/<id>/status` terbaca setelah reconnect.

### 9.3 Manual (belum dijalankan)

- Matriks §14.3 di hardware nyata (OTP valid/invalid/expired, berat,
  solenoid tetap ON sampai `D`, kalibrasi NVS, reboot).
- Notifikasi WhatsApp nyata (butuh login Baileys).

---

## 10. Cara menjalankan & menguji

```powershell
# Backend
cd D:\backend_uas_iot
npm install
copy .env.example .env
npm run build:css     # hanya bila mengubah UI
npm run dev

# Firmware
# Buka D:\project_uas_iot\project_uas_iot.ino di Arduino IDE
# Board: ESP32 Dev Module, upload, Serial Monitor 115200
```

Uji cepat API:

```bash
curl -X POST "http://localhost:3000/api/otp" \
  -H "Content-Type: application/json" \
  -d '{"deviceId":"esp32-package-box-01","courierName":"JNE"}'

curl "http://localhost:3000/api/box/devices"
curl "http://localhost:3000/api/access-logs?deviceId=esp32-package-box-01"
```

Uji MQTT:

```bash
mosquitto_sub -h <ip> -p 1883 -u device -P rahasia \
  -t "iot/box/esp32-package-box-01/#" -v
```

---

## 11. Catatan migrasi & risiko

- **Data in-memory**: restart menghapus OTP/sesi/event/log. Migrasi ke
  SQLite/PostgreSQL memakai factory store yang sudah dipisah.
- **QoS 1 at-least-once**: gunakan `requestId`/`sessionId` untuk deduplikasi.
- **Broker plaintext 1883**: jangan diekspos ke internet; gunakan firewall/VPN
  dan selalu isi kredensial di production.
- **`OTP_HASH_SECRET` wajib** di production; tanpa itu service menolak jalan
  sesuai validasi config.
- **WhatsApp opsional**: kegagalan kirim tidak memblokir sesi; status
  `pending`/`failed` dan bisa di-resend.
- **Topik legacy dipertahankan**, tetapi device baru memakai `MQTT_DEVICE_ID`
  sebagai client id — device lama dengan client id berbeda perlu disesuaikan
  agar lolos ACL.
- **Belum ada backup git**: kedua folder bukan repo git; buat salinan manual
  sebelum perubahan besar berikutnya.
- **Uji hardware belum dilakukan**: risiko utama ada di wiring keypad,
  polaritas relay, dan kestabilan HX711.

---

## 12. Checklist fase

| Fase | Status |
| --- | --- |
| 0 — Persiapan & konsistensi | Selesai (backup git manual belum) |
| 1 — Backend OTP + domain box | Selesai |
| 2 — WhatsApp & notifikasi | Selesai (uji WA nyata belum) |
| 3 — Firmware modular | Selesai (compile; uji alat nyata belum) |
| 4 — Dashboard Tailwind | Selesai |
| 5 — Hardening & integrasi | Selesai (E2E hardware belum) |
| 6 — Dokumentasi recap | Selesai (dokumen ini) |
