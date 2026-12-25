import Peer, { type DataConnection } from 'peerjs';
import { normalizeRoomCode } from '../audioEngineLogic';

export type SignalingRole = 'host' | 'receiver';

export interface SignalingMessage {
  type: string;
  roomCode?: string;
  clientId?: string;
  hostId?: string;
  fromId?: string;
  fromRole?: SignalingRole;
  targetId?: string;
  receiverCount?: number;
  camera?: boolean;
  mic?: boolean;
  code?: string;
  message?: string;
  error?: string;
  ms?: number;
  t?: number;
  payload?: {
    type: 'offer' | 'answer' | 'ice';
    sdp?: RTCSessionDescriptionInit;
    candidate?: RTCIceCandidateInit;
  };
}

export interface SignalingClient {
  hasServer: () => boolean;
  joinOrCreate: (roomCode: string) => void;
  sendSignal: (targetId: string, payload: SignalingMessage['payload']) => void;
  sendBinary: (buffer: ArrayBuffer) => boolean;
  sendRaw: (obj: Record<string, unknown>) => void;
  leave: () => void;
  destroy: () => void;
}

function isKnownStaticOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return (
    host.endsWith('.github.io') ||
    host.endsWith('.netlify.app') ||
    host.endsWith('.pages.dev') ||
    window.location.protocol === 'file:'
  );
}

