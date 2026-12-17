# Mosquitto WSS + Cloudflare Tunnel — Smart Package Box

Deployment ini menambahkan broker Mosquitto sebagai **endpoint WSS publik**
untuk ESP32, lalu meneruskan pesan ke broker Aedes yang sudah ada di
`backend_uas_iot`. Topik `iot/...` tidak diubah.

## 1. Arsitektur

```text
ESP32 (esp-mqtt, WSS, TLS verify)
   │  wss://mqtt.wahidaziz.space:443/mqtt
   ▼
Cloudflare Edge (HTTPS/WSS, :443)
   │  Tunnel (tanpa port forwarding, tanpa Cloudflare Access)
   ▼
cloudflared di 192.168.1.200
   │  http://localhost:9001
   ▼
Mosquitto 2.0.23
   │  listener WS 127.0.0.1:9001 (tidak diekspos ke internet)
   │  listener TCP 192.168.1.200:1883 (LAN, bind ke IP host)
   │  bridge: remote_clientid = esp32-package-box-01
   ▼
Aedes di container backend (127.0.0.1:1883, bind loopback)
   │  handler loadcell/relay/box + REST API + dashboard
```

Alasan bridge dipakai: backend saat ini memakai Aedes embedded. Tanpa bridge,
pesan yang masuk ke Mosquitto **tidak akan sampai** ke handler backend.

Arah topik bridge sudah eksplisit untuk menghindari loop:

| Arah | Topik |
| --- | --- |
| Mosquitto → Aedes | `iot/loadcell`, `iot/relay/+/state`, `iot/relay/+/ack`, `iot/box/+/access/request`, `iot/box/+/event`, `iot/box/+/status`, `iot/box/+/command/ack` |
| Aedes → Mosquitto | `iot/loadcell/ack/+`, `iot/loadcell/latest/+`, `iot/relay/esp32-package-box-01/set`, `iot/box/esp32-package-box-01/access/result`, `iot/box/esp32-package-box-01/command` |

> Relay/box arah `in` tidak boleh memakai `+` pada level deviceId: ACL
> `src/mqtt/auth.js` menolaknya. `iot/whatsapp/status` juga tidak termasuk
> karena client non-admin tidak diizinkan membacanya.

> Mosquitto WebSockets tidak memaksa path tertentu. Path `/mqtt` diterima dan
> diteruskan, tetapi **tetap harus diverifikasi** setelah tunnel aktif.
>
> Untuk lebih dari satu box, buat satu blok `connection ...` per device dengan
> `remote_clientid` berbeda, karena ACL Aedes mengikat client id ke device id.

## 2. Prasyarat

- Ubuntu `192.168.1.200` dengan Docker + Docker Compose plugin.
- Domain `mqtt.wahidaziz.space` sudah di Cloudflare dan tunnel sudah dibuat.
- Backend `D:\backend_uas_iot` sudah punya `.env` dengan kredensial MQTT.
- Firmware ESP32 sudah memakai `secrets.h` (lihat README firmware).

## 3. Instalasi Mosquitto

Jalankan semua perintah dari folder `D:\backend_uas_iot\mosquitto` (atau
folder yang sama di Ubuntu).

### 3.1 Permission

Image `eclipse-mosquitto` berjalan sebagai uid/gid `1883`.

```bash
cd /path/to/backend_uas_iot/mosquitto
sudo chown -R 1883:1883 data log
sudo chmod 700 data log
sudo chmod 755 config config/conf.d
```

### 3.2 Password file

Buat user `device` (dipakai ESP32 + klien LAN). Gunakan perintah interaktif
agar password tidak masuk history shell.

```bash
docker run --rm -it -u root \
  -v "$PWD/config:/mosquitto/config" \
  eclipse-mosquitto:2.0.23 \
  mosquitto_passwd -c /mosquitto/config/passwd device
```

Password `device` harus sama dengan:

- `SECRET_MQTT_WSS_PASSWORD` di firmware `secrets.h`
- `MQTT_PASSWORD` di backend `.env` (dipakai `remote_password` bridge)

Kemudian amankan file:

```bash
sudo cp config/acl.example config/acl
sudo cp config/bridge.conf.example config/conf.d/bridge.conf
sudo chown root:1883 config/passwd config/acl config/conf.d/bridge.conf
sudo chmod 640 config/passwd config/acl config/conf.d/bridge.conf
```

Edit `config/conf.d/bridge.conf`:

- `remote_password` → `MQTT_PASSWORD` dari backend `.env`
- `remote_clientid` → deviceId yang sama dengan `MQTT_DEVICE_ID` firmware

