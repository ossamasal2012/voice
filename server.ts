import express from 'express';
import http from 'http';
import fs from 'fs';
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
  receivers: Map<string, WebSocket>;
  createdAt: number;
}

const rooms = new Map<string, RoomState>();
const clientMeta = new WeakMap<WebSocket, ClientMeta>();

function normalizeRoomCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function sendJson(ws: WebSocket | null | undefined, data: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(data));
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
    for (const [, rx] of room.receivers) {
      sendJson(rx, { type: 'host-left', roomCode: room.code });
    }
    if (room.receivers.size === 0) {
      rooms.delete(room.code);
    }
  } else if (meta.role === 'receiver') {
    room.receivers.delete(meta.id);
    sendJson(room.host, {
      type: 'peer-left',
      clientId: meta.id,
      receiverCount: room.receivers.size,
    });
    if (!room.host && room.receivers.size === 0) {
      rooms.delete(room.code);
    }
  }

  clientMeta.delete(ws);
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, activeRooms: rooms.size });
  });

  app.get('/download/index.html', (_req, res) => {
    const htmlPath = path.resolve(__dirname, 'index.html');
    if (fs.existsSync(htmlPath)) {
      res.setHeader('Content-Disposition', 'attachment; filename="index.html"');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.sendFile(htmlPath);
    } else {
      res.status(404).send('index.html not found');
    }
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    ws.on('message', (rawMsg, isBinary) => {
      if (isBinary) {
        const meta = clientMeta.get(ws);
        if (!meta || meta.role !== 'host') return;
        const room = rooms.get(meta.roomCode);
        if (!room) return;
        for (const [, rx] of room.receivers) {
          if (rx.readyState === WebSocket.OPEN) {
            rx.send(rawMsg, { binary: true });
          }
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
            receivers: new Map(),
            createdAt: Date.now(),
          };
          rooms.set(roomCode, room);
        } else {
          if (room.host && room.host !== ws) {
            sendJson(room.host, { type: 'session-replaced' });
          }
          room.host = ws;
          room.hostId = clientId;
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

        if (!room || !room.host || room.host.readyState !== WebSocket.OPEN) {
          sendJson(ws, {
            type: 'error',
            code: 'ROOM_NOT_FOUND',
            message: 'لم يتم العثور على غرفة نشطة بهذا الرمز. تأكد من فتح الميكروفون على الجهاز الأول.',
          });
          return;
        }

        room.receivers.set(clientId, ws);
        clientMeta.set(ws, { id: clientId, role: 'receiver', roomCode });

        sendJson(ws, {
          type: 'room-joined',
          roomCode,
          clientId,
          hostId: room.hostId,
        });

        sendJson(room.host, {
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
            sendJson(room.receivers.get(targetId), envelope);
          } else {
            for (const [, rx] of room.receivers) {
              sendJson(rx, envelope);
            }
          }
        } else {
          sendJson(room.host, envelope);
        }
        return;
      }

      if (type === 'relay-ping') {
        const meta = clientMeta.get(ws);
        if (!meta) return;
        const room = rooms.get(meta.roomCode);
        if (!room) return;
        if (meta.role === 'receiver') {
          sendJson(room.host, { type: 'relay-ping', fromId: meta.id, t: msg.t });
        } else if (typeof msg.targetId === 'string') {
          sendJson(room.receivers.get(msg.targetId), { type: 'relay-pong', t: msg.t });
        }
        return;
      }

      if (type === 'relay-rtt') {
        const meta = clientMeta.get(ws);
        if (!meta || meta.role !== 'receiver') return;
        const room = rooms.get(meta.roomCode);
        if (room && room.host) {
          sendJson(room.host, { type: 'relay-rtt', fromId: meta.id, ms: msg.ms });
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

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SadaLink signaling & web server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
