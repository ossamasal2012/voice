import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface ClientMeta {
  id: string;
  role: 'host' | 'receiver';
  roomCode: string;
}

interface RoomState {
  code: string;
  host: WebSocket | null;
  hostId: string | null;
  hostLastSeen: number;
  receivers: Map<string, WebSocket | null>;
  receiverLastSeen: Map<string, number>;
  queues: Map<string, Record<string, unknown>[]>;
  createdAt: number;
}

const rooms = new Map<string, RoomState>();
const clientMeta = new WeakMap<WebSocket, ClientMeta>();
const wsAlive = new WeakMap<WebSocket, boolean>();

function normalizeRoomCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
  const normalizedDigits = raw.replace(/[٠-٩]/g, (d) => String(arabicDigits.indexOf(d)));
  return normalizedDigits.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function sendJson(ws: WebSocket | null | undefined, data: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(data));
}

function deliverToClient(room: RoomState, targetId: string, ws: WebSocket | null | undefined, data: Record<string, unknown>): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
    return;
  }
  const q = room.queues.get(targetId) || [];
  if (q.length < 100) {
    q.push(data);
    room.queues.set(targetId, q);
  }
}

function isHostActive(room: RoomState | undefined): boolean {
  if (!room || !room.hostId) return false;
  if (room.host && room.host.readyState === WebSocket.OPEN) return true;
  return Date.now() - room.hostLastSeen < 25000;
}

