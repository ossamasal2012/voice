export function getRtcConfig(): RTCConfiguration {
  const isLocalHost =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  return {
    iceServers: isLocalHost ? [] : [{ urls: 'stun:stun.l.google.com:19302' }],
    iceCandidatePoolSize: 0,
  };
}

export function encodeSdpToken(desc: RTCSessionDescriptionInit): string {
  const json = JSON.stringify(desc);
  return btoa(unescape(encodeURIComponent(json)));
}

export function decodeSdpToken(token: string): RTCSessionDescriptionInit {
  const json = decodeURIComponent(escape(atob(token.trim())));
  return JSON.parse(json) as RTCSessionDescriptionInit;
}
