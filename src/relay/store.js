/**
 * Penyimpanan status relay di memori.
 *
 * Menyimpan state terakhir per device, perintah terakhir yang dikirim dari
 * server, serta status ack-nya (pending / ok / failed / timeout).
 *
 * Data hilang saat proses restart. Untuk kebutuhan durable, ganti dengan
 * database pada fase berikutnya.
 */
import { config } from '../config.js';

/**
 * @typedef {'on' | 'off' | 'unknown'} RelayState
 * @typedef {'pending' | 'ok' | 'failed' | 'timeout'} RelayCommandStatus
 */

/**
 * @param {{
 *   ackTimeoutMs?: number,
 *   onlineTimeoutMs?: number,
 * }} [options]
 */
export function createRelayStore({ ackTimeoutMs = 5000, onlineTimeoutMs = 30000 } = {}) {
  const store = new Map();
  const stats = {
    commandsSent: 0,
    acksOk: 0,
    acksFailed: 0,
    statesReceived: 0,
  };

  function createDevice(deviceId) {
    return {
      deviceId,
      state: 'unknown',
      source: null,
      updatedAt: null,
      lastSeenAt: null,
      lastCommand: null,
    };
  }

  function ensure(deviceId) {
    let device = store.get(deviceId);
    if (!device) {
      device = createDevice(deviceId);
      store.set(deviceId, device);
    }
    return device;
  }

  function snapshot(device, now = Date.now()) {
    if (!device) return null;

    const lastCommand = device.lastCommand ? { ...device.lastCommand } : null;

    if (
      lastCommand &&
      lastCommand.status === 'pending' &&
      ackTimeoutMs >= 0 &&
      now - Date.parse(lastCommand.requestedAt) > ackTimeoutMs
    ) {
      lastCommand.status = 'timeout';
    }

    const lastSeenMs = device.lastSeenAt ? Date.parse(device.lastSeenAt) : null;
    const online =
      lastSeenMs !== null && onlineTimeoutMs > 0 && now - lastSeenMs <= onlineTimeoutMs;

    return { ...device, lastCommand, online };
  }

  /**
   * Catat perintah yang baru dipublish ke device.
   *
   * @param {string} deviceId
   * @param {{ requestId: string, state: string, source?: string, requestedAt?: string }} command
   */
  function markCommand(deviceId, { requestId, state, source = 'api', requestedAt }) {
    const device = ensure(deviceId);
    const timestamp = requestedAt ?? new Date().toISOString();

    device.lastCommand = {
      requestId,
      state,
      source,
      requestedAt: timestamp,
      status: 'pending',
      completedAt: null,
      error: null,
    };
    stats.commandsSent += 1;

    return snapshot(device, Date.parse(timestamp));
  }

  /**
   * Update state dari device (topik retained `<relay>/<deviceId>/state`).
   *
   * @param {string} deviceId
   * @param {{ state: 'on' | 'off', source?: string, requestId?: string, receivedAt?: string }} payload
   */
  function setState(deviceId, { state, source = 'device', requestId, receivedAt }) {
    const device = ensure(deviceId);
    const timestamp = receivedAt ?? new Date().toISOString();

    device.state = state;
    device.source = source;
    device.updatedAt = timestamp;
    device.lastSeenAt = timestamp;
    stats.statesReceived += 1;

    if (
      device.lastCommand &&
      device.lastCommand.status === 'pending' &&
      (!requestId || device.lastCommand.requestId === requestId)
    ) {
      device.lastCommand.status = 'ok';
      device.lastCommand.completedAt = timestamp;
    }

    return snapshot(device, Date.parse(timestamp));
  }

  /**
   * Update dari topik ack device.
   *
   * @param {string} deviceId
   * @param {{
   *   requestId?: string,
   *   success: boolean,
   *   state?: 'on' | 'off',
   *   error?: { code?: string, message?: string } | null,
   *   receivedAt?: string,
   * }} payload
   */
  function recordAck(deviceId, { requestId, success, state, error, receivedAt }) {
    const device = ensure(deviceId);
    const timestamp = receivedAt ?? new Date().toISOString();

    device.lastSeenAt = timestamp;

    if (state === 'on' || state === 'off') {
      device.state = state;
      device.source = 'device';
      device.updatedAt = timestamp;
    }

    if (device.lastCommand && device.lastCommand.requestId === requestId) {
      device.lastCommand.status = success ? 'ok' : 'failed';
      device.lastCommand.completedAt = timestamp;
      device.lastCommand.error = success ? null : error ?? { code: 'RELAY_COMMAND_FAILED' };
    }

    if (success) {
      stats.acksOk += 1;
    } else {
      stats.acksFailed += 1;
    }

    return snapshot(device, Date.parse(timestamp));
  }

  /**
   * Tandai device masih hidup (mis. dari sample load cell).
   *
   * @param {string} deviceId
   * @param {string} [seenAt]
   */
  function touch(deviceId, seenAt) {
    const device = ensure(deviceId);
    device.lastSeenAt = seenAt ?? new Date().toISOString();
    return snapshot(device);
  }

  /**
   * @param {string} deviceId
   * @param {number} [now]
   */
  function get(deviceId, now) {
    const device = store.get(deviceId);
    return device ? snapshot(device, now) : null;
  }

  /**
   * @param {number} [now]
   */
  function list(now = Date.now()) {
    return Array.from(store.values())
      .map((device) => snapshot(device, now))
      .sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''));
  }

  function getStats() {
    return {
      devices: store.size,
      commandsSent: stats.commandsSent,
      acksOk: stats.acksOk,
      acksFailed: stats.acksFailed,
      statesReceived: stats.statesReceived,
      ackTimeoutMs,
      onlineTimeoutMs,
    };
  }

  function clear() {
    store.clear();
    stats.commandsSent = 0;
    stats.acksOk = 0;
    stats.acksFailed = 0;
    stats.statesReceived = 0;
  }

  return {
    markCommand,
    setState,
    recordAck,
    touch,
    get,
    list,
    getStats,
    clear,
  };
}

/**
 * Instance global yang dipakai broker MQTT dan REST API.
 */
export const relayStore = createRelayStore({
  ackTimeoutMs: config.relay.ackTimeoutMs,
  onlineTimeoutMs: config.relay.onlineTimeoutMs,
});
