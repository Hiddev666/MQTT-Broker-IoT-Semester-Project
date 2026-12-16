/**
 * Event bus internal.
 *
 * Tujuannya memisahkan layer WhatsApp (Baileys) dari layer transport lain
 * (MQTT, WebSocket, dsb). WhatsApp hanya memancarkan event, tanpa perlu tahu
 * siapa yang mendengarkan.
 */
import { EventEmitter } from 'node:events';

export const events = new EventEmitter();

// Sedikit lebih longgar dari default (10) agar beberapa subscriber aman.
events.setMaxListeners(50);

/**
 * Nama event yang dipakai lintas modul.
 */
export const EVENTS = Object.freeze({
  WHATSAPP_STATUS: 'whatsapp:status',
});
