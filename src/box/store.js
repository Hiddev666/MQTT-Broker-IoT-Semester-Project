/**
 * Penyimpanan domain "box": status device, sesi paket, event, log akses, dan
 * status notifikasi. Semua in-memory agar mudah diganti database nanti.
 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';

/**
 * @typedef {'awaiting_package' | 'ready_to_lock' | 'completed' | 'cancelled' | 'timeout'} SessionStatus
 */

/**
 * @param {{
 *   historyLimit?: number,
 *   onlineTimeoutMs?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createBoxStore({
  historyLimit = 1000,
  onlineTimeoutMs = 30000,
  now = () => Date.now(),
} = {}) {
  const maxHistory = Math.max(10, Number(historyLimit) || 1000);

  /** @type {Map<string, object>} */
  const devices = new Map();
  /** @type {Map<string, object>} */
  const sessions = new Map();
  /** @type {object[]} */
  const events = [];
  /** @type {object[]} */
  const accessLogs = [];
  const stats = {
    sessionsOpened: 0,
    sessionsCompleted: 0,
    sessionsCancelled: 0,
    accessesGranted: 0,
    accessesDenied: 0,
    notificationsSent: 0,
    notificationsFailed: 0,
  };

  const DEFAULT_DEVICE = {
    door: 'unknown',
    lock: 'unknown',
    weight: 0,
    unit: 'g',
    state: 'IDLE',
    sessionId: null,
    calibrationFactor: config.calibration.defaultFactor,
    firmware: null,
    lastSeenAt: null,
    lastEventAt: null,
    lastAccessAt: null,
    lastCommandAck: null,
  };

  function ensureDevice(deviceId) {
    let device = devices.get(deviceId);
    if (!device) {
      device = { deviceId, ...DEFAULT_DEVICE, createdAt: new Date(now()).toISOString() };
      devices.set(deviceId, device);
    }
    return device;
  }

  function deviceSnapshot(device) {
    if (!device) return null;
    const lastSeenMs = device.lastSeenAt ? Date.parse(device.lastSeenAt) : Number.NaN;
    return {
      ...device,
      online:
        Number.isFinite(lastSeenMs) &&
        onlineTimeoutMs > 0 &&
        now() - lastSeenMs <= onlineTimeoutMs,
    };
  }

  /**
   * @param {string} deviceId
   * @param {Record<string, unknown>} status
   */
  function upsertStatus(deviceId, status = {}) {
    const device = ensureDevice(deviceId);
    const timestamp = new Date(now()).toISOString();

    if (isNonEmptyString(status.door)) device.door = status.door;
    if (isNonEmptyString(status.lock)) device.lock = status.lock;
    if (isFiniteNumber(status.weight)) device.weight = status.weight;
    if (isNonEmptyString(status.unit)) device.unit = status.unit;
    if (isNonEmptyString(status.state)) device.state = status.state;
    if (isFiniteNumber(status.calibrationFactor)) {
      device.calibrationFactor = status.calibrationFactor;
    }
    if (isNonEmptyString(status.firmware)) device.firmware = status.firmware;
    if (status.sessionId === null || isNonEmptyString(status.sessionId)) {
      device.sessionId = status.sessionId ?? null;
    }
    device.lastSeenAt = timestamp;

    return deviceSnapshot(device);
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function getDevice(deviceId) {
    return deviceSnapshot(devices.get(deviceId));
  }

  function listDevices() {
    return Array.from(devices.values())
      .map(deviceSnapshot)
      .sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''));
  }

  /**
   * @param {{ deviceId: string, otpId?: string, courierName?: string|null, courierPhone?: string|null, weightBefore?: number }} input
   */
  function openSession({ deviceId, otpId = null, courierName = null, courierPhone = null, weightBefore = 0 }) {
    const timestamp = new Date(now()).toISOString();
    const session = {
      id: randomUUID(),
      deviceId,
      otpId,
      courierName,
      courierPhone,
      status: 'awaiting_package',
      openedAt: timestamp,
      completedAt: null,
      weightBefore: Number(weightBefore) || 0,
      packageWeight: null,
      door: 'open',
      lock: 'unlocked',
      notification: { status: 'pending', sentAt: null, error: null, attempts: 0 },
      events: [],
    };

    sessions.set(session.id, session);
    stats.sessionsOpened += 1;

    const device = ensureDevice(deviceId);
    device.sessionId = session.id;
    device.door = 'open';
    device.lock = 'unlocked';
    device.state = 'WAIT_PACKAGE';
    device.lastSeenAt = timestamp;

    return snapshotSession(session);
  }

  function snapshotSession(session) {
    if (!session) return null;
    return {
      ...session,
      notification: { ...session.notification },
      events: [...session.events],
    };
  }

  function getSession(id) {
    return snapshotSession(sessions.get(id));
  }

  /**
   * @param {string} id
   * @param {number} weight
   */
  function setPackageWeight(id, weight) {
    const session = sessions.get(id);
    if (!session) return null;
    const value = Number(weight);
    if (Number.isFinite(value)) session.packageWeight = value;
    return snapshotSession(session);
  }

  /**
   * @param {{ deviceId?: string, limit?: number, status?: string }} [options]
   */
  function listSessions({ deviceId, limit = 50, status } = {}) {
    const count = Math.min(Math.max(1, Number(limit) || 50), maxHistory);
    return Array.from(sessions.values())
      .filter((session) => !deviceId || session.deviceId === deviceId)
      .filter((session) => !status || session.status === status)
      .sort((a, b) => b.openedAt.localeCompare(a.openedAt))
      .slice(0, count)
      .map(snapshotSession);
  }

  /**
   * @param {string} id
   * @param {{ weight?: number, door?: string, lock?: string, weightStable?: boolean }} [result]
   */
  function completeSession(id, { weight, door = 'closed', lock = 'locked' } = {}) {
    const session = sessions.get(id);
    if (!session) return null;

    session.status = 'completed';
    session.completedAt = new Date(now()).toISOString();
    session.packageWeight = Number.isFinite(Number(weight))
      ? Number(weight)
      : session.packageWeight;
    session.door = door;
    session.lock = lock;
    stats.sessionsCompleted += 1;

    const device = ensureDevice(session.deviceId);
    device.sessionId = null;
    device.door = door;
    device.lock = lock;
    device.state = 'IDLE';
    device.lastSeenAt = new Date(now()).toISOString();

    return snapshotSession(session);
  }

  /**
   * @param {string} id
   * @param {SessionStatus} [status]
   */
  function cancelSession(id, status = 'cancelled') {
    const session = sessions.get(id);
    if (!session) return null;
    if (session.status === 'completed') return snapshotSession(session);

    session.status = status;
    session.completedAt = new Date(now()).toISOString();
    stats.sessionsCancelled += 1;

    const device = ensureDevice(session.deviceId);
    device.sessionId = null;
    device.state = 'IDLE';

    return snapshotSession(session);
  }

  /**
   * @param {object} input
   */
  function addEvent(input) {
    const event = {
      id: input.id ?? randomUUID(),
      deviceId: input.deviceId,
      sessionId: input.sessionId ?? null,
      type: input.type,
      weight: isFiniteNumber(input.weight) ? input.weight : null,
      unit: input.unit ?? 'g',
      door: input.door ?? null,
      lock: input.lock ?? null,
      reason: input.reason ?? null,
      ts: input.ts ?? new Date(now()).toISOString(),
      meta: input.meta ?? null,
    };

    events.push(event);
    if (events.length > maxHistory) events.splice(0, events.length - maxHistory);

    const device = ensureDevice(event.deviceId);
    device.lastEventAt = event.ts;
    device.lastSeenAt = new Date(now()).toISOString();
    if (isFiniteNumber(input.weight)) device.weight = input.weight;
    if (typeof input.door === 'string') device.door = input.door;
    if (typeof input.lock === 'string') device.lock = input.lock;
    if (typeof input.state === 'string') device.state = input.state;
    if (event.sessionId) device.sessionId = event.sessionId;

    const session = event.sessionId ? sessions.get(event.sessionId) : null;
    if (session) session.events.push(event.id);

    return { ...event };
  }

  /**
   * @param {{ deviceId?: string, sessionId?: string, limit?: number }} [options]
   */
  function listEvents({ deviceId, sessionId, limit = 50 } = {}) {
    const count = Math.min(Math.max(1, Number(limit) || 50), maxHistory);
    return events
      .filter((event) => !deviceId || event.deviceId === deviceId)
      .filter((event) => !sessionId || event.sessionId === sessionId)
      .slice(-count)
      .reverse()
      .map((event) => ({ ...event }));
  }

  /**
   * @param {object} input
   */
  function addAccessLog(input) {
    const entry = {
      id: randomUUID(),
      deviceId: input.deviceId,
      sessionId: input.sessionId ?? null,
      otpId: input.otpId ?? null,
      at: input.at ?? new Date(now()).toISOString(),
      result: input.result,
      reason: input.reason ?? null,
      codeMasked: input.codeMasked ?? null,
      courierName: input.courierName ?? null,
      clientId: input.clientId ?? null,
    };

    accessLogs.push(entry);
    if (accessLogs.length > maxHistory) {
      accessLogs.splice(0, accessLogs.length - maxHistory);
    }

    const device = ensureDevice(entry.deviceId);
    device.lastAccessAt = entry.at;

    if (entry.result === 'granted') stats.accessesGranted += 1;
    else stats.accessesDenied += 1;

    return { ...entry };
  }

  /**
   * @param {{ deviceId?: string, limit?: number, result?: string }} [options]
   */
  function listAccessLogs({ deviceId, limit = 50, result } = {}) {
    const count = Math.min(Math.max(1, Number(limit) || 50), maxHistory);
    return accessLogs
      .filter((entry) => !deviceId || entry.deviceId === deviceId)
      .filter((entry) => !result || entry.result === result)
      .slice(-count)
      .reverse()
      .map((entry) => ({ ...entry }));
  }

  /**
   * @param {string} sessionId
   * @param {{ status: string, sentAt?: string|null, error?: string|null, attempts?: number }} update
   */
  function markNotification(sessionId, { status, sentAt = null, error = null, attempts }) {
    const session = sessions.get(sessionId);
    if (!session) return null;

    session.notification = {
      status,
      sentAt,
      error,
      attempts: Number.isFinite(attempts) ? attempts : session.notification.attempts,
    };

    if (status === 'sent') stats.notificationsSent += 1;
    else if (status === 'failed') stats.notificationsFailed += 1;

    return snapshotSession(session);
  }

  function setCommandAck(deviceId, ack) {
    const device = ensureDevice(deviceId);
    device.lastCommandAck = { ...ack, receivedAt: new Date(now()).toISOString() };
    device.lastSeenAt = new Date(now()).toISOString();
    return deviceSnapshot(device);
  }

  function getStats() {
    return {
      devices: devices.size,
      sessions: sessions.size,
      events: events.length,
      accessLogs: accessLogs.length,
      ...stats,
    };
  }

  function clear() {
    devices.clear();
    sessions.clear();
    events.length = 0;
    accessLogs.length = 0;
    stats.sessionsOpened = 0;
    stats.sessionsCompleted = 0;
    stats.sessionsCancelled = 0;
    stats.accessesGranted = 0;
    stats.accessesDenied = 0;
    stats.notificationsSent = 0;
    stats.notificationsFailed = 0;
  }

  return {
    upsertStatus,
    getDevice,
    listDevices,
    openSession,
    getSession,
    setPackageWeight,
    listSessions,
    completeSession,
    cancelSession,
    addEvent,
    listEvents,
    addAccessLog,
    listAccessLogs,
    markNotification,
    setCommandAck,
    getStats,
    clear,
  };
}

export const boxStore = createBoxStore({
  historyLimit: Math.max(1000, config.loadcell.historyLimit),
  onlineTimeoutMs: config.relay.onlineTimeoutMs,
});