Tidak perlu membuat user `bridge`: koneksi bridge lokal memakai context
`bridge` dan bypass ACL bawaan Mosquitto. `local_username`/`local_password`
hanya diperlukan bila memakai plugin auth/dynamic security.

Jangan commit `config/passwd`, `config/acl`, dan `config/conf.d/bridge.conf`.

### 3.3 Backend Aedes

Karena Mosquitto memakai port 1883 untuk LAN, Aedes cukup bind di loopback.
`docker-compose.yml` sudah diubah menjadi:

```yaml
- "127.0.0.1:${MQTT_TCP_PORT:-1883}:1883"
```

Jalankan backend dan Mosquitto:

```bash
cd /path/to/backend_uas_iot
docker compose up -d --build

cd mosquitto
docker compose -f docker-compose.mosquitto.yml up -d
docker logs -f mosquitto-wss
```

Pastikan log tidak menunjukkan `Error: Unable to open pwfile`, `ACL denied`,
atau bridge gagal connect.

### 3.4 Cek listener

```bash
sudo ss -ltnp | grep -E ':1883|:9001'
```

Yang diharapkan:

- `192.168.1.200:1883` → Mosquitto (LAN)
- `127.0.0.1:9001` → Mosquitto (WS, lokal saja)
- `127.0.0.1:1883` → docker-proxy untuk Aedes (bridge-only)

Jika `9001` muncul di `0.0.0.0`, **jangan lanjutkan deployment**.
Jika `1883` muncul di `0.0.0.0`, Mosquitto akan bertabrakan dengan Aedes
loopback; kembalikan listener ke `192.168.1.200`.

## 4. Cloudflare Tunnel

Disarankan cloudflared berjalan di host yang sama dengan Mosquitto, supaya
`localhost:9001` benar-benar menunjuk ke listener WS.

Dashboard (Cloudflare Zero Trust → Networks → Tunnels):

| Field | Nilai |
| --- | --- |
| Hostname | `mqtt.wahidaziz.space` |
| Service | `http://localhost:9001` |
| Path | `/mqtt` (boleh kosong; Mosquitto menerima path apa pun) |
| Access | **Jangan** aktifkan Cloudflare Access (ESP32 tidak bisa login interaktif) |
| Port forwarding | **Tidak diperlukan** |

Contoh `config.yml` untuk locally-managed tunnel:

```yaml
tunnel: <TUNNEL_UUID>
credentials-file: /root/.cloudflared/<TUNNEL_UUID>.json

ingress:
  - hostname: mqtt.wahidaziz.space
    service: http://localhost:9001
  - service: http_status:404
```

Jika cloudflared dijalankan sebagai container, tambahkan
`network_mode: host` pada service cloudflared atau gunakan
`host.docker.internal:9001` + `extra_hosts: ["host.docker.internal:host-gateway"]`.
Untuk konfigurasi di atas (service `http://localhost:9001`), host network
adalah pilihan yang paling sedikit menyesatkan.

## 5. Prosedur validasi 10 poin

Ganti `PASSWORD` dengan password user `device`.

1. **Syntax compose**
   ```bash
   docker compose -f docker-compose.mosquitto.yml config >/dev/null && echo OK
   ```

2. **Permission** — `data`/`log` dimiliki `1883:1883`, file secret `640 root:1883`.

3. **Startup** — `docker logs mosquitto-wss` tidak ada error pwfile/ACL/bridge.

4. **Bind address** — `ss -ltnp` menunjukkan `9001` hanya di `127.0.0.1`.

5. **LAN TCP** — dari komputer lain di LAN:
   ```bash
   mosquitto_sub -h 192.168.1.200 -p 1883 -u device -P PASSWORD -t 'iot/#' -v
   ```

6. **WS lokal** — dari host Ubuntu:
   ```bash
   mosquitto_pub -L 'ws://device:PASSWORD@127.0.0.1:9001/mqtt' \
     -t 'iot/loadcell' -m '{"deviceId":"esp32-package-box-01","weight":1,"unit":"g","raw":1}'
   ```
   Subscription di poin 5 harus menampilkan payload. Ini membuktikan WS lokal
   menerima publish; lanjutkan poin 7/8 untuk memastikan bridge ke Aedes aktif.

7. **Status bridge** — nilai harus `1`. Topik memakai `remote_clientid`,
   bukan `local_clientid`:
   ```bash
   mosquitto_sub -h 192.168.1.200 -p 1883 -u device -P PASSWORD \
     -C 1 -t '$SYS/broker/connection/esp32-package-box-01/state' -v
   ```

