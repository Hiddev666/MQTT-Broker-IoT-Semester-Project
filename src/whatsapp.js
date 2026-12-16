import fs from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { config } from './config.js';
import { EVENTS, events } from './events.js';

const logger = pino({ level: config.logLevel });
const sessionPath = path.resolve(process.cwd(), config.sessionDir);

const RECONNECT_BASE_DELAY_MS = 3_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const MAX_RECONNECT_ATTEMPTS = 10;

let sock = null;
let isConnected = false;
let currentQr = null;
let isStarting = false;
let isShuttingDown = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let pairingRequested = false;

async function resolveVersion() {
  try {
    const { version } = await fetchLatestBaileysVersion();
    return version;
  } catch (error) {
    logger.warn({ error }, 'Gagal mengambil versi WhatsApp terbaru, memakai versi default');
    return undefined;
  }
}

async function clearSession() {
  await fs.rm(sessionPath, { recursive: true, force: true });
}

function scheduleReconnect(reason = 'unknown') {
  if (isShuttingDown || reconnectTimer) return;

  if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    console.error(
      `[WhatsApp] Gagal terhubung setelah ${MAX_RECONNECT_ATTEMPTS} percobaan. ` +
        'Periksa koneksi internet lalu restart server.',
    );
    return;
  }

  reconnectAttempts += 1;
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * reconnectAttempts, RECONNECT_MAX_DELAY_MS);

  console.log(
    `[WhatsApp] Koneksi terputus (${reason}). Mencoba lagi dalam ${delay / 1000} detik ` +
      `(percobaan ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`,
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp();
  }, delay);
}

function handleConnectionUpdate(update) {
  const { connection, lastDisconnect, qr } = update;

  if (qr) {
    isConnected = false;
    currentQr = qr;

    const pairingEnabled = config.usePairingCode && Boolean(config.whatsappNumber);

    if (pairingEnabled) {
      if (!pairingRequested) {
        pairingRequested = true;
        sock
          .requestPairingCode(config.whatsappNumber)
          .then((code) => {
            console.log(`[WhatsApp] Pairing code: ${code}`);
            console.log(
              '[WhatsApp] Masukkan kode tersebut di WhatsApp > Perangkat Tertaut > ' +
                'Tautkan dengan nomor telepon.',
            );
          })
          .catch((error) => {
            pairingRequested = false;
            logger.warn({ error }, 'Gagal meminta pairing code');
          });
      }
    } else {
      qrcode.generate(qr, { small: true });
      console.log('[WhatsApp] Scan QR di atas dengan WhatsApp > Perangkat Tertaut.');
      console.log('[WhatsApp] QR juga tersedia via GET /api/status (butuh API key jika diaktifkan).');
    }

    // Biarkan layer lain (mis. MQTT) mempublish status terbaru.
    events.emit(EVENTS.WHATSAPP_STATUS, getWhatsAppStatus());
  }

  if (connection === 'open') {
    isConnected = true;
    currentQr = null;
    reconnectAttempts = 0;
    pairingRequested = false;
    console.log(`[WhatsApp] Terhubung sebagai ${sock.user?.id ?? 'unknown'}`);
    events.emit(EVENTS.WHATSAPP_STATUS, getWhatsAppStatus());
  }

  if (connection === 'close') {
    isConnected = false;
    currentQr = null;
    events.emit(EVENTS.WHATSAPP_STATUS, getWhatsAppStatus());

    if (isShuttingDown) return;

    const error = lastDisconnect?.error;
    const statusCode = error?.output?.statusCode ?? error?.statusCode;
    const loggedOut = statusCode === DisconnectReason.loggedOut;

    console.error(`[WhatsApp] Koneksi terputus (status: ${statusCode ?? 'unknown'})`);

    if (loggedOut) {
      console.error('[WhatsApp] Sesi logout. Menghapus sesi lama agar bisa login ulang dengan QR baru...');
      clearSession()
        .catch((clearError) => logger.error({ error: clearError }, 'Gagal menghapus folder sesi'))
        .finally(() => scheduleReconnect('loggedOut'));
      return;
    }

    if (statusCode === DisconnectReason.restartRequired) {
      startWhatsApp();
      return;
    }

    scheduleReconnect(statusCode ?? 'connection closed');
  }
}

export async function startWhatsApp() {
  if (isStarting || isShuttingDown) return;
  isStarting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const version = await resolveVersion();

    sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: pino({ level: config.logLevel }),
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', handleConnectionUpdate);
  } catch (error) {
    console.error('[WhatsApp] Gagal memulai koneksi:', error);
    scheduleReconnect('startup error');
  } finally {
    isStarting = false;
  }
}

export function getWhatsAppStatus() {
  return {
    connected: isConnected && Boolean(sock?.user),
    user: sock?.user
      ? {
          id: sock.user.id,
          name: sock.user.name ?? null,
        }
      : null,
    qr: isConnected ? null : currentQr,
  };
}

export async function sendWhatsAppMessage(jid, text) {
  if (!isConnected || !sock) {
    const error = new Error('WhatsApp belum terhubung. Scan QR terlebih dahulu.');
    error.statusCode = 503;
    throw error;
  }

  return sock.sendMessage(jid, { text });
}

export async function stopWhatsApp() {
  isShuttingDown = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const activeSocket = sock;
  sock = null;
  isConnected = false;
  currentQr = null;

  if (activeSocket) {
    try {
      await activeSocket.end(undefined);
    } catch (error) {
      logger.debug({ error }, 'Gagal menutup koneksi WhatsApp');
    }
  }
}
