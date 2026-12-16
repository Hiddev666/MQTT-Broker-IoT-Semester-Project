# ESP32 → MQTT Load Cell (HX711)

Panduan ini untuk mengirim data sensor **load cell** dari ESP32 ke broker MQTT
bawaan project. Broker sudah aktif secara langsung; tidak ada WhatsApp/Baileys
yang dijalankan.

> Panduan ini khusus alur **load cell legacy** (`iot/loadcell`, `iot/relay`).
> Firmware lengkap Smart Package Box (OTP, keypad 4x4, solenoid, kalibrasi NVS)
> ada di `D:\project_uas_iot` dan memakai topik tambahan
> `iot/box/<deviceId>/{access/request,access/result,event,status,command,command/ack}`.
> Lihat `D:\project_uas_iot\README.md` untuk wiring dan alur lengkapnya.

## 1. Alur

```text
┌──────────────┐   publish sample    ┌──────────────────────────────┐
│ ESP32+HX711  │ ──────────────────► │ Broker Aedes (TCP :1883)     │
│              │                     │                              │
│              │ ◄────────────────── │ ack (QoS 1)                  │
│              │ ◄────────────────── │ latest/<deviceId> (retained) │
└──────────────┘                     └──────────────────────────────┘
                                                │
                                                ▼
                                   REST /api/loadcell/*
```

Topik (prefix default `iot`):

| Topik                             | Arah            | QoS | Retain |
| --------------------------------- | --------------- | --- | ------ |
| `iot/loadcell`                    | ESP32 → broker  | 0/1 | tidak  |
| `iot/loadcell/ack/<deviceId>`     | broker → ESP32  | 1   | tidak  |
| `iot/loadcell/latest/<deviceId>`  | broker → ESP32  | 1   | ya     |

Payload sample:

```json
{
  "deviceId": "esp32-loadcell-01",
  "weight": 1234.5,
  "unit": "g",
  "raw": 8388607,
  "meta": { "firmware": "1.0.0" }
}
```

## 2. Jalankan broker

Isi `.env`:

```env
MQTT_ENABLED=true
MQTT_HOST=0.0.0.0
MQTT_PORT=1883
MQTT_USERNAME=device
MQTT_PASSWORD=rahasia
MQTT_TOPIC_PREFIX=iot

LOADCELL_RATE_LIMIT_PER_MINUTE=600
```

Lalu:

```powershell
npm run dev
```

Contoh log:

```text
[MQTT] Broker berjalan di mqtt://localhost:1883
[MQTT] Loadcell : iot/loadcell (device -> server, QoS 0/1)
[MQTT] Ack      : iot/loadcell/ack / iot/loadcell/ack/<deviceId>
[MQTT] Latest   : iot/loadcell/latest/<deviceId> (retained)
[Server] MQTT broker aktif sebagai endpoint utama data load cell.
```

> ESP32 harus memakai **IP LAN komputer**, bukan `localhost`. Cari dengan
> `ipconfig` (lihat `IPv4 Address`, mis. `192.168.1.10`).

Izinkan port `1883` di firewall Windows (PowerShell sebagai Administrator):

```powershell
New-NetFirewallRule -DisplayName "MQTT Broker 1883" -Direction Inbound -Protocol TCP -LocalPort 1883 -Action Allow
```

## 3. Wiring HX711

| HX711 | ESP32        | Keterangan                          |
| ----- | ------------ | ----------------------------------- |
| VCC   | 3V3 / 5V     | Ikuti modul; banyak modul mendukung 5V |
| GND   | GND          | Ground bersama                      |
| DT    | GPIO 19      | Data (DOUT)                         |
| SCK   | GPIO 18      | Clock                               |

Load cell 4 kabel: `E+`, `E-`, `A+`, `A-` ke terminal HX711 yang sesuai.
Gunakan sumber daya stabil; noise power supply adalah penyebab umum nilai
loncat-loncat.

## 4. Arduino IDE

