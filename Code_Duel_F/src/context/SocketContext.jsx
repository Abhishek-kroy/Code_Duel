import { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import { Check, Loader2, Swords, X } from 'lucide-react';
import { useAuth } from './AuthContext';

const REALTIME_URL = import.meta.env.VITE_REALTIME_URL || 'http://localhost:3001';

const SocketContext = createContext(null);

function GlobalChallengePopup({ challenge, accepting, onAccept, onDecline }) {
  if (!challenge) return null;
  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
      <div
        className="rounded-2xl p-6 max-w-sm w-full relative animate-scale-up"
        style={{
          background: 'linear-gradient(135deg, rgba(21,26,34,0.98), rgba(11,12,16,0.99))',
          border: '1px solid rgba(0,229,255,0.4)',
          boxShadow: '0 0 60px rgba(0,229,255,0.12), 0 20px 60px rgba(0,0,0,0.8)',
        }}
      >
        <div className="absolute -top-px left-1/4 right-1/4 h-px bg-gradient-to-r from-transparent via-cyan-400/60 to-transparent" />

        <div className="flex items-center gap-3 mb-4">
          <div className="w-12 h-12 rounded-xl bg-cyan-500/10 border border-cyan-500/30 flex items-center justify-center">
            <Swords size={20} className="text-cyan-400" />
          </div>
          <div>
            <p className="text-xs font-black uppercase tracking-wider text-cyan-400">Challenge Incoming!</p>
            <p className="text-sm font-black text-white mt-0.5">{challenge.fromDisplayName}</p>
          </div>
        </div>

        <div className="mb-5 px-4 py-3 rounded-xl bg-cyan-500/5 border border-cyan-500/20 text-center">
          <p className="text-xs font-bold text-white/80">1v1 Private Duel Invite</p>
          <p className="text-[0.65rem] text-white/40 font-mono mt-1">
            Lobby is created once you accept
          </p>
        </div>

        <div className="flex gap-2">
          <button
            onClick={onAccept}
            disabled={accepting}
            className="flex-1 py-3 rounded-xl text-xs font-black uppercase tracking-wider text-black bg-cyan-400 hover:bg-cyan-300 disabled:opacity-60 transition-all cursor-pointer flex items-center justify-center gap-1.5"
          >
            {accepting ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            {accepting ? 'Creating…' : 'Accept & Join'}
          </button>
          <button
            onClick={onDecline}
            disabled={accepting}
            className="flex-1 py-3 rounded-xl text-xs font-black uppercase tracking-wider text-red-400 border border-red-500/25 bg-red-500/5 hover:bg-red-500/10 disabled:opacity-60 transition-all cursor-pointer"
          >
            <X size={13} className="inline mr-1.5" />
            Decline
          </button>
        </div>
      </div>
    </div>
  );
}

export function SocketProvider({ children }) {
  const { user } = useAuth();
  const navigate = useNavigate();

  const socketRef = useRef(null);
  const [socket, setSocket] = useState(null);
  const [connected, setConnected] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [onlineUsers, setOnlineUsers] = useState(() => new Set());
  const [incomingChallenge, setIncomingChallenge] = useState(null);
  const [acceptingChallenge, setAcceptingChallenge] = useState(false);

  useEffect(() => {
    if (!user) {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      setSocket(null);
      setConnected(false);
      setConnectError('');
      setOnlineUsers(new Set());
      setIncomingChallenge(null);
      setAcceptingChallenge(false);
      return;
    }

    const s = io(REALTIME_URL, {
      transports: ['websocket'],
      reconnectionAttempts: 10,
      auth: async (cb) => {
        try {
          const token = await user.getIdToken();
          cb({ token });
        } catch {
          cb({});
        }
      },
    });

    socketRef.current = s;
    setSocket(s);

    const onConnect = () => {
      setConnected(true);
      setConnectError('');
      s.emit('register', user.uid);
    };

    const onDisconnect = () => {
      setConnected(false);
    };

    const onConnectError = (err) => {
      setConnected(false);
      setConnectError(err?.message || 'Socket connection failed');
    };

    const onOnlineSnapshot = ({ onlineIds = [] } = {}) => {
      setOnlineUsers(new Set(onlineIds));
    };

    const onPresenceChanged = ({ userId: changedUid, online } = {}) => {
      if (!changedUid) return;
      setOnlineUsers((prev) => {
        const next = new Set(prev);
        if (online) next.add(changedUid);
        else next.delete(changedUid);
        return next;
      });
    };

    const onChallengeReceived = (data) => {
      setIncomingChallenge(data);
    };

    const onChallengeAccepted = ({ roomId }) => {
      setAcceptingChallenge(false);
      setIncomingChallenge(null);
      if (roomId) navigate(`/room/${roomId}`);
    };

    const onChallengeError = () => {
      setAcceptingChallenge(false);
      setIncomingChallenge(null);
    };

    s.on('connect', onConnect);
    s.on('disconnect', onDisconnect);
    s.on('connect_error', onConnectError);
    s.on('online-users-snapshot', onOnlineSnapshot);
    s.on('user-presence-changed', onPresenceChanged);
    s.on('challenge-received', onChallengeReceived);
    s.on('challenge-accepted', onChallengeAccepted);
    s.on('challenge-error', onChallengeError);

    return () => {
      s.off('connect', onConnect);
      s.off('disconnect', onDisconnect);
      s.off('connect_error', onConnectError);
      s.off('online-users-snapshot', onOnlineSnapshot);
      s.off('user-presence-changed', onPresenceChanged);
      s.off('challenge-received', onChallengeReceived);
      s.off('challenge-accepted', onChallengeAccepted);
      s.off('challenge-error', onChallengeError);
      s.disconnect();
      socketRef.current = null;
      setSocket(null);
      setConnected(false);
    };
  }, [user, navigate]);

  const emit = useCallback((event, data, cb) => {
    socketRef.current?.emit(event, data, cb);
  }, []);

  const refreshOnlineFriends = useCallback((friendIds = []) => {
    if (!socketRef.current?.connected) return;
    socketRef.current.emit('get-online-friends', { friendIds });
  }, []);

  const acceptIncomingChallenge = useCallback(() => {
    if (!incomingChallenge || !socketRef.current?.connected || !user) return;
    setAcceptingChallenge(true);
    socketRef.current.emit('accept-challenge', {
      challengeId: incomingChallenge.challengeId,
      fromUserId: incomingChallenge.fromUserId,
      toUserId: user.uid,
    });
  }, [incomingChallenge, user]);

  const declineIncomingChallenge = useCallback(() => {
    if (!incomingChallenge || !user) return;
    if (socketRef.current?.connected) {
      socketRef.current.emit('decline-challenge', {
        challengeId: incomingChallenge.challengeId,
        fromUserId: incomingChallenge.fromUserId,
        toUserId: user.uid,
        toDisplayName: user.displayName || 'Your friend',
      });
    }
    setIncomingChallenge(null);
  }, [incomingChallenge, user]);

  return (
    <SocketContext.Provider
      value={{
        socket,
        socketRef,
        connected,
        connectError,
        onlineUsers,
        emit,
        refreshOnlineFriends,
      }}
    >
      <GlobalChallengePopup
        challenge={incomingChallenge}
        accepting={acceptingChallenge}
        onAccept={acceptIncomingChallenge}
        onDecline={declineIncomingChallenge}
      />
      {children}
    </SocketContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useSocketContext() {
  return useContext(SocketContext);
}
