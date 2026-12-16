/**
 * Konstanta dan builder topik MQTT.
 * Semua topik diturunkan dari satu prefix agar mudah diganti lewat env.
 */

const FALLBACK_PREFIX = 'iot';

/**
 * Membersihkan prefix dari slash di awal/akhir dan karakter wildcard.
 * @param {string} [prefix]
 */
export function sanitizeTopicPrefix(prefix) {
  const value = String(prefix ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/[#+]/g, '')
    .replace(/\/{2,}/g, '/');

  return value || FALLBACK_PREFIX;
}

/**
 * @param {string} [prefix] Prefix topik, default "iot".
 */
export function createTopics(prefix) {
  const normalized = sanitizeTopicPrefix(prefix);
  const base = `${normalized}/whatsapp`;
  const resultPrefix = `${base}/outbound/result/`;
  const loadcellBase = `${normalized}/loadcell`;
  const loadcellAckBase = `${loadcellBase}/ack`;
  const loadcellAckPrefix = `${loadcellAckBase}/`;
  const loadcellLatestBase = `${loadcellBase}/latest`;
  const loadcellLatestPrefix = `${loadcellLatestBase}/`;
  const relayBase = `${normalized}/relay`;
  const boxBase = `${normalized}/box`;

  return Object.freeze({
    prefix: normalized,

    // ===== Load cell (fitur utama) =====
    // Data sensor dari device -> server. Bisa juga <loadcell>/<deviceId>.
    loadcell: loadcellBase,

    // Ack pemrosesan sample (server -> device).
    loadcellAck: loadcellAckBase,
    loadcellAckPrefix,
    loadcellAckWildcard: `${loadcellAckBase}/#`,
    loadcellAckFor: (deviceId) => `${loadcellAckPrefix}${encodeURIComponent(String(deviceId))}`,

    // Nilai terakhir per device (retained).
    loadcellLatest: loadcellLatestBase,
    loadcellLatestPrefix,
    loadcellLatestWildcard: `${loadcellLatestBase}/#`,
    loadcellLatestFor: (deviceId) => `${loadcellLatestPrefix}${encodeURIComponent(String(deviceId))}`,

    // Wildcard admin untuk semua topik load cell.
    loadcellWildcard: `${loadcellBase}/#`,

    // ===== Relay (kontrol device) =====
    // Perintah server -> device: <relay>/<deviceId>/set
    // State device -> server  : <relay>/<deviceId>/state (retained)
    // Ack device -> server    : <relay>/<deviceId>/ack
    relayBase,
    relayWildcard: `${relayBase}/#`,
    relaySetFor: (deviceId) =>
      `${relayBase}/${encodeURIComponent(String(deviceId))}/set`,
    relayStateFor: (deviceId) =>
      `${relayBase}/${encodeURIComponent(String(deviceId))}/state`,
    relayAckFor: (deviceId) =>
      `${relayBase}/${encodeURIComponent(String(deviceId))}/ack`,

    // ===== Box paket (Smart Package Box) =====
    // Device -> server : access/request, event, status (retained), command/ack
    // Server -> device : access/result, command
    boxBase,
    boxWildcard: `${boxBase}/#`,
    boxAccessRequestFor: (deviceId) =>
      `${boxBase}/${encodeURIComponent(String(deviceId))}/access/request`,
    boxAccessResultFor: (deviceId) =>
      `${boxBase}/${encodeURIComponent(String(deviceId))}/access/result`,
    boxEventFor: (deviceId) =>
      `${boxBase}/${encodeURIComponent(String(deviceId))}/event`,
    boxStatusFor: (deviceId) =>
      `${boxBase}/${encodeURIComponent(String(deviceId))}/status`,
    boxCommandFor: (deviceId) =>
      `${boxBase}/${encodeURIComponent(String(deviceId))}/command`,
    boxCommandAckFor: (deviceId) =>
      `${boxBase}/${encodeURIComponent(String(deviceId))}/command/ack`,

    // ===== Legacy WhatsApp (dinonaktifkan sementara) =====
    // Command dari device ke server.
    command: `${base}/outbound/send`,

    // Hasil pengiriman (semua request + per-request).
    result: `${base}/outbound/result`,
    resultPrefix,
    resultWildcard: `${base}/outbound/result/#`,
    resultFor: (id) => `${resultPrefix}${encodeURIComponent(String(id))}`,

    // Status koneksi WhatsApp (retained).
    status: `${base}/status`,

    // (Fase lanjutan) pesan masuk WhatsApp -> MQTT.
    inbound: `${base}/inbound/message`,
  });
}

/**
 * True jika topik mengandung wildcard MQTT.
 * @param {string} topic
 */
export function hasWildcard(topic) {
  return topic.includes('#') || topic.includes('+');
}

/**
 * True jika topik adalah jalur masuk data load cell dari device.
 * Topik ack dan latest (milik server) sengaja dikecualikan agar tidak
 * diproses sebagai sample baru.
 *
 * @param {string} topic
 * @param {ReturnType<typeof createTopics>} topics
 */
export function isLoadcellInputTopic(topic, topics) {
  if (typeof topic !== 'string' || !topic) return false;
  if (topic === topics.loadcell) return true;

  const prefix = `${topics.loadcell}/`;
  if (!topic.startsWith(prefix)) return false;

  if (topic === topics.loadcellAck || topic.startsWith(topics.loadcellAckPrefix)) return false;
  if (topic === topics.loadcellLatest || topic.startsWith(topics.loadcellLatestPrefix)) return false;

  return true;
}

const RELAY_TOPIC_KINDS = new Set(['set', 'state', 'ack']);
const RELAY_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Urai topik relay: `<prefix>/relay/<deviceId>/<set|state|ack>`.
 *
 * @param {string} topic
 * @param {ReturnType<typeof createTopics>} topics
 * @returns {{ deviceId: string, kind: 'set' | 'state' | 'ack', topic: string } | null}
 */
export function parseRelayTopic(topic, topics) {
  if (typeof topic !== 'string' || !topic) return null;

  const prefix = `${topics.relayBase}/`;
  if (!topic.startsWith(prefix)) return null;

  const parts = topic.slice(prefix.length).split('/');
  if (parts.length !== 2) return null;

  const [encodedDeviceId, kind] = parts;
  if (!encodedDeviceId || !RELAY_TOPIC_KINDS.has(kind)) return null;

  let deviceId = encodedDeviceId;
  try {
    deviceId = decodeURIComponent(encodedDeviceId);
  } catch {
    return null;
  }

  if (!RELAY_DEVICE_ID_PATTERN.test(deviceId)) return null;

  return { deviceId, kind, topic };
}

const BOX_TOPIC_KINDS = new Set([
  'access/request',
  'access/result',
  'event',
  'status',
  'command',
  'command/ack',
]);
const BOX_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Urai topik box: `<prefix>/box/<deviceId>/<kind>`.
 * `kind` bisa mengandung satu slash (access/request, command/ack).
 *
 * @param {string} topic
 * @param {ReturnType<typeof createTopics>} topics
 * @returns {{ deviceId: string, kind: string, topic: string } | null}
 */
export function parseBoxTopic(topic, topics) {
  if (typeof topic !== 'string' || !topic) return null;

  const prefix = `${topics.boxBase}/`;
  if (!topic.startsWith(prefix)) return null;

  const parts = topic.slice(prefix.length).split('/');
  if (parts.length < 2) return null;

  const [encodedDeviceId, ...kindParts] = parts;
  const kind = kindParts.join('/');
  if (!encodedDeviceId || !BOX_TOPIC_KINDS.has(kind)) return null;

  let deviceId = encodedDeviceId;
  try {
    deviceId = decodeURIComponent(encodedDeviceId);
  } catch {
    return null;
  }

  if (!BOX_DEVICE_ID_PATTERN.test(deviceId)) return null;

  return { deviceId, kind, topic };
}

/**
 * True jika topik berada di bawah `<prefix>/box/`.
 * @param {string} topic
 * @param {ReturnType<typeof createTopics>} topics
 */
export function isBoxTopic(topic, topics) {
  return typeof topic === 'string' && topic.startsWith(`${topics.boxBase}/`);
}

