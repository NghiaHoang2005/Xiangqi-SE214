import crypto from 'k6/crypto';
import http from 'k6/http';
import { clearTimeout, setTimeout } from 'k6/timers';
import { WebSocket } from 'k6/websockets';

const READY_STATE_OPEN = 1;

export function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function delay(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Generates an RFC-4122 UUID v4 accepted by MatchService.submitMove. */
export function uuidV4() {
  const bytes = new Uint8Array(crypto.randomBytes(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Verifies NFR-06 board convergence: stateHash === sha256(fen). */
export function verifyStateHash(fen, expectedHash) {
  if (typeof fen !== 'string' || typeof expectedHash !== 'string') return false;
  return crypto.sha256(fen, 'hex') === expectedHash;
}

/** Converts http(s)://host:port into ws(s)://host:port/socket.io/?EIO=4&transport=websocket. */
export function toSocketIoWsUrl(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const wsBase = trimmed.startsWith('https://')
    ? `wss://${trimmed.slice('https://'.length)}`
    : trimmed.startsWith('http://')
      ? `ws://${trimmed.slice('http://'.length)}`
      : trimmed;
  return `${wsBase}/socket.io/?EIO=4&transport=websocket`;
}

function extractGuestCookie(response) {
  const fromJar = response.cookies && response.cookies.xq_rt && response.cookies.xq_rt[0];
  if (fromJar && fromJar.value) {
    return `xq_rt=${fromJar.value}`;
  }
  const setCookie =
    (response.headers && (response.headers['Set-Cookie'] || response.headers['set-cookie'])) || '';
  const raw = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
  const match = raw.match(/(?:^|[;\s,])(xq_rt=[\w-]{43})/);
  return match ? match[1] : null;
}

/**
 * Creates a fresh guest session via POST /api/guest-session.
 * Manually extracts xq_rt because the server marks the cookie Secure even over local HTTP.
 */
export function createGuestSession(baseUrl, nickname) {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/guest-session`;
  const body = nickname ? JSON.stringify({ nickname }) : '{}';
  // Use an isolated empty CookieJar so creating RED and BLACK in one VU never reuses the first guest (A1).
  const response = http.post(url, body, {
    headers: { 'Content-Type': 'application/json' },
    jar: new http.CookieJar(),
    tags: { endpoint: 'guest_session' },
  });
  if (response.status !== 201) {
    throw new Error(
      `POST /api/guest-session failed with status ${response.status}: ${String(response.body).slice(0, 200)}`,
    );
  }
  const cookie = extractGuestCookie(response);
  if (!cookie) {
    throw new Error('POST /api/guest-session did not return an xq_rt cookie');
  }
  const parsed = response.json();
  return {
    guestId: parsed.guestId,
    nickname: parsed.nickname,
    cookie,
  };
}

/**
 * Minimal Engine.IO v4 + Socket.IO v4 client over k6/websockets.
 * Supports multiple concurrent clients per VU, correlated ACKs, heartbeat PONGs,
 * and pre-registered event waiters to avoid emit/broadcast race conditions.
 */
export class SocketIOClient {
  constructor(baseUrl, cookie, options = {}) {
    this.wsUrl = toSocketIoWsUrl(baseUrl);
    this.cookie = cookie;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.ws = null;
    this.connected = false;
    this.closed = false;
    this.nextAckId = 0;
    this.pendingAcks = new Map();
    this.eventWaiters = new Set();
    this.eventHandlers = new Map();
    this.connectDeferred = null;
  }

  connect() {
    if (this.ws) {
      throw new Error('SocketIOClient.connect() called more than once');
    }
    return new Promise((resolve, reject) => {
      const startedAt = nowMs();
      const timer = setTimeout(() => {
        this.failConnect(new Error(`Socket.IO connect timeout after ${this.connectTimeoutMs} ms`));
        this.disconnect();
      }, this.connectTimeoutMs);

      this.connectDeferred = {
        resolve: (sid) => {
          clearTimeout(timer);
          this.connectDeferred = null;
          resolve({ sid, elapsedMs: nowMs() - startedAt });
        },
        reject: (err) => {
          clearTimeout(timer);
          this.connectDeferred = null;
          reject(err);
        },
      };

      const params = this.cookie ? { headers: { Cookie: this.cookie } } : {};
      const ws = new WebSocket(this.wsUrl, null, params);
      this.ws = ws;

      ws.addEventListener('message', (event) => {
        this.handleRawMessage(String(event.data));
      });

      ws.addEventListener('error', (event) => {
        const message =
          event && event.error ? String(event.error) : 'WebSocket transport error during session';
        this.failAll(new Error(message));
      });

      ws.addEventListener('close', () => {
        this.connected = false;
        this.closed = true;
        this.failAll(new Error('WebSocket closed before operation completed'));
      });
    });
  }

  failConnect(err) {
    if (this.connectDeferred) {
      this.connectDeferred.reject(err);
    }
  }

  failAll(err) {
    this.failConnect(err);
    for (const [ackId, pending] of this.pendingAcks.entries()) {
      clearTimeout(pending.timer);
      this.pendingAcks.delete(ackId);
      pending.reject(err);
    }
    for (const waiter of Array.from(this.eventWaiters)) {
      clearTimeout(waiter.timer);
      this.eventWaiters.delete(waiter);
      waiter.reject(err);
    }
  }

  handleRawMessage(raw) {
    if (!raw) return;

    // Engine.IO OPEN: complete Socket.IO default-namespace handshake.
    if (raw[0] === '0') {
      if (this.ws && this.ws.readyState === READY_STATE_OPEN) {
        this.ws.send('40');
      }
      return;
    }

    // Engine.IO PING -> reply PONG immediately to keep the connection alive.
    if (raw === '2') {
      if (this.ws && this.ws.readyState === READY_STATE_OPEN) {
        this.ws.send('3');
      }
      return;
    }

    // Engine.IO CLOSE / NOOP / PONG
    if (raw[0] !== '4') return;

    const packetType = raw[1];

    // Socket.IO CONNECT ACK: 40{"sid":"..."}
    if (packetType === '0') {
      this.connected = true;
      let sid = '';
      if (raw.length > 2) {
        try {
          sid = JSON.parse(raw.slice(2)).sid || '';
        } catch {
          sid = '';
        }
      }
      if (this.connectDeferred) {
        this.connectDeferred.resolve(sid);
      }
      return;
    }

    // Socket.IO CONNECT_ERROR: 44{"message":"..."}
    if (packetType === '4') {
      this.failConnect(new Error(`Socket.IO connect_error: ${raw.slice(2)}`));
      return;
    }

    // Socket.IO ACK: 43<ackId>[<payload>]
    if (packetType === '3') {
      const match = /^43(\d+)([\s\S]*)$/.exec(raw);
      if (!match) return;
      const ackId = Number(match[1]);
      const pending = this.pendingAcks.get(ackId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingAcks.delete(ackId);
      try {
        const parsed = JSON.parse(match[2]);
        const payload = Array.isArray(parsed) ? parsed[0] : parsed;
        pending.resolve({ ack: payload, elapsedMs: nowMs() - pending.startedAt });
      } catch (error) {
        pending.reject(new Error(`Failed to parse Socket.IO ACK ${ackId}: ${error.message}`));
      }
      return;
    }

    // Socket.IO EVENT: 42["EventName", payload] or 42<id>["EventName", payload]
    if (packetType === '2') {
      const bracketIndex = raw.indexOf('[');
      if (bracketIndex === -1) return;
      let decoded;
      try {
        decoded = JSON.parse(raw.slice(bracketIndex));
      } catch {
        return;
      }
      if (!Array.isArray(decoded) || typeof decoded[0] !== 'string') return;
      const eventName = decoded[0];
      const payload = decoded[1];
      const receivedAt = nowMs();
      this.dispatchEvent(eventName, payload, receivedAt);
    }
  }

  dispatchEvent(eventName, payload, receivedAt) {
    const handlers = this.eventHandlers.get(eventName);
    if (handlers) {
      for (const handler of handlers) {
        handler(payload, receivedAt);
      }
    }
    for (const waiter of Array.from(this.eventWaiters)) {
      if (waiter.eventName !== eventName) continue;
      if (waiter.predicate && !waiter.predicate(payload)) continue;
      clearTimeout(waiter.timer);
      this.eventWaiters.delete(waiter);
      waiter.resolve({ payload, receivedAt });
    }
  }

  on(eventName, handler) {
    let set = this.eventHandlers.get(eventName);
    if (!set) {
      set = new Set();
      this.eventHandlers.set(eventName, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  waitForEvent(eventName, predicate = null, timeoutMs = 10_000) {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot wait for ${eventName}: socket is closed`));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        eventName,
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.eventWaiters.delete(waiter);
          reject(new Error(`Timed out after ${timeoutMs} ms waiting for event "${eventName}"`));
        }, timeoutMs),
      };
      this.eventWaiters.add(waiter);
    });
  }

  emitWithAck(eventName, payload, timeoutMs = 10_000) {
    if (!this.connected || !this.ws || this.ws.readyState !== READY_STATE_OPEN) {
      return Promise.reject(new Error(`Cannot emit "${eventName}": socket is not connected`));
    }
    const ackId = this.nextAckId++;
    const startedAt = nowMs();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(ackId);
        reject(new Error(`Timed out after ${timeoutMs} ms waiting for ACK of "${eventName}"`));
      }, timeoutMs);
      this.pendingAcks.set(ackId, { resolve, reject, timer, startedAt });
      this.ws.send(`42${ackId}${JSON.stringify([eventName, payload])}`);
    });
  }

  disconnect() {
    if (this.closed && !this.ws) return;
    this.closed = true;
    this.connected = false;
    this.failAll(new Error('Socket disconnected by client'));
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      if (ws.readyState === READY_STATE_OPEN) {
        ws.send('41');
      }
      ws.close();
    } catch {
      // Socket may already be closing or closed.
    }
  }
}
