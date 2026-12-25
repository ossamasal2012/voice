import { normalizeRoomCode } from '../audioEngineLogic';

export type SignalingRole = 'host' | 'receiver';

export interface SignalingMessage {
  type: string;
  roomCode?: string;
  clientId?: string;
  hostId?: string;
  fromId?: string;
  targetId?: string;
  receiverCount?: number;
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

export function createSignalingClient(
  role: SignalingRole,
  clientId: string,
  onMessage: (msg: SignalingMessage, via: 'ws' | 'http' | 'bc') => void,
  onStatus: (connected: boolean, label: string) => void,
  onBinary?: (buf: ArrayBuffer) => void
): SignalingClient {
  const serverOrigin =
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
  let usingHttp = false;

  let httpFallbackDelayTimer: ReturnType<typeof setTimeout> | null = null;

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
    if (!serverOrigin || destroyed) return;
    if (ws && ws.readyState === WebSocket.OPEN) return;
    const endpoint = role === 'host' ? '/api/room/create' : '/api/room/join';
    fetch(`${serverOrigin}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomCode, clientId }),
    })
      .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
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
      .catch(() => {
        if (destroyed || (ws && ws.readyState === WebSocket.OPEN)) return;
        onMessage(
          {
            type: 'error',
            code: 'NETWORK_ERROR',
            message: 'تعذر الوصول إلى خادم الغرف. تأكد من اتصال الجهازين بنفس الشبكة أو الرابط.',
          },
          'http'
        );
      });
  };

  const openWs = () => {
    if (!wsUrl || destroyed) {
      onStatus(false, 'غير متصل بخادم');
      return;
    }
    try {
      const socket = new WebSocket(wsUrl);
      ws = socket;
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        stopHttpPolling();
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
        if (usingHttp) {
          onStatus(true, 'HTTP · متصل');
        } else {
          onStatus(false, serverOrigin ? 'إعادة الاتصال...' : 'وضع محلي');
        }
        if (!destroyed && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            openWs();
          }, 1800);
        }
      };
      socket.onerror = () => {
        if (!usingHttp) {
          onStatus(false, serverOrigin ? 'وضع HTTP الاحتياطي' : 'وضع محلي');
        }
      };
    } catch {
      onStatus(false, serverOrigin ? 'وضع HTTP الاحتياطي' : 'وضع محلي');
    }
  };

  openWs();

  return {
    hasServer: () => Boolean(serverOrigin),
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
          if ((ws && ws.readyState === WebSocket.OPEN) || usingHttp) return;
          if (ev.data && ev.data.fromId !== clientId) {
            onMessage(ev.data as SignalingMessage, 'bc');
          }
        };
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
      } else if (bc) {
        bc.postMessage({
          type: role === 'host' ? 'bc-host-ready' : 'peer-joined',
          roomCode: activeRoom,
          clientId,
          fromId: clientId,
        });
        if (role === 'host') {
          onMessage({ type: 'room-created', roomCode: activeRoom, receiverCount: 0 }, 'bc');
        }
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
      if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 16384) {
        ws.send(buffer);
        return true;
      }
      return false;
    },
    sendRaw: (obj: Record<string, unknown>) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
      }
    },
    leave: () => {
      stopHttpPolling();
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
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (bc) bc.close();
      if (ws) ws.close();
    },
  };
}
