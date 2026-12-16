/**
 * State machine sesi paket (sudut pandang backend).
 *
 * Firmware memegang state machine utama; backend hanya memvalidasi rangkaian
 * event yang diterima agar sesi, berat, dan notifikasi konsisten.
 */

export const EVENT_TYPES = Object.freeze([
  'unlocked',
  'door_opened',
  'package_placed',
  'flow_completed',
  'door_closed',
  'locked',
  'flow_cancelled',
  'error',
]);

const EVENT_SET = new Set(EVENT_TYPES);

export function isValidEventType(type) {
  return EVENT_SET.has(type);
}

/**
 * Terapkan satu event box ke store. Mengembalikan sesi yang mungkin baru
 * selesai agar handler bisa memicu notifikasi.
 *
 * @param {{
 *   boxStore: ReturnType<typeof import('./store.js').createBoxStore>,
 *   event: { deviceId: string, sessionId?: string|null, type: string, weight?: number|null, door?: string|null, lock?: string|null, meta?: object|null },
 *   minWeightG: number,
 * }} input
 * @returns {{ session: object|null, completed: boolean, reason?: string }}
 */
export function applyBoxEvent({ boxStore, event, minWeightG }) {
  boxStore.addEvent(event);

  const sessionId = event.sessionId ?? null;
  const hasWeight = Number.isFinite(event.weight);
  let session = sessionId ? boxStore.getSession(sessionId) : null;

  const statusPatch = {};
  if (event.door) statusPatch.door = event.door;
  if (event.lock) statusPatch.lock = event.lock;
  if (hasWeight) statusPatch.weight = event.weight;

  if (event.type === 'unlocked') statusPatch.state = 'WAIT_PACKAGE';
  // Firmware baru tidak memakai sensor pintu: setelah kurir menekan D,
  // device langsung mengirim flow_completed lalu locked.
  if (event.type === 'flow_completed') statusPatch.state = 'LOCKING';
  // door_closed tetap diterima untuk kompatibilitas firmware lama.
  if (event.type === 'door_closed') statusPatch.state = 'LOCKING';
  if (event.type === 'locked') {
    statusPatch.state = 'IDLE';
    statusPatch.sessionId = null;
  }
  if (event.type === 'flow_cancelled' || event.type === 'error') {
    statusPatch.state = 'IDLE';
  }

  boxStore.upsertStatus(event.deviceId, statusPatch);

  if (!session) return { session: null, completed: false };

  if (event.type === 'package_placed' && hasWeight) {
    boxStore.setPackageWeight(sessionId, event.weight);
    session = boxStore.getSession(sessionId);
  }

  if (event.type === 'flow_completed') {
    if (!hasWeight || event.weight < minWeightG) {
      return { session, completed: false, reason: 'WEIGHT_BELOW_MINIMUM' };
    }

    boxStore.setPackageWeight(sessionId, event.weight);
    return { session: boxStore.getSession(sessionId), completed: false };
  }

  if (event.type === 'locked' || event.type === 'door_closed') {
    const weight = hasWeight ? event.weight : session.packageWeight;

    if (!Number.isFinite(weight) || weight < minWeightG) {
      return { session, completed: false, reason: 'WEIGHT_BELOW_MINIMUM' };
    }

    if (event.type === 'locked') {
      const completed = boxStore.completeSession(sessionId, {
        weight,
        door: event.door ?? 'closed',
        lock: event.lock ?? 'locked',
      });
      return { session: completed, completed: Boolean(completed) };
    }

    boxStore.setPackageWeight(sessionId, weight);
    return { session: boxStore.getSession(sessionId), completed: false };
  }

  if (event.type === 'flow_cancelled') {
    const reason = event.reason ?? event.meta?.reason ?? null;
    const status = reason === 'FLOW_TIMEOUT' ? 'timeout' : 'cancelled';
    session = boxStore.cancelSession(sessionId, status);
    return { session, completed: false };
  }

  if (event.type === 'error') {
    return { session, completed: false, reason: event.meta?.reason ?? 'DEVICE_ERROR' };
  }

  return { session, completed: false };
}
