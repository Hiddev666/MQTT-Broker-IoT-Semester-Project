/**
 * Pembuatan broker Aedes dan server transport (TCP + WebSocket opsional).
 */
import net from 'node:net';
import { Aedes } from 'aedes';
import { WebSocketServer, createWebSocketStream } from 'ws';
import pino from 'pino';
import { config } from '../config.js';

const logger = pino({ level: config.logLevel });

const CLOSE_TIMEOUT_MS = 5_000;

/**
 * @param {{
 *   auth: { authenticate: Function, authorizePublish: Function, authorizeSubscribe: Function },
 *   heartbeatInterval?: number,
 * }} options
 * @returns {Promise<Aedes>}
 */
export async function createBroker({ auth, heartbeatInterval = config.mqtt.heartbeatMs }) {
  return Aedes.createBroker({
    concurrency: 100,
    heartbeatInterval,
    connectTimeout: 30_000,
    drainTimeout: CLOSE_TIMEOUT_MS,
    queueLimit: 1000,
    maxClientsIdLength: 128,
    maxSubscriptions: 50,
    maxTopicLevels: 20,
    authenticate: auth.authenticate,
    authorizePublish: auth.authorizePublish,
    authorizeSubscribe: auth.authorizeSubscribe,
  });
}

/**
 * @param {Aedes} broker
 * @param {{ host: string, port: number, maxClients?: number }} options
 * @returns {Promise<net.Server>}
 */
export function startTcpServer(broker, { host, port, maxClients = 0 }) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(broker.handle);

    if (Number.isInteger(maxClients) && maxClients > 0) {
      server.maxConnections = maxClients;
    }

    function onStartupError(error) {
      server.close();
      reject(error);
    }

    server.once('error', onStartupError);

    server.listen(port, host, () => {
      server.off('error', onStartupError);
      server.on('error', (error) => {
        logger.error({ err: error }, '[MQTT] Error pada server TCP');
      });
      resolve(server);
    });
  });
}

/**
 * MQTT over WebSocket memakai `createWebSocketStream` (pola resmi `ws`),
 * bukan library websocket-stream yang sudah usang.
 *
 * @param {Aedes} broker
 * @param {{ host: string, port: number, path?: string, maxClients?: number }} options
 * @returns {Promise<WebSocketServer>}
 */
export function startWsServer(broker, { host, port, path = '/mqtt', maxClients = 0 }) {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ host, port, path });

    function onStartupError(error) {
      try {
        wss.close();
      } catch {
        // Server mungkin belum sempat listen.
      }
      reject(error);
    }

    wss.once('error', onStartupError);

    wss.on('connection', (socket, request) => {
      if (Number.isInteger(maxClients) && maxClients > 0 && wss.clients.size > maxClients) {
        socket.close(1013, 'Terlalu banyak client');
        return;
      }

      const stream = createWebSocketStream(socket);

      // Aedes memanggil `conn.read(null)`. Pada beberapa versi Node, panggilan itu
      // hanya mengembalikan chunk pertama yang ter-buffer, sehingga paket MQTT yang
      // terpecah menjadi beberapa frame WebSocket tidak pernah selesai diparse.
      // Paksa baca seluruh buffer pada pemanggilan tersebut.
      const originalRead = stream.read.bind(stream);
      stream.read = (size) => originalRead(size === null ? stream.readableLength : size);

      stream.on('error', (error) => {
        logger.debug({ err: error }, '[MQTT] Stream WebSocket error');
      });

      broker.handle(stream, request);
    });

    wss.once('listening', () => {
      wss.off('error', onStartupError);
      wss.on('error', (error) => {
        logger.error({ err: error }, '[MQTT] Error pada server WebSocket');
      });
      resolve(wss);
    });
  });
}

function withTimeout(register, timeoutMs = CLOSE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();

    try {
      register(finish);
    } catch {
      finish();
    }
  });
}

/**
 * @param {net.Server | null | undefined} server
 */
export function closeTcpServer(server) {
  if (!server) return Promise.resolve();
  return withTimeout((done) => server.close(done));
}

/**
 * @param {WebSocketServer | null | undefined} wss
 */
export function closeWsServer(wss) {
  if (!wss) return Promise.resolve();
  for (const client of wss.clients) {
    try {
      client.terminate();
    } catch {
      // abaikan
    }
  }
  return withTimeout((done) => wss.close(done));
}

/**
 * @param {Aedes | null | undefined} broker
 */
export function closeBroker(broker) {
  if (!broker || broker.closed) return Promise.resolve();
  return withTimeout((done) => broker.close(done));
}
