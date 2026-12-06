import { useSocketContext } from '../context/SocketContext';

/**
 * Compatibility hook returning the shared authenticated Socket.IO connection
 * from SocketContext so components (e.g. DuelPage) reuse the global socket.
 */
export function useSocket() {
  const ctx = useSocketContext();
  if (ctx) {
    return { socketRef: ctx.socketRef, emit: ctx.emit, connected: ctx.connected };
  }
  return { socketRef: { current: null }, emit: () => {}, connected: false };
}