1. Install **Arduino IDE 2.x**.
2. Tambahkan board ESP32:
   `File > Preferences > Additional boards manager URLs`:
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`
3. `Tools > Board > Boards Manager` → install **esp32 by Espressif Systems**.
4. `Tools > Manage Libraries` → install:
   - **PubSubClient** by Nick O'Leary (>= 2.8)
   - **HX711** by Bogdan Necula (bogde)
5. Pilih board **ESP32 Dev Module**, port COM yang muncul.
6. Serial Monitor **115200 baud**.

## 5. Kalibrasi singkat

1. Upload sketch dengan `CALIBRATION_FACTOR = 1.0`.
2. Buka Serial Monitor, pastikan timbangan **kosong**, catat nilai `raw` rata-rata
   (mis. `-120000`).
3. Taruh beban diketahui, mis. **1000 g**, catat `raw` (mis. `-7200000`).
4. Hitung:

```text
factor = (raw_beban - raw_kosong) / berat_gram
       = (-7200000 - (-120000)) / 1000
       = -7080
```

5. Isi `CALIBRATION_FACTOR = -7080.0`, upload ulang.
6. Sesuaikan sampai nilai `weight` sesuai timbangan referensi. Beberapa modul
   menghasilkan tanda negatif; itu normal.

## 6. Sketch lengkap `esp32_loadcell_mqtt.ino`

Ganti bagian `KONFIGURASI` sesuai jaringan, kredensial, dan hasil kalibrasi.

```cpp
/*
 * ESP32 Load Cell -> MQTT
 * Board   : ESP32 Dev Module
 * Library : PubSubClient >= 2.8, HX711 by bogde
 *
 * Alur:
 *   1. Connect Wi-Fi
 *   2. Connect MQTT (username/password dari .env)
 *   3. Subscribe ack + latest milik device ini
 *   4. Baca HX711 tiap SEND_INTERVAL_MS, publish ke iot/loadcell
 *   5. Tampilkan ack di Serial Monitor
 */

#include <WiFi.h>
#include <PubSubClient.h>
#include <HX711.h>

// ==================== KONFIGURASI ====================
const char* WIFI_SSID     = "GANTI_SSID";
const char* WIFI_PASSWORD = "GANTI_PASSWORD";

// IP LAN komputer yang menjalankan broker (BUKAN localhost)
const char* MQTT_HOST     = "192.168.1.10";
const uint16_t MQTT_PORT  = 1883;

// Samakan dengan MQTT_USERNAME / MQTT_PASSWORD di .env.
// Jika broker tanpa auth, kosongkan keduanya: "".
const char* MQTT_USERNAME = "device";
const char* MQTT_PASSWORD = "rahasia";

// Prefix topik mengikuti MQTT_TOPIC_PREFIX (default "iot").
const char* TOPIC_DATA    = "iot/loadcell";
const char* TOPIC_ACK_BASE    = "iot/loadcell/ack";
const char* TOPIC_LATEST_BASE = "iot/loadcell/latest";

// Identitas device. Harus unik dan hanya A-Z a-z 0-9 . _ : -
const char* DEVICE_ID = "esp32-loadcell-01";

// Pin HX711.
const uint8_t HX711_DOUT_PIN = 19;
const uint8_t HX711_SCK_PIN  = 18;

// Hasil kalibrasi. Lihat langkah kalibrasi di panduan.
const float CALIBRATION_FACTOR = -7080.0f;

// Interval publish.
const unsigned long SEND_INTERVAL_MS = 2000;

// Buffer PubSubClient. Naikkan jika payload/ack terpotong.
const uint16_t MQTT_BUFFER_SIZE = 1024;
// =====================================================

WiFiClient espClient;
PubSubClient mqtt(espClient);
HX711 scale;

String ackTopic;
String latestTopic;
unsigned long lastSendAt = 0;
unsigned long sentCount = 0;