8. **Backend menerima data** — buka `http://192.168.1.200:3000/api/mqtt/status`
   atau dashboard; `samplesReceived` bertambah.

9. **Backend → device** — kirim perintah relay/box dari dashboard, lalu pantau:
   ```bash
   mosquitto_sub -L 'ws://device:PASSWORD@127.0.0.1:9001/mqtt' \
     -t 'iot/relay/esp32-package-box-01/set' -v
   ```

10. **WAN dari jaringan seluler** — matikan WiFi, pakai kuota seluler:
    ```bash
    mosquitto_pub -L 'wss://device:PASSWORD@mqtt.wahidaziz.space:443/mqtt' \
      -t 'iot/loadcell' -m '{"deviceId":"esp32-package-box-01","weight":2,"unit":"g","raw":2}'
    ```
    ESP32 Serial harus mencatat `WSS terhubung.` dan `access/result`/
    `command` tetap diterima. Tidak boleh ada prompt login Cloudflare Access.

## 6. Troubleshooting

| Gejala | Penyebab / solusi |
| --- | --- |
| `Unable to open pwfile` | `config/passwd` tidak ada atau tidak bisa dibaca uid 1883 |
| `ACL denied` | User belum ada di `config/acl`, atau file belum di-copy dari `.example` |
| Dashboard kirim command tapi ESP32 diam | Bridge `in` memakai `+` pada deviceId; ACL Aedes menolak. Pakai topik eksplisit |
| `Address already in use` di 1883 | Mosquitto di-bind `0.0.0.0`; harus `192.168.1.200` agar Aedes tetap punya `127.0.0.1:1883` |
| ESP32 `TLS verify failed` | Host/SNI bukan `mqtt.wahidaziz.space`, CA/bundle salah, atau sertifikat expired |
| ESP32 `Connection refused return=4/5` | Username/password Mosquitto salah |
| WSS terhubung tapi dashboard diam | Bridge gagal; cek `$SYS/broker/connection/.../state` dan log Aedes |
| Dashboard terima data tapi ESP32 tidak terima command | Arah `in` pada bridge terbalik atau client id bridge bukan device id |
| `9001` terlihat di `0.0.0.0` | Listener salah bind; jangan port-forward, perbaiki `mosquitto.conf` |
| Loop CPU 100% | Ada topik `both`/wildcard yang tumpang tindih; pakai daftar arah eksplisit di atas |
| Cloudflare 403/redirect login | Cloudflare Access aktif; nonaktifkan untuk hostname ini |
| Cloudflare 502/521 | cloudflared tidak bisa menjangkau `localhost:9001` (container network salah) |
| Retained state hilang | `data/` tidak persist atau permission salah |

Catatan: `/mqtt` sudah dikonfigurasi di WiFi/ESP32 dan di tunnel, tetapi
Mosquitto 2.0 WS **tidak memvalidasi path**. Jika ingin path benar-benar
ditegakkan, tambahkan reverse proxy di depan listener (mis. Caddy/Nginx yang
meneruskan hanya `/mqtt`).

## 7. Backup & restore

File yang wajib dibackup:

```text
mosquitto/config/mosquitto.conf
mosquitto/config/passwd
mosquitto/config/acl
mosquitto/config/conf.d/bridge.conf
mosquitto/data/                 (persistence retained message)
backend_uas_iot/.env
cloudflared config.yml + credentials JSON
project_uas_iot/secrets.h
```

Backup:

```bash
tar -czf mosquitto-backup-$(date +%F).tar.gz \
  config data ../.env
```

Restore:

1. Stop container: `docker compose -f docker-compose.mosquitto.yml down`
2. Ekstrak file ke path semula.
3. Ulangi `chown -R 1883:1883 data log` dan `chmod 640` untuk file secret.
4. Start backend lalu Mosquitto, lalu jalankan 10 poin validasi di atas.

Jangan pernah menyimpan `passwd`, `bridge.conf`, atau `secrets.h` di repo publik.

## 8. Catatan keamanan

- TLS verification selalu aktif di ESP32; tidak ada `setInsecure()`.
- Mosquitto `allow_anonymous false` di kedua listener.
- `9001` hanya `127.0.0.1`; `1883` di-bind ke IP LAN `192.168.1.200`,
  bukan `0.0.0.0`, supaya tidak menimpa Aedes di `127.0.0.1:1883`.
- Cloudflare Tunnel dipakai tanpa port forwarding.
- Kredensial dipisah: host, port, path, username, password, CA/bundle.
- Image Mosquitto di-pin ke `2.0.23` untuk deployment reproducible.