export function createSignalingClient(
  role: SignalingRole,
  clientId: string,
  onMessage: (msg: SignalingMessage, via: 'ws' | 'http' | 'bc' | 'peerjs') => void,
  onStatus: (connected: boolean, label: string) => void,
  onBinary?: (buf: ArrayBuffer) => void
): SignalingClient {
  const staticOnly = isKnownStaticOrigin();
  const serverOrigin =
    !staticOnly &&
    typeof window !== 'undefined' &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:')
      ? window.location.origin
      : '';

  const wsUrl = serverOrigin
    ? `${serverOrigin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')}/ws`
    : null;

  let ws: WebSocket | null = null;
  let bc: BroadcastChannel | null = null;
  let activeRoom = '';
  let destroyed = false;
  let httpPollTimer: ReturnType<typeof setInterval> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let httpFallbackDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let usingHttp = false;
  let usingPeerJs = false;

  // PeerJS fallback state for static hosts (e.g. GitHub Pages)
  let pjsPeer: Peer | null = null;
  let pjsRxConn: DataConnection | null = null;
  const pjsHostConns = new Map<string, DataConnection>();

  const stopPeerJs = () => {
    usingPeerJs = false;
    try {
      pjsRxConn?.close();
    } catch {
      // ignore
    }
    pjsRxConn = null;
    for (const c of pjsHostConns.values()) {
      try {
        c.close();
      } catch {
        // ignore
      }
    }
    pjsHostConns.clear();
    try {
      pjsPeer?.destroy();
    } catch {
      // ignore
    }
    pjsPeer = null;
  };

  const stopHttpPolling = () => {
    usingHttp = false;
    if (httpFallbackDelayTimer) {
      clearTimeout(httpFallbackDelayTimer);
      httpFallbackDelayTimer = null;
    }
    if (httpPollTimer) {
      clearInterval(httpPollTimer);
      httpPollTimer = null;
    }
  };

  const startPeerJsSignaling = (roomCode: string) => {
    if (destroyed) return;
    stopHttpPolling();
    stopPeerJs();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    usingPeerJs = true;
    const targetRoom = normalizeRoomCode(roomCode);
    const hostPeerId = `sadalink-room-${targetRoom}`;

    onStatus(false, 'جاري الربط السحابي (P2P)...');

    try {
      const peer =
        role === 'host'
          ? new Peer(hostPeerId, { debug: 0 })
          : new Peer({ debug: 0 });
      pjsPeer = peer;

      peer.on('open', () => {
        if (destroyed || activeRoom !== targetRoom || pjsPeer !== peer) return;
        if (role === 'host') {
          onStatus(true, 'P2P · متصل');
          onMessage(
            { type: 'room-created', roomCode: targetRoom, clientId, receiverCount: pjsHostConns.size },
            'peerjs'
          );
        } else {
          const conn = peer.connect(hostPeerId, {
            reliable: true,
            metadata: { clientId },
          });
          pjsRxConn = conn;

          const timeoutId = setTimeout(() => {
            if (!conn.open && !destroyed && activeRoom === targetRoom) {
              onMessage(
                {
                  type: 'error',
                  code: 'ROOM_NOT_FOUND',
                  message:
                    'لم يتم العثور على غرفة نشطة بهذا الرمز. تأكد من فتح الغرفة على جهاز الشخص الأول.',
                },
                'peerjs'
              );
            }
          }, 5000);

          conn.on('open', () => {
            clearTimeout(timeoutId);
            if (destroyed || activeRoom !== targetRoom) return;
            onStatus(true, 'P2P · متصل');
            onMessage(
              { type: 'room-joined', roomCode: targetRoom, clientId, hostId: hostPeerId },
              'peerjs'
            );
          });

          conn.on('data', (raw) => {
            if (destroyed || activeRoom !== targetRoom) return;
            if (raw instanceof ArrayBuffer) {
              onBinary?.(raw);
              return;
            }
            if (ArrayBuffer.isView(raw)) {
              const view = raw as ArrayBufferView;
              const copy = new Uint8Array(view.byteLength);
              copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
              onBinary?.(copy.buffer);
              return;
            }
            if (raw && typeof raw === 'object') {
              onMessage(raw as SignalingMessage, 'peerjs');
            }
          });

          conn.on('close', () => {
            clearTimeout(timeoutId);
            if (!destroyed && activeRoom === targetRoom) {
              onStatus(false, 'انقطع اتصال الغرفة');
              onMessage({ type: 'host-left', roomCode: targetRoom }, 'peerjs');
            }
          });

          conn.on('error', () => {
            clearTimeout(timeoutId);
          });
        }
      });

      if (role === 'host') {
        peer.on('connection', (conn) => {
          if (destroyed || activeRoom !== targetRoom || pjsPeer !== peer) {
            conn.close();
            return;
          }
          const meta = conn.metadata as { clientId?: string } | undefined;
          const rxId = meta?.clientId || conn.peer || `rx-${Date.now()}`;

          conn.on('open', () => {
            pjsHostConns.set(rxId, conn);
            onMessage(
              { type: 'peer-joined', clientId: rxId, receiverCount: pjsHostConns.size },
              'peerjs'
            );
          });

          conn.on('data', (raw) => {
            if (destroyed || activeRoom !== targetRoom) return;
            if (raw instanceof ArrayBuffer) {
              onBinary?.(raw);
              return;
            }
            if (ArrayBuffer.isView(raw)) {
              const view = raw as ArrayBufferView;
              const copy = new Uint8Array(view.byteLength);
              copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
              onBinary?.(copy.buffer);
              return;
            }
            if (raw && typeof raw === 'object') {
              const msg = raw as SignalingMessage;
              onMessage({ ...msg, fromId: msg.fromId || rxId }, 'peerjs');
            }
          });

          conn.on('close', () => {
            if (pjsHostConns.get(rxId) === conn) {
              pjsHostConns.delete(rxId);
              onMessage(
                { type: 'peer-left', clientId: rxId, receiverCount: pjsHostConns.size },
                'peerjs'
              );
            }
          });
        });
      }

      peer.on('error', (err) => {
        if (destroyed || activeRoom !== targetRoom || pjsPeer !== peer) return;
        const type = (err as { type?: string })?.type;
        if (type === 'peer-unavailable') {
          onMessage(
            {
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message:
                'لم يتم العثور على غرفة نشطة بهذا الرمز. تأكد من فتح الغرفة على جهاز الشخص الأول.',
            },
            'peerjs'
          );
        } else if (type === 'unavailable-id' && role === 'host') {
          onStatus(false, 'الرمز مستخدم · اضغط تحديث لتوليد رمز جديد');
        } else {
          onStatus(false, 'تعذر الاتصال السحابي');
        }
      });
    } catch {
      onStatus(false, 'وضع محلي');
    }
  };

  const startHttpPolling = () => {
    if (!serverOrigin || !activeRoom || destroyed) return;
    if (ws && ws.readyState === WebSocket.OPEN) return;
    usingHttp = true;
    onStatus(true, 'HTTP · متصل');
    if (httpPollTimer) clearInterval(httpPollTimer);
    httpPollTimer = setInterval(() => {
      if (!activeRoom || destroyed || (ws && ws.readyState === WebSocket.OPEN)) {
        stopHttpPolling();
        return;
      }
      fetch(
        `${serverOrigin}/api/room/poll?roomCode=${encodeURIComponent(activeRoom)}&clientId=${encodeURIComponent(clientId)}`
      )
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            stopHttpPolling();
            return;
          }
          if (data && Array.isArray(data.messages)) {
            for (const m of data.messages as SignalingMessage[]) {
              onMessage(m, 'http');
            }
          }
        })
        .catch(() => {});
    }, 250);
  };

  const joinViaHttp = (roomCode: string) => {
    if (!serverOrigin || destroyed) {
      startPeerJsSignaling(roomCode);
      return;
    }
    if (ws && ws.readyState === WebSocket.OPEN) return;
    const endpoint = role === 'host' ? '/api/room/create' : '/api/room/join';
    fetch(`${serverOrigin}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomCode, clientId }),
    })
      .then(async (res) => {
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('application/json')) {
          throw new Error('NO_BACKEND_API');
        }
        const data = await res.json();
        return { ok: res.ok, data };
      })
      .then(({ ok, data }) => {
        if (destroyed || normalizeRoomCode(roomCode) !== activeRoom) return;
        if (ws && ws.readyState === WebSocket.OPEN) return;
        if (!ok) {
          onMessage(
            {
              type: 'error',
              code: data?.code,
              message: data?.error || 'تعذر العثور على الغرفة',
            },
            'http'
          );
          return;
        }
        startHttpPolling();
        onMessage(data as SignalingMessage, 'http');
      })
      .catch((err: Error) => {
        if (destroyed || (ws && ws.readyState === WebSocket.OPEN)) return;
        if (err?.message === 'NO_BACKEND_API') {
          // Hosted on static CDN without Express API -> auto-switch to PeerJS cloud signaling
          startPeerJsSignaling(roomCode);
          return;
        }
        // Try PeerJS cloud signaling automatically if server unreachable
        startPeerJsSignaling(roomCode);
      });
  };

  const openWs = () => {
    if (!wsUrl || destroyed) {
      if (!staticOnly) {
        onStatus(false, 'غير متصل بخادم');
      }
      return;
    }
    try {
      const socket = new WebSocket(wsUrl);
      ws = socket;
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        stopHttpPolling();
        stopPeerJs();
        onStatus(true, 'WS · متصل');
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        keepaliveTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'ping-keepalive' }));
          }
        }, 15000);

        if (activeRoom && socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              type: role === 'host' ? 'create-room' : 'join-room',
              roomCode: activeRoom,
              clientId,
            })
          );
        }
      };
      socket.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          onBinary?.(ev.data);
          return;
        }
        try {
          const parsed = JSON.parse(String(ev.data)) as SignalingMessage;
          if (parsed?.type === 'pong-keepalive') return;
          onMessage(parsed, 'ws');
        } catch {
          // ignore invalid JSON
        }
      };
      socket.onclose = () => {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (usingPeerJs) return;
        if (usingHttp) {
          onStatus(true, 'HTTP · متصل');
        } else {
          onStatus(false, serverOrigin ? 'إعادة الاتصال...' : 'وضع سحابي');
        }
        if (!destroyed && !reconnectTimer && !usingPeerJs) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            openWs();
          }, 2000);
        }
      };
      socket.onerror = () => {
        if (!usingHttp && !usingPeerJs) {
          onStatus(false, 'وضع احتياطي');
        }
      };
    } catch {
      if (!usingPeerJs) {
        onStatus(false, 'وضع احتياطي');
      }
    }
  };

  openWs();

  return {
    hasServer: () => Boolean(serverOrigin) || usingPeerJs,
    joinOrCreate: (roomCode: string) => {
      activeRoom = normalizeRoomCode(roomCode);
      if (httpFallbackDelayTimer) {
        clearTimeout(httpFallbackDelayTimer);
        httpFallbackDelayTimer = null;
      }
      if (bc) bc.close();
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(`sadalink-${activeRoom}`);
        bc.onmessage = (ev) => {
          if ((ws && ws.readyState === WebSocket.OPEN) || usingHttp || usingPeerJs) return;
          if (ev.data && ev.data.fromId !== clientId) {
            onMessage(ev.data as SignalingMessage, 'bc');
          }
        };
      }

      if (staticOnly) {
        startPeerJsSignaling(activeRoom);
        return;
      }

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: role === 'host' ? 'create-room' : 'join-room',
            roomCode: activeRoom,
            clientId,
          })
        );
      } else if (serverOrigin) {
        if (ws && ws.readyState === WebSocket.CONNECTING) {
          const targetCode = activeRoom;
          httpFallbackDelayTimer = setTimeout(() => {
            httpFallbackDelayTimer = null;
            if (!destroyed && activeRoom === targetCode && (!ws || ws.readyState !== WebSocket.OPEN)) {
              joinViaHttp(targetCode);
            }
          }, 250);
        } else {
          joinViaHttp(activeRoom);
        }
      } else {
        startPeerJsSignaling(activeRoom);
      }
    },
    sendSignal: (targetId: string, payload: SignalingMessage['payload']) => {
      if (!activeRoom) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'signal',
            roomCode: activeRoom,
            targetId,
            payload,
          })
        );
      } else if (usingPeerJs) {
        const envelope: SignalingMessage = {
          type: 'signal',
          roomCode: activeRoom,
          fromId: clientId,
          targetId,
          payload,
        };
        if (role === 'host') {
          if (targetId && pjsHostConns.has(targetId)) {
            const c = pjsHostConns.get(targetId);
            if (c?.open) c.send(envelope);
          } else {
            for (const c of pjsHostConns.values()) {
              if (c.open) c.send(envelope);
            }
          }
        } else if (pjsRxConn?.open) {
          pjsRxConn.send(envelope);
        }
      } else if (usingHttp && serverOrigin) {
        fetch(`${serverOrigin}/api/room/signal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            roomCode: activeRoom,
            fromId: clientId,
            targetId,
            payload,
          }),
        }).catch(() => {});
      } else if (bc) {
        bc.postMessage({
          type: 'signal',
          roomCode: activeRoom,
          fromId: clientId,
          targetId,
          payload,
        });
      }
    },
    sendBinary: (buffer: ArrayBuffer) => {
      if (!activeRoom) return false;
      if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 131072) {
        ws.send(buffer);
        return true;
      }
      if (usingPeerJs) {
        if (role === 'host') {
          let sent = false;
          for (const c of pjsHostConns.values()) {
            if (c.open) {
              c.send(buffer);
              sent = true;
            }
          }
          return sent;
        }
        if (pjsRxConn?.open) {
          pjsRxConn.send(buffer);
          return true;
        }
      }
      return false;
    },
    sendRaw: (obj: Record<string, unknown>) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
      } else if (usingPeerJs) {
        const msg = { ...obj, fromId: clientId };
        if (role === 'host') {
          const targetId = typeof obj.targetId === 'string' ? obj.targetId : '';
          if (targetId && pjsHostConns.has(targetId)) {
            const c = pjsHostConns.get(targetId);
            if (c?.open) c.send(msg);
          } else {
            for (const c of pjsHostConns.values()) {
              if (c.open) c.send(msg);
            }
          }
        } else if (pjsRxConn?.open) {
          pjsRxConn.send(msg);
        }
      }
    },
    leave: () => {
      stopHttpPolling();
      stopPeerJs();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'leave-room' }));
      }
      if (bc) {
        bc.close();
        bc = null;
      }
      activeRoom = '';
    },
    destroy: () => {
      destroyed = true;
      stopHttpPolling();
      stopPeerJs();
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (bc) bc.close();
      if (ws) ws.close();
    },
  };
}