void connectWiFi();
void connectMqtt();
void publishReading();
void mqttCallback(char* topic, byte* payload, unsigned int length);
String jsonValue(const String& json, const char* key);
const char* mqttStateText(int state);
void blinkLed(int times, int onMs, int offMs);

void setup() {
  Serial.begin(115200);
  delay(1000);

  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, LOW);

  Serial.println();
  Serial.println("=== ESP32 Load Cell -> MQTT ===");
  Serial.printf("Device  : %s\n", DEVICE_ID);
  Serial.printf("Broker  : %s:%u\n", MQTT_HOST, MQTT_PORT);
  Serial.printf("Data    : %s\n", TOPIC_DATA);

  ackTopic = String(TOPIC_ACK_BASE) + "/" + DEVICE_ID;
  latestTopic = String(TOPIC_LATEST_BASE) + "/" + DEVICE_ID;
  Serial.printf("Ack     : %s\n", ackTopic.c_str());
  Serial.printf("Latest  : %s\n", latestTopic.c_str());

  // HX711
  scale.begin(HX711_DOUT_PIN, HX711_SCK_PIN);
  scale.set_scale(CALIBRATION_FACTOR);

  Serial.print("[HX711] Menunggu sensor siap");
  unsigned long waitStart = millis();
  while (!scale.is_ready() && (millis() - waitStart) < 5000) {
    Serial.print('.');
    delay(200);
  }
  Serial.println();

  if (scale.is_ready()) {
    // Tare saat boot: pastikan timbangan kosong.
    scale.tare();
    Serial.println("[HX711] Tare selesai.");
  } else {
    Serial.println("[HX711] Sensor belum siap. Cek wiring dan power.");
  }

  connectWiFi();

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(10);
  mqtt.setBufferSize(MQTT_BUFFER_SIZE);

  // Kurangi power-save Wi-Fi agar koneksi MQTT lebih stabil.
  WiFi.setSleep(false);
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
    if (WiFi.status() != WL_CONNECTED) {
      delay(2000);
      return;
    }
  }

  if (!mqtt.connected()) {
    connectMqtt();
    if (!mqtt.connected()) {
      return;
    }
  }

  mqtt.loop();

  if ((unsigned long)(millis() - lastSendAt) >= SEND_INTERVAL_MS) {
    lastSendAt = millis();
    publishReading();
  }

  delay(10);
}

void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;

  Serial.printf("[WiFi] Menghubungkan ke %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long startedAt = millis();
  while (WiFi.status() != WL_CONNECTED &&
         (unsigned long)(millis() - startedAt) < 20000) {
    delay(500);
    Serial.print('.');
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[WiFi] Terhubung. IP: %s, RSSI: %d dBm\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
  } else {
    Serial.println("[WiFi] Gagal. Cek SSID/password dan sinyal.");
  }
}

void connectMqtt() {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;

  // Client ID harus sama dengan DEVICE_ID: ACL broker memakai client id
  // sebagai identitas device.
  String clientId = String(DEVICE_ID);

  Serial.printf("[MQTT] Menghubungkan sebagai %s ...\n", clientId.c_str());

  bool connected;
  if (strlen(MQTT_USERNAME) == 0 && strlen(MQTT_PASSWORD) == 0) {
    connected = mqtt.connect(clientId.c_str());
  } else {
    connected = mqtt.connect(clientId.c_str(), MQTT_USERNAME, MQTT_PASSWORD);
  }

  if (!connected) {
    Serial.printf("[MQTT] Gagal, state=%d (%s). Coba lagi 3 detik.\n",
                  mqtt.state(), mqttStateText(mqtt.state()));
    delay(3000);
    return;
  }

  Serial.println("[MQTT] Terhubung.");

  bool ackOk = mqtt.subscribe(ackTopic.c_str(), 1);
  bool latestOk = mqtt.subscribe(latestTopic.c_str(), 1);
  Serial.printf("[MQTT] Subscribe ack=%s, latest=%s\n",
                ackOk ? "OK" : "GAGAL",
                latestOk ? "OK" : "GAGAL");

  // Kirim sample pertama segera setelah connect.
  lastSendAt = 0;
}

