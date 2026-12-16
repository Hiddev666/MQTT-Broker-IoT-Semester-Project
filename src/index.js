import { createApp } from './app.js';
import { config } from './config.js';
import { EVENTS, events } from './events.js';
import { getMqttStatus, publishWhatsAppStatus, startMqtt, stopMqtt } from './mqtt/index.js';
import { getWhatsAppStatus, startWhatsApp, stopWhatsApp } from './whatsapp.js';

const app = createApp();

let server = null;
let isShuttingDown = false;

// Teruskan status WhatsApp ke MQTT (retained) agar dashboard/device sinkron.
events.on(EVENTS.WHATSAPP_STATUS, (status) => {
  publishWhatsAppStatus(status).catch((error) => {
    console.error('[MQTT] Gagal publish status WhatsApp:', error?.message ?? error);
  });
});

async function shutdown(signal, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n[Server] ${signal} diterima, mematikan server...`);

  // Berhenti menerima koneksi HTTP baru.
  if (server) server.close();

  // Tutup broker MQTT lebih dulu agar client tidak menggantung.
  try {
    await stopMqtt();
  } catch (error) {
    console.error('[MQTT] Gagal menghentikan broker:', error);
  }

  // Baru hentikan WhatsApp setelah broker berhenti.
  try {
    await stopWhatsApp();
  } catch (error) {
    console.error('[WhatsApp] Gagal menghentikan koneksi:', error);
  }

  process.exit(exitCode);
}

process.on('SIGINT', () => {
  shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled rejection:', reason);
  shutdown('unhandledRejection', 1);
});

process.on('uncaughtException', (error) => {
  console.error('[Server] Uncaught exception:', error);
  shutdown('uncaughtException', 1);
});

try {
  const mqttStatus = await startMqtt();

  server = app.listen(config.port, () => {
    console.log(`[Server] Berjalan di http://localhost:${config.port} (${config.nodeEnv})`);
    console.log(`[Server] Web UI dashboard: http://localhost:${config.port}/`);
    if (mqttStatus.enabled) {
      console.log('[Server] MQTT broker aktif sebagai endpoint utama load cell + relay + box.');
    } else {
      console.log('[Server] MQTT broker nonaktif, hanya REST API yang tersedia.');
    }

    if (config.whatsapp.enabled) {
      console.log('[Server] WhatsApp/Baileys aktif; menyiapkan sesi...');
      startWhatsApp().catch((error) => {
        console.error('[WhatsApp] Gagal memulai:', error?.message ?? error);
      });
    } else {
      console.log('[Server] WhatsApp/Baileys nonaktif (WHATSAPP_ENABLED=false).');
    }
  });

  // Log status koneksi WhatsApp awal (jika diaktifkan) setelah beberapa saat.
  if (config.whatsapp.enabled) {
    events.once(EVENTS.WHATSAPP_STATUS, (status) => {
      console.log(
        `[WhatsApp] Status awal: ${status.connected ? 'terhubung' : 'menunggu login'}` +
          (status.qr ? ' (QR tersedia via /api/whatsapp/status)' : ''),
      );
    });
  }
} catch (error) {
  console.error('[Server] Gagal memulai:', error?.message ?? error);
  shutdown('startup error', 1);
}

export { getWhatsAppStatus };