function cleanupSocket(ws: WebSocket): void {
  const meta = clientMeta.get(ws);
  if (!meta) return;
  const room = rooms.get(meta.roomCode);
  if (!room) {
    clientMeta.delete(ws);
    return;
  }

  if (meta.role === 'host' && room.host === ws) {
    room.host = null;
    room.hostId = null;
    for (const [rxId, rxWs] of room.receivers) {
      deliverToClient(room, rxId, rxWs, { type: 'host-left', roomCode: room.code });
    }
    if (room.receivers.size === 0) {
      rooms.delete(room.code);
    }
  } else if (meta.role === 'receiver') {
    room.receivers.delete(meta.id);
    room.receiverLastSeen.delete(meta.id);
    room.queues.delete(meta.id);
    if (room.hostId) {
      deliverToClient(room, room.hostId, room.host, {
        type: 'peer-left',
        clientId: meta.id,
        receiverCount: room.receivers.size,
      });
    }
    if (!isHostActive(room) && room.receivers.size === 0) {
      rooms.delete(room.code);
    }
  }

  clientMeta.delete(ws);
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '256kb' }));

  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, activeRooms: rooms.size });
  });

  // HTTP Signaling Fallback (for networks/proxies blocking WebSocket upgrade)
  app.post('/api/room/create', (req, res) => {
    const roomCode = normalizeRoomCode(req.body?.roomCode);
    const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId : `host-${Date.now()}`;
    if (roomCode.length < 4) {
      res.status(400).json({ error: 'رمز الغرفة يجب أن يكون 4 خانات على الأقل' });
      return;
    }

    let room = rooms.get(roomCode);
    if (!room) {
      room = {
        code: roomCode,
        host: null,
        hostId: clientId,
        hostLastSeen: Date.now(),
        receivers: new Map(),
        receiverLastSeen: new Map(),
        queues: new Map(),
        createdAt: Date.now(),
      };
      rooms.set(roomCode, room);
    } else {
      room.hostId = clientId;
      room.hostLastSeen = Date.now();
    }

    if (!room.queues.has(clientId)) room.queues.set(clientId, []);
    for (const [rxId] of room.receivers) {
      deliverToClient(room, clientId, room.host, {
        type: 'peer-joined',
        clientId: rxId,
        receiverCount: room.receivers.size,
      });
    }
    res.json({ type: 'room-created', roomCode, clientId, receiverCount: room.receivers.size });
  });

  app.post('/api/room/join', (req, res) => {
    const roomCode = normalizeRoomCode(req.body?.roomCode);
    const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId : `rx-${Date.now()}`;
    if (roomCode.length < 4) {
      res.status(400).json({ error: 'يرجى إدخال رمز غرفة صحيح مكوّن من 4 إلى 12 حرفاً أو رقماً.' });
      return;
    }

    const room = rooms.get(roomCode);
    if (!room || !isHostActive(room) || !room.hostId) {
      res.status(404).json({
        code: 'ROOM_NOT_FOUND',
        error: 'لم يتم العثور على غرفة نشطة بهذا الرمز. تأكد من فتح الغرفة على جهاز الشخص الأول.',
      });
      return;
    }

    if (!room.receivers.has(clientId)) {
      room.receivers.set(clientId, null);
    }
    room.receiverLastSeen.set(clientId, Date.now());
    if (!room.queues.has(clientId)) room.queues.set(clientId, []);

    deliverToClient(room, room.hostId, room.host, {
      type: 'peer-joined',
      clientId,
      receiverCount: room.receivers.size,
    });

    res.json({ type: 'room-joined', roomCode, clientId, hostId: room.hostId });
  });

  app.post('/api/room/signal', (req, res) => {
    const roomCode = normalizeRoomCode(req.body?.roomCode);
    const fromId = typeof req.body?.fromId === 'string' ? req.body.fromId : '';
    const targetId = typeof req.body?.targetId === 'string' ? req.body.targetId : '';
    const room = rooms.get(roomCode);
    if (!room || !fromId) {
      res.status(404).json({ error: 'الغرفة غير موجودة' });
      return;
    }

    const isHost = room.hostId === fromId;
    if (isHost) room.hostLastSeen = Date.now();
    else room.receiverLastSeen.set(fromId, Date.now());

    const envelope = {
      type: 'signal',
      roomCode,
      fromId,
      fromRole: isHost ? 'host' : 'receiver',
      payload: req.body?.payload,
    };

    if (isHost) {
      if (targetId && room.receivers.has(targetId)) {
        deliverToClient(room, targetId, room.receivers.get(targetId), envelope);
      } else {
        for (const [rxId, rxWs] of room.receivers) {
          deliverToClient(room, rxId, rxWs, envelope);
        }
      }
    } else if (room.hostId) {
      deliverToClient(room, room.hostId, room.host, envelope);
    }

    res.json({ ok: true });
  });

  app.get('/api/room/poll', (req, res) => {
    const roomCode = normalizeRoomCode(req.query.roomCode);
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId : '';
    const room = rooms.get(roomCode);
    if (!room || !clientId) {
      res.json({ messages: [] });
      return;
    }
    if (room.hostId === clientId) {
      room.hostLastSeen = Date.now();
    } else if (room.receivers.has(clientId)) {
      room.receiverLastSeen.set(clientId, Date.now());
    }
    const messages = room.queues.get(clientId) || [];
    room.queues.set(clientId, []);
    res.json({ messages });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (wsAlive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      wsAlive.set(ws, false);
      ws.ping();
    }
  }, 20000);

  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', (ws) => {
    wsAlive.set(ws, true);
    ws.on('pong', () => wsAlive.set(ws, true));

    ws.on('message', (rawMsg, isBinary) => {
      if (isBinary) {
        const meta = clientMeta.get(ws);
        if (!meta) return;
        const room = rooms.get(meta.roomCode);
        if (!room) return;
        if (meta.role === 'host') {
          for (const [, rx] of room.receivers) {
            if (rx && rx.readyState === WebSocket.OPEN) {
              rx.send(rawMsg, { binary: true });
            }
          }
        } else if (room.host && room.host.readyState === WebSocket.OPEN) {
          room.host.send(rawMsg, { binary: true });
        }
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawMsg.toString());
      } catch {
        sendJson(ws, { type: 'error', code: 'BAD_JSON', message: 'رسالة غير صالحة' });
        return;
      }

      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'ping-keepalive') {
        sendJson(ws, { type: 'pong-keepalive' });
        return;
      }

      if (type === 'create-room') {
        cleanupSocket(ws);
        const roomCode = normalizeRoomCode(msg.roomCode);
        const clientId = typeof msg.clientId === 'string' ? msg.clientId : `host-${Date.now()}`;
        if (roomCode.length < 4) {
          sendJson(ws, {
            type: 'error',
            code: 'INVALID_CODE',
            message: 'رمز الغرفة يجب أن يكون 4 خانات على الأقل',
          });
          return;
        }

        let room = rooms.get(roomCode);
        if (!room) {
          room = {
            code: roomCode,
            host: ws,
            hostId: clientId,
            hostLastSeen: Date.now(),
            receivers: new Map(),
            receiverLastSeen: new Map(),
            queues: new Map(),
            createdAt: Date.now(),
          };
          rooms.set(roomCode, room);
        } else {
          if (room.host && room.host !== ws) {
            sendJson(room.host, { type: 'session-replaced' });
          }
          room.host = ws;
          room.hostId = clientId;
          room.hostLastSeen = Date.now();
        }

        clientMeta.set(ws, { id: clientId, role: 'host', roomCode });
        sendJson(ws, {
          type: 'room-created',
          roomCode,
          clientId,
          receiverCount: room.receivers.size,
        });

        for (const [rxId] of room.receivers) {
          sendJson(ws, {
            type: 'peer-joined',
            clientId: rxId,
            receiverCount: room.receivers.size,
          });
        }
        return;
      }

      if (type === 'join-room') {
        cleanupSocket(ws);
        const roomCode = normalizeRoomCode(msg.roomCode);
        const clientId = typeof msg.clientId === 'string' ? msg.clientId : `rx-${Date.now()}`;
        const room = rooms.get(roomCode);

        if (!room || !isHostActive(room) || !room.hostId) {
          sendJson(ws, {
            type: 'error',
            code: 'ROOM_NOT_FOUND',
            message: 'لم يتم العثور على غرفة نشطة بهذا الرمز. تأكد من فتح الغرفة على جهاز الشخص الأول.',
          });
          return;
        }

        room.receivers.set(clientId, ws);
        room.receiverLastSeen.set(clientId, Date.now());
        clientMeta.set(ws, { id: clientId, role: 'receiver', roomCode });

        sendJson(ws, {
          type: 'room-joined',
          roomCode,
          clientId,
          hostId: room.hostId,
        });

        deliverToClient(room, room.hostId, room.host, {
          type: 'peer-joined',
          clientId,
          receiverCount: room.receivers.size,
        });
        return;
      }

      if (type === 'signal') {
        const meta = clientMeta.get(ws);
        const roomCode = normalizeRoomCode(msg.roomCode || meta?.roomCode);
        const room = rooms.get(roomCode);
        if (!room || !meta) return;

        const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
        const envelope = {
          type: 'signal',
          roomCode,
          fromId: meta.id,
          fromRole: meta.role,
          payload: msg.payload,
        };

        if (meta.role === 'host') {
          if (targetId && room.receivers.has(targetId)) {
            deliverToClient(room, targetId, room.receivers.get(targetId), envelope);
          } else {
            for (const [rxId, rxWs] of room.receivers) {
              deliverToClient(room, rxId, rxWs, envelope);
            }
          }
        } else if (room.hostId) {
          deliverToClient(room, room.hostId, room.host, envelope);
        }
        return;
      }

      if (type === 'relay-ping' || type === 'relay-pong') {
        const meta = clientMeta.get(ws);
        if (!meta) return;
        const room = rooms.get(meta.roomCode);
        if (!room) return;
        if (type === 'relay-ping' && meta.role === 'receiver' && room.hostId) {
          deliverToClient(room, room.hostId, room.host, { type: 'relay-ping', fromId: meta.id, t: msg.t });
        } else if (type === 'relay-pong' && typeof msg.targetId === 'string') {
          deliverToClient(room, msg.targetId, room.receivers.get(msg.targetId), { type: 'relay-pong', t: msg.t });
        }
        return;
      }

      if (type === 'relay-rtt') {
        const meta = clientMeta.get(ws);
        if (!meta || meta.role !== 'receiver') return;
        const room = rooms.get(meta.roomCode);
        if (room && room.hostId) {
          deliverToClient(room, room.hostId, room.host, { type: 'relay-rtt', fromId: meta.id, ms: msg.ms });
        }
        return;
      }

      if (type === 'media-state') {
        const meta = clientMeta.get(ws);
        if (!meta) return;
        const room = rooms.get(meta.roomCode);
        if (!room) return;
        const payload = {
          type: 'media-state',
          fromId: meta.id,
          fromRole: meta.role,
          camera: Boolean(msg.camera),
          mic: Boolean(msg.mic),
        };
        if (meta.role === 'host') {
          for (const [rxId, rxWs] of room.receivers) {
            deliverToClient(room, rxId, rxWs, payload);
          }
        } else if (room.hostId) {
          deliverToClient(room, room.hostId, room.host, payload);
        }
        return;
      }

      if (type === 'leave-room') {
        cleanupSocket(ws);
        sendJson(ws, { type: 'left-room' });
      }
    });

    ws.on('close', () => {
      cleanupSocket(ws);
    });
  });

  const distDir = path.resolve(__dirname, 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const shouldServeProdDist =
    fs.existsSync(distIndex) &&
    (process.env.NODE_ENV === 'production' ||
      process.env.npm_lifecycle_event === 'start' ||
      Boolean(process.env.K_SERVICE));

  if (!shouldServeProdDist) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(distDir, {
        setHeaders: (res) => {
          res.setHeader('Access-Control-Allow-Origin', '*');
        },
      })
    );
    app.get('*', (req, res) => {
      if (/\.(js|css|map|wasm|png|svg|ico|json)$/i.test(req.path)) {
        res.status(404).end();
        return;
      }
      if (fs.existsSync(distIndex)) {
        res.sendFile(distIndex);
      } else {
        res.status(500).send('Production build missing. Run npm run build.');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SadaLink signaling & web server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