void publishReading() {
  if (!scale.is_ready()) {
    Serial.println("[HX711] Belum siap, sample dilewati.");
    return;
  }

  long raw = scale.read();
  float weight = scale.get_units(5); // rata-rata 5 bacaan

  if (!isfinite(weight)) {
    Serial.println("[HX711] Nilai tidak valid, sample dilewati.");
    return;
  }

  String payload = String("{\"deviceId\":\"") + DEVICE_ID +
                   "\",\"weight\":" + String(weight, 3) +
                   ",\"unit\":\"g\",\"raw\":" + String(raw) +
                   ",\"meta\":{\"firmware\":\"1.0.0\"}}";

  // PubSubClient publish QoS 0. Broker tetap memproses sample.
  bool published = mqtt.publish(TOPIC_DATA, payload.c_str());
  sentCount++;

  Serial.printf("[SEND #%lu] %s\n", sentCount, payload.c_str());

  if (!published) {
    Serial.printf("[SEND] Gagal publish (state=%d). Cek buffer/panjang payload.\n",
                  mqtt.state());
  }
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String message;
  message.reserve(length + 1);
  for (unsigned int i = 0; i < length; i++) {
    message += (char)payload[i];
  }

  String topicStr(topic);

  if (topicStr == ackTopic) {
    String success = jsonValue(message, "success");
    String sampleId = jsonValue(message, "sampleId");
    String weight = jsonValue(message, "weight");
    String errorCode = jsonValue(message, "code");

    bool ok = (success == "true");

    if (ok) {
      Serial.printf("[ACK] OK sample=%s weight=%s\n",
                    sampleId.c_str(), weight.c_str());
      blinkLed(2, 80, 80);
    } else {
      Serial.printf("[ACK] GAGAL code=%s\n", errorCode.c_str());
      Serial.printf("[ACK] raw=%s\n", message.c_str());
      blinkLed(4, 200, 100);
    }
    return;
  }

  if (topicStr == latestTopic) {
    Serial.printf("[LATEST retained] %s\n", message.c_str());
  }
}

// Ambil nilai sederhana dari JSON tanpa library tambahan.
String jsonValue(const String& json, const char* key) {
  String needle = String("\"") + key + "\":";
  int start = json.indexOf(needle);
  if (start < 0) return "";

  start += needle.length();
  while (start < (int)json.length() && json[start] == ' ') start++;
  if (start >= (int)json.length()) return "";

  if (json[start] == '"') {
    start++;
    int end = json.indexOf('"', start);
    if (end < 0) return "";
    return json.substring(start, end);
  }

  int end = start;
  while (end < (int)json.length() &&
         json[end] != ',' && json[end] != '}' && json[end] != '\n') {
    end++;
  }

  String value = json.substring(start, end);
  value.trim();
  return value;
}

const char* mqttStateText(int state) {
  switch (state) {
    case -4: return "timeout";
    case -3: return "connection lost";
    case -2: return "connect failed";
    case -1: return "disconnected";
    case 0:  return "connected";
    case 1:  return "bad protocol";
    case 2:  return "bad client id";
    case 3:  return "unavailable";
    case 4:  return "bad credentials";
    case 5:  return "unauthorized";
    default: return "unknown";
  }
}

void blinkLed(int times, int onMs, int offMs) {
  for (int i = 0; i < times; i++) {
    digitalWrite(LED_BUILTIN, HIGH);
    delay(onMs);
    digitalWrite(LED_BUILTIN, LOW);
    delay(offMs);
  }
}
```

Catatan: `LED_BUILTIN` umumnya GPIO2 pada ESP32 DevKit. Beberapa board memakai
polaritas terbalik (aktif LOW) atau tidak punya LED bawaan; bagian blink boleh
dihapus.

## 7. Contoh output

Broker:

```text
[MQTT] Sample load cell diterima { clientId: 'esp32-loadcell-01', deviceId: 'esp32-loadcell-01', weight: 1234.5, unit: 'g' }
```

Serial Monitor ESP32:

```text
[SEND #1] {"deviceId":"esp32-loadcell-01","weight":1234.500,"unit":"g","raw":-7200123,"meta":{"firmware":"1.0.0"}}
[ACK] OK sample=5c1f0e0e-6a8e-4a2b-9b3e-2f4a1c7d8e9f weight=1234.5
```

Cek lewat REST:

```bash
curl "http://localhost:3000/api/loadcell/latest?deviceId=esp32-loadcell-01"
curl "http://localhost:3000/api/loadcell/history?deviceId=esp32-loadcell-01&limit=10"
```

Contoh response latest:

```json
{
  "success": true,
  "count": 1,
  "data": {
    "sampleId": "5c1f0e0e-6a8e-4a2b-9b3e-2f4a1c7d8e9f",
    "deviceId": "esp32-loadcell-01",
    "clientId": "esp32-loadcell-01",
    "weight": 1234.5,
    "unit": "g",
    "raw": -7200123,
    "meta": { "firmware": "1.0.0" },
    "receivedAt": "2026-12-10T10:00:00.000Z"
  }
}
```

## 8. Troubleshooting

| Gejala | Penyebab umum | Solusi |
| --- | --- | --- |
| `[WiFi] Gagal` | SSID/password salah, sinyal lemah | Periksa kredensial, dekatkan ke router |
| `state=-2 connect failed` | IP/port salah, broker mati, firewall | Pakai IP LAN PC, jalankan `npm run dev`, buka port 1883 |
| `state=4 bad credentials` | Password salah | Samakan dengan `MQTT_PASSWORD`/`API_KEY` |
| `state=5 unauthorized` | ACL/auth menolak | Cek `MQTT_USERNAME`; jangan pakai client id `admin-` |
| `state=2 bad client id` | Client ID terlalu panjang/tidak valid | Client ID harus sama dengan `DEVICE_ID` (mis. `esp32-loadcell-01`) |
| Ack tidak masuk | Topik/prefix beda | Samakan `MQTT_TOPIC_PREFIX` dan `TOPIC_ACK_BASE` |
| `[ACK] GAGAL code=INVALID_LOADCELL_PAYLOAD` | JSON/field salah | Pastikan `weight` angka, `deviceId` valid |
| `[ACK] GAGAL code=RATE_LIMITED` | >600 sample/menit | Perbesar interval atau `LOADCELL_RATE_LIMIT_PER_MINUTE` |
| Nilai weight 0/loncat | Belum kalibrasi, noise power | Kalibrasi ulang, gunakan power stabil, rata-rata bacaan |
| `weight` negatif | Arah polaritas load cell | Biarkan (normal) atau balik `CALIBRATION_FACTOR` |
| Payload/ack terpotong | Buffer PubSubClient kecil | Naikkan `MQTT_BUFFER_SIZE` (mis. 2048) |
| ESP32 tidak connect, PC bisa | AP isolation/beda subnet | Matikan client isolation, pastikan satu jaringan |

Jika `setBufferSize` tidak dikenali (PubSubClient lama), update library ke 2.8+
atau tambahkan sebelum include:

```cpp
#define MQTT_MAX_PACKET_SIZE 1024
#include <PubSubClient.h>
```

## 9. Catatan QoS

- `PubSubClient::publish()` hanya mendukung **QoS 0**. Broker tetap menerima
  sample QoS 0; ini cukup untuk data sensor periodik.
- Ack dan latest dari server dipublish **QoS 1**, dan `subscribe(..., 1)`
  didukung PubSubClient.
- Jika tugas mewajibkan publish QoS 1 dari device, gunakan library
  **AsyncMqttClient** atau **arduino-mqtt** (256dpi). Kontrak topik/payload
  tetap sama.
