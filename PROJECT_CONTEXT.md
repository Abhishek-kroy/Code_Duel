# PROJECT_CONTEXT.md

This document is a complete, self-contained, and verbatim code-preservation record of the **CodeDuel** project across its four services: **Frontend (`Code_Duel_F`)**, **Backend (`Code_Duel_B`)**, **Real-Time Server (`Realtime_Server`)**, and **Compiler Server (`Compiler_Server`)**.

---

## 1. Project Architecture

### 1.1 Overview & System Topology

CodeDuel is a real-time multiplayer competitive coding platform. Players can practice algorithmic problems solo or compete head-to-head in 1v1 duels (both ranked public matchmaking and unranked private lobbies). Submitted solutions in C, C++, Java, or Python are executed and graded in isolated environments against hidden test cases.

```
                              ┌──────────────────────────────────────────┐
                              │            Frontend (React 19)           │
                              │           Port 5173 / Production         │
                              └───────┬──────────────────┬───────────────┘
                                      │                  │
                REST (Firebase Bearer)│                  │ WebSocket (Socket.IO)
                                      ▼                  ▼
       ┌────────────────────────────────┐              ┌────────────────────────────────┐
       │     Backend API (Express 5)    │  HTTP (Auth) │  Real-Time Server (Socket.IO)  │
       │            Port 4000           │◄────────────►│            Port 3001           │
       └──────────────┬─────────────────┘              └──────┬──────────────────┬──────┘
                      │                                       │                  │
             Firestore│                                 BullMQ│(match-results)   │BullMQ (submissions)
                      ▼                                       ▼                  ▼
       ┌────────────────────────────────┐              ┌────────────────────────────────┐
       │       Google Cloud Firestore   │              │          Redis Server          │
       │    (Users, Rooms, Matches,     │              │    Matchmaking Queue, Presence,│
       │     Problems, Test Cases)      │              │         BullMQ Job Queues      │
       └────────────────────────────────┘              └──────┬──────────────────┬──────┘
                                                              │                  ▲
                                                        BullMQ│(submissions)     │BullMQ (results)
                                                              ▼                  │
                                                       ┌─────────────────────────┴──────┐
                                                       │   Compiler Server (Express 5)  │
                                                       │            Port 3005           │
                                                       │  (Executes C, C++, Java, Py)   │
                                                       └────────────────────────────────┘
```

### 1.2 Responsibilities of the Four Services

1. **Frontend (`Code_Duel_F`)**:
   - **Framework**: React 19, Vite, Tailwind CSS, Monaco Editor (`@monaco-editor/react`), Firebase Client SDK v12, Socket.IO Client v4, React Router v7.
   - **Responsibilities**: User authentication (Google OAuth & Email/Password); state management for match rooms, lobbies, and active duels; Monaco code editor with live syntax highlighting and language starter templates; custom input running; submission triggering; real-time opponent progress tracking; leaderboard and user profile inspection; mutual friends management and challenge invitations.

2. **Backend API (`Code_Duel_B`)**:
   - **Framework**: Node.js, Express 5, Firebase Admin SDK v13.
   - **Port**: 4000.
   - **Responsibilities**: REST API for problem metadata and sample test cases; user account initialization (`/api/users/init`), profiles, and friend operations (request, accept, decline, remove); room creation (`/api/rooms/create`) and code-based room joining (`/api/rooms/join`); internal room generation for matchmaker (`/api/rooms/create-internal`); match completion orchestration (`/api/matches/complete`), historical match queries (`/api/matches`), and user submission persistence (`/api/submissions`).

3. **Real-Time Server (`Realtime_Server`)**:
   - **Framework**: Node.js, Express 5, Socket.IO v4, Redis (ioredis v5), BullMQ v5.
   - **Port**: 3001.
   - **Responsibilities**: WebSocket connections for user presence (`online_users` Redis hash); matchmaking queue sorted set (`matchmaking_queue` ordered by ELO rating); interval-based tick engine with atomic Lua script for pairing compatible players; room provisioning via Backend API; in-game challenge notifications (`send-challenge`, `decline-challenge`); BullMQ `match-results` producer and `eloWorker` (atomic ELO computation via standard formula, forwarded to Backend API); BullMQ `resultWorker` for streaming compiler results directly to client sockets.

4. **Compiler Server (`Compiler_Server`)**:
   - **Framework**: Node.js, Express 5, Firebase Admin SDK v14, Redis (ioredis v5), BullMQ v5, child process execution (`gcc`, `g++`, `javac`, `java`, `python`).
   - **Port**: 3005 (HTTP entry) + background BullMQ worker.
   - **Responsibilities**: Sample test case and custom input testing via `POST /run`; full evaluation against hidden test cases via `POST /submit`; asynchronous submission job processing via BullMQ `submissions` worker; compilation and sandboxed child process spawning with strict timeouts and output sanitization for C, C++, Java, and Python; submission record persistence in Firestore.

---

## 2. Frontend (`Code_Duel_F`)

### 2.1 Routing & Route Configuration

#### File: `Code_Duel_F/src/App.jsx`

**Purpose:** Top-level routing setup using `react-router-dom` v7. Enforces public versus protected routes via `ProtectedRoute` and wraps the application with `AuthProvider`.

```jsx
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import LandingPage from './pages/LandingPage';
import AuthPage from './pages/AuthPage';
import DuelPage from './pages/DuelPage';
import SubmissionsPage from './pages/SubmissionsPage';
import RoomPage from './pages/RoomPage';
import ResultsPage from './pages/ResultsPage';
import PracticePage from './pages/PracticePage';
import MatchmakingPage from './pages/MatchmakingPage';
import MatchHistoryPage from './pages/MatchHistoryPage';
import ArenaPage from './pages/ArenaPage';
import ProfilePage from './pages/ProfilePage';
import ClashNowPage from './pages/ClashNowPage';
import FriendsPage from './pages/FriendsPage';
import NotFoundPage from './pages/NotFoundPage';


export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          {/* Public routes */}
          <Route path="/"                        element={<LandingPage />} />
          <Route path="/auth"                    element={<AuthPage />} />
          <Route path="/practice"               element={<PracticePage />} />
          <Route path="/profile/:uid"           element={<ProfilePage />} />
          <Route path="/users/:uid"             element={<ProfilePage />} />
          <Route path="/cod3duel/profile/:uid"  element={<ProfilePage />} />

          {/* Protected routes — must be signed in */}
          {/* Match results — reads from matches/{matchId} collection */}
          <Route
            path="/match/:matchId/results"
            element={
              <ProtectedRoute>
                <ResultsPage />
              </ProtectedRoute>
            }
          />
          {/* Legacy results route — rooms no longer hold result data; redirect home */}
          <Route path="/room/:roomId/results" element={<Navigate to="/" replace />} />
          <Route
            path="/room/:roomId"
            element={
              <ProtectedRoute>
                <RoomPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/duel/:roomId"
            element={
              <ProtectedRoute>
                <DuelPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/duel"
            element={
              <ProtectedRoute>
                <DuelPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/submissions"
            element={
              <ProtectedRoute>
                <SubmissionsPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/matchmaking"
            element={
              <ProtectedRoute>
                <MatchmakingPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/arena"
            element={
              <ProtectedRoute>
                <ArenaPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/matches"
            element={
              <ProtectedRoute>
                <MatchHistoryPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/clash"
            element={
              <ProtectedRoute>
                <ClashNowPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/friends"
            element={
              <ProtectedRoute>
                <FriendsPage />
              </ProtectedRoute>
            }
          />

          {/* Catch-all — themed 404 */}
          <Route path="*" element={<NotFoundPage />} />

        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
```

---

### 2.2 Client Firebase Configuration

#### File: `Code_Duel_F/src/config/firebase.js`

**Purpose:** Client-side Firebase SDK initialization using Vite environment variables. Exports `auth`, `googleProvider`, and `db` (configured for Firestore database `'default'`).

```javascript
import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export const db = getFirestore(app, "default");

export default app;
```

---

### 2.3 Authentication Context & State Management

#### File: `Code_Duel_F/src/context/AuthContext.jsx`

**Purpose:** Provides authentication state (`user`, `loading`), logout method, pending username handling for new signups, and triggers `POST /api/users/init` upon initial login.

```jsx
import { createContext, useContext, useEffect, useState, useRef } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { auth } from '../config/firebase';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

const AuthContext = createContext(null);

/**
 * Calls the backend to create a users/{uid} document on first login.
 * No-ops silently on repeat logins. Fire-and-forget — never throws.
 */
async function initUserDocument(firebaseUser, username = '') {
  try {
    const idToken = await firebaseUser.getIdToken();
    await fetch(`${API_BASE}/api/users/init`, {
      method:  'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`
      },
      body: JSON.stringify({
        displayName: firebaseUser.displayName || '',
        photoURL:    firebaseUser.photoURL    || '',
        username:    username || '',
      }),
    });
  } catch (err) {
    console.warn('[AuthContext] initUserDocument failed:', err.message);
  }
}

export function AuthProvider({ children }) {
  const [user, setUser]     = useState(null);
  const [loading, setLoading] = useState(true);
  const pendingUsernameRef = useRef('');

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setLoading(false);

      if (firebaseUser) {
        initUserDocument(firebaseUser, pendingUsernameRef.current);
        pendingUsernameRef.current = '';
      }
    });
    return unsubscribe;
  }, []);

  const logout = () => signOut(auth);

  // Expose a way for AuthPage to set username before sign-up
  const setPendingUsername = (u) => { pendingUsernameRef.current = u; };

  return (
    <AuthContext.Provider value={{ user, loading, logout, setPendingUsername }}>
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be inside <AuthProvider>');
  return ctx;
}
```

---

### 2.4 Route Protection Guard

#### File: `Code_Duel_F/src/components/ProtectedRoute.jsx`

**Purpose:** Route guard checking Firebase auth state. Redirects unauthenticated visitors to `/auth` with destination state preserved.

```jsx
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import codeDuelLogo from '../assets/code_duel_logo.png';
import { Loader2, Sword } from 'lucide-react';

/**
 * Wraps a route so only authenticated users can access it.
 * - While Firebase resolves the session → full-screen spinner
 * - Signed-out → redirect to /auth (preserving the intended URL)
 * - Signed-in  → render children
 */
export default function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-h-screen bg-bg-space flex flex-col items-center justify-center gap-4">
        <div className="relative">
          <div className="absolute inset-0 rounded-full bg-brand-purple/20 blur-2xl animate-ping" />
          <img src={codeDuelLogo} alt="CodeDuel Logo" className="w-12 h-12 object-contain relative z-10 animate-float" />
        </div>
        <Loader2 size={20} className="animate-spin text-brand-violet" />
        <p className="text-xs font-semibold text-white/30 tracking-widest uppercase">
          Authenticating…
        </p>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/auth" state={{ from: location }} replace />;
  }

  return children;
}
```

---

### 2.5 Custom Hooks

#### File: `Code_Duel_F/src/hooks/useProblem.js`

**Purpose:** Fetches problem data from the backend. If `problemId` is present, queries `GET /api/problems/:problemId`. If null/undefined, queries `GET /api/problems/random`. Supports skipping and forcing re-fetch via `refetchKey`.

```javascript
import { useState, useEffect } from 'react';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

/**
 * @param {string|null|undefined} problemId
 *   Pass null/undefined to fetch a random problem via GET /api/problems/random.
 *
 * @param {boolean} [skip=false]
 *   When true, the fetch is suppressed (e.g. while waiting for a room to resolve
 *   its problemId from Firestore). Loading stays true.
 *
 * @param {number} [refetchKey=0]
 *   Increment this to force a fresh fetch even when problemId hasn't changed.
 *   Useful in Practice mode: keep problemId=undefined and bump refetchKey to get
 *   a new random problem each time.
 *
 * @returns {{ problem: object|null, loading: boolean, error: string|null }}
 */
export function useProblem(problemId, skip = false, refetchKey = 0) {
  const [problem, setProblem] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);

  useEffect(() => {
    if (skip) {
      setLoading(true);
      return;
    }
    let cancelled = false;

    async function fetchProblem() {
      setLoading(true);
      setError(null);
      setProblem(null);

      // Use /random when no specific ID is provided
      const url = problemId
        ? `${API_BASE}/api/problems/${problemId}`
        : `${API_BASE}/api/problems/random`;

      console.log('[useProblem] problemId received:', problemId);
      console.log('[useProblem] fetching URL:', url);

      try {
        const res = await fetch(url);

        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `HTTP ${res.status}`);
        }

        const data = await res.json();
        console.log('[useProblem] data received:', data);

        if (!cancelled) {
          setProblem(data);
        }
      } catch (err) {
        console.error('[useProblem] fetch error:', err.message, '| URL was:', url);
        if (!cancelled) {
          setError(err.message || 'Failed to load problem');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    fetchProblem();

    return () => {
      cancelled = true;
    };
    // refetchKey is intentionally included so callers can force a re-fetch
    // (e.g. Practice "Shuffle" button) without changing problemId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problemId, skip, refetchKey]);

  return { problem, loading, error };
}
```

#### File: `Code_Duel_F/src/hooks/useSocket.js`

**Purpose:** Initializes Socket.IO client connection to `VITE_REALTIME_URL`, registers the user UID on connect, and provides an `emit` callback.

```javascript
import { useEffect, useRef, useCallback } from 'react';
import { io } from 'socket.io-client';

const REALTIME_URL = import.meta.env.VITE_REALTIME_URL || 'http://localhost:3001';

/**
 * Creates and manages a Socket.IO connection to the Realtime Server.
 * Automatically registers the user's UID on connect.
 *
 * @param {string|null} userId  - Firebase Auth UID, or null if not signed in
 * @returns {{ socket: Socket|null, emit: Function }}
 */
export function useSocket(userId) {
  const socketRef = useRef(null);

  useEffect(() => {
    if (!userId) return;

    const socket = io(REALTIME_URL, {
      transports: ['websocket'],
      autoConnect: true,
    });

    socketRef.current = socket;

    socket.on('connect', () => {
      console.log('[socket] connected', socket.id);
      socket.emit('register', userId);
    });

    socket.on('disconnect', (reason) => {
      console.log('[socket] disconnected:', reason);
    });

    socket.on('connect_error', (err) => {
      console.error('[socket] connection error:', err.message);
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [userId]);

  const emit = useCallback((event, data) => {
    socketRef.current?.emit(event, data);
  }, []);

  return { socketRef, emit };
}
```

---

### 2.6 Language Definitions & Starter Templates

#### File: `Code_Duel_F/src/constants/languages.js`

```javascript
export const LANGUAGES = [
  // ── Web / Scripting ──────────────────────────────────────────
  { id: 'javascript', label: 'JavaScript',  monacoLang: 'javascript', judge0Id: 63  },
  { id: 'typescript', label: 'TypeScript',  monacoLang: 'typescript', judge0Id: 74  },
  { id: 'python',     label: 'Python 3',    monacoLang: 'python',     judge0Id: 71  },
  { id: 'ruby',       label: 'Ruby',        monacoLang: 'ruby',       judge0Id: 72  },
  { id: 'php',        label: 'PHP',         monacoLang: 'php',        judge0Id: 68  },
  { id: 'bash',       label: 'Bash',        monacoLang: 'shell',      judge0Id: 46  },

  // ── Compiled / Systems ───────────────────────────────────────
  { id: 'c',          label: 'C (GCC)',     monacoLang: 'c',          judge0Id: 50  },
  { id: 'cpp',        label: 'C++ 17',      monacoLang: 'cpp',        judge0Id: 54  },
  { id: 'java',       label: 'Java',        monacoLang: 'java',       judge0Id: 62  },
  { id: 'csharp',     label: 'C#',          monacoLang: 'csharp',     judge0Id: 51  },
  { id: 'go',         label: 'Go',          monacoLang: 'go',         judge0Id: 60  },
  { id: 'rust',       label: 'Rust',        monacoLang: 'rust',       judge0Id: 73  },
  { id: 'swift',      label: 'Swift',       monacoLang: 'swift',      judge0Id: 83  },
  { id: 'kotlin',     label: 'Kotlin',      monacoLang: 'kotlin',     judge0Id: 78  },
  { id: 'scala',      label: 'Scala',       monacoLang: 'scala',      judge0Id: 81  },
];

export const JUDGE0_LANG_ID = Object.fromEntries(
  LANGUAGES.map(l => [l.id, l.judge0Id])
);

export const MONACO_LANG = Object.fromEntries(
  LANGUAGES.map(l => [l.id, l.monacoLang])
);

export const DEFAULT_LANGUAGE = 'cpp';
```

#### File: `Code_Duel_F/src/constants/starterTemplates.js`

```javascript
export const STARTER_TEMPLATES = {
  javascript: `// JavaScript solution
// Write your solution below

function solution() {
  // TODO
}
`,

  typescript: `// TypeScript solution
// Write your solution below

function solution(): void {
  // TODO
}
`,

  python: `# Python 3 solution
# Write your solution below

def solution():
    # TODO
    pass
`,

  ruby: `# Ruby solution
# Write your solution below

def solution()
  # TODO
end
`,

  php: `<?php
// PHP solution
// Write your solution below

function solution() {
    // TODO
}
`,

  bash: `#!/bin/bash
# Bash solution
# Write your solution below

`,

  c: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// C solution
// Write your solution below

int main() {
    // TODO
    return 0;
}
`,

  cpp: `#include <bits/stdc++.h>
using namespace std;

// C++ 17 solution
// Write your solution below

int main() {
    ios_base::sync_with_stdio(false);
    cin.tie(NULL);

    // TODO

    return 0;
}
`,

  java: `import java.util.*;
import java.io.*;

// Java solution
// Write your solution below

public class Solution {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        // TODO
    }
}
`,

  csharp: `using System;
using System.Collections.Generic;
using System.Linq;

// C# solution
// Write your solution below

public class Solution {
    public static void Main(string[] args) {
        // TODO
    }
}
`,

  go: `package main

import "fmt"

// Go solution
// Write your solution below

func main() {
    // TODO
    fmt.Println()
}
`,

  rust: `// Rust solution
// Write your solution below

fn main() {
    // TODO
}
`,

  swift: `import Foundation

// Swift solution
// Write your solution below

func solution() {
    // TODO
}

solution()
`,

  kotlin: `// Kotlin solution
// Write your solution below

fun main() {
    // TODO
}
`,

  scala: `// Scala solution
// Write your solution below

object Solution extends App {
    // TODO
}
`,
};

export function getStarterCode(langId, problem = null) {
  if (problem?.starterCode?.[langId]) {
    return problem.starterCode[langId];
  }
  return STARTER_TEMPLATES[langId] ?? `// Write your ${langId} solution here\n`;
}
```

---

### 2.7 Frontend Application Logic by Page

#### File: `Code_Duel_F/src/pages/AuthPage.jsx` (Application Logic)

**Purpose:** Handles signup, login, Google sign-in, and asynchronous username uniqueness verification.

```javascript
// State Declarations
const [mode, setMode]                 = useState('login');   // 'login' | 'signup'
const [username, setUsername]         = useState('');
const [email, setEmail]               = useState('');
const [password, setPassword]         = useState('');
const [showPw, setShowPw]             = useState(false);
const [loading, setLoading]           = useState(false);
const [error, setError]               = useState(null);
const [usernameError, setUsernameError] = useState('');
const [usernameAvail, setUsernameAvail] = useState(null); // null | true | false
const [checkingUsername, setCheckingUsername] = useState(false);
const [animating, setAnimating]       = useState(false);
const debounceRef = useRef(null);

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

// Redirect if already authenticated
useEffect(() => {
  if (user) navigate(from, { replace: true });
}, [user, navigate, from]);

// Username Format Validation
const validateUsername = (val) => {
  if (!val) return 'Username is required.';
  if (val.length < 3) return 'At least 3 characters.';
  if (val.length > 20) return 'Max 20 characters.';
  if (!/^[a-z0-9_]+$/.test(val)) return 'Only lowercase letters, numbers, and underscores.';
  return '';
};

// Debounced Username Availability Check (GET /api/users/check-username/:username)
const checkAvailability = useCallback((val) => {
  clearTimeout(debounceRef.current);
  setUsernameAvail(null);
  if (validateUsername(val)) return;
  setCheckingUsername(true);
  debounceRef.current = setTimeout(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/users/check-username/${encodeURIComponent(val)}`);
      const data = await res.json();
      setUsernameAvail(data.available);
      if (data.available === false) {
        setUsernameError('Username already taken.');
      } else {
        setUsernameError('');
      }
    } catch {
      setUsernameAvail(null);
    } finally {
      setCheckingUsername(false);
    }
  }, 600);
}, [API_BASE]);

// Form Submit Handler
const handleSubmit = async (e) => {
  e.preventDefault();
  setError(null);
  setLoading(true);
  try {
    if (mode === 'signup') {
      const uErr = validateUsername(username);
      if (uErr) { setUsernameError(uErr); setLoading(false); return; }
      if (usernameAvail === false) {
        setUsernameError('Username already taken. Please choose another.');
        setLoading(false);
        return;
      }
      const checkRes = await fetch(`${API_BASE}/api/users/check-username/${encodeURIComponent(username)}`);
      const checkData = await checkRes.json();
      if (!checkData.available) {
        setUsernameError('Username just got taken! Please choose another.');
        setUsernameAvail(false);
        setLoading(false);
        return;
      }
      setPendingUsername(username.trim());
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      if (username.trim()) {
        await updateProfile(cred.user, { displayName: username.trim() });
      }
    } else {
      await signInWithEmailAndPassword(auth, email, password);
    }
  } catch (err) {
    setError(friendlyError(err.code));
  } finally {
    setLoading(false);
  }
};

// Google Sign-In Handler
const handleGoogle = async () => {
  setError(null);
  setLoading(true);
  try {
    await signInWithPopup(auth, googleProvider);
  } catch (err) {
    setError(friendlyError(err.code));
  } finally {
    setLoading(false);
  }
};
```

---

#### File: `Code_Duel_F/src/pages/ClashNowPage.jsx` (Application Logic)

**Purpose:** Central hub for initiating public ranked matchmaking or private duel lobbies. Connects to Socket.IO and listens for queue matching and incoming friend challenge events.

```javascript
// State Declarations
const [activeTab, setActiveTab]                     = useState('public'); // 'public' | 'private'
const [connected, setConnected]                     = useState(false);
const [userProfile, setUserProfile]                 = useState(null);
const [mmPhase, setMmPhase]                         = useState('idle');   // 'idle'|'connecting'|'queued'|'matched'|'error'
const [queueSize, setQueueSize]                     = useState(null);
const [matchInfo, setMatchInfo]                     = useState(null);
const [mmError, setMmError]                         = useState('');
const [roomCode, setRoomCode]                       = useState('');
const [joiningRoom, setJoiningRoom]                 = useState(false);
const [creatingRoom, setCreatingRoom]               = useState(false);
const [privateError, setPrivateError]               = useState('');
const [friends, setFriends]                         = useState([]);
const [onlineUsers, setOnlineUsers]                 = useState(new Set());
const [activeRooms, setActiveRooms]                 = useState({});
const [loadingFriends, setLoadingFriends]           = useState(false);
const [challengingFriendId, setChallengingFriendId] = useState(null);
const [incomingChallenge, setIncomingChallenge]     = useState(null);
const [toast, setToast]                             = useState({ type: '', text: '', code: '' });

// Socket.IO Lifecycle & Event Subscriptions
useEffect(() => {
  if (!user) return;
  const socket = io(REALTIME_URL, {
    transports: ['websocket'],
    reconnectionAttempts: 5
  });
  socketRef.current = socket;

  socket.on('connect', () => {
    setConnected(true);
    socket.emit('register', user.uid);
  });

  socket.on('disconnect', () => {
    setConnected(false);
    setMmPhase(p => p === 'queued' ? 'idle' : p);
  });

  socket.on('connect_error', err => {
    setConnected(false);
    setMmPhase('error');
    setMmError(`Socket connection error: ${err.message}`);
  });

  socket.on('queue-stats', ({ size }) => setQueueSize(size));

  socket.on('match-found', ({ opponentId, roomId }) => {
    setMatchInfo({ opponentId, roomId });
    setMmPhase('matched');
    setTimeout(() => {
      navigate(`/duel/${roomId}`, { state: { fromMatchmaking: true, opponentId } });
    }, 2200);
  });

  socket.on('challenge-received', (data) => {
    setIncomingChallenge(data);
  });

  socket.on('challenge-declined', ({ byDisplayName }) => {
    showToast('error', `${byDisplayName} declined your challenge.`);
  });

  return () => {
    socket.disconnect();
    socketRef.current = null;
  };
}, [user, navigate]);

// Matchmaking Queue Handlers
const joinQueue = () => {
  if (!socketRef.current?.connected) {
    setMmPhase('error');
    setMmError('Socket disconnected. Is the Realtime Server running?');
    return;
  }
  setMmPhase('queued');
  setMmError('');
  socketRef.current.emit('join-queue', {
    userId: user.uid,
    rating: userProfile?.rating ?? 1000
  });
};

const leaveQueue = () => {
  socketRef.current?.emit('leave-queue', { userId: user.uid });
  setMmPhase('idle');
};

// Private Room Creation & Joining Handlers
const createRoom = async () => {
  setCreatingRoom(true);
  setPrivateError('');
  try {
    const tok = await user.getIdToken();
    const res = await fetch(`${API_BASE}/api/rooms/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    navigate(`/room/${data.roomId}`);
  } catch (err) {
    setPrivateError(err.message);
  } finally {
    setCreatingRoom(false);
  }
};

const joinRoom = async (e) => {
  e.preventDefault();
  if (!roomCode.trim()) return;
  setJoiningRoom(true);
  setPrivateError('');
  try {
    const tok = await user.getIdToken();
    const res = await fetch(`${API_BASE}/api/rooms/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ roomCode: roomCode.trim() })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Room not found.');
    navigate(`/room/${data.roomId}`);
  } catch (err) {
    setPrivateError(err.message);
  } finally {
    setJoiningRoom(false);
  }
};

// Friend Challenge Dispatch
const challengeFriend = async (friend) => {
  setChallengingFriendId(friend.uid);
  try {
    const tok = await user.getIdToken();
    const res = await fetch(`${API_BASE}/api/rooms/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to initialize match');
    const { roomCode: code, roomId } = data;

    if (socketRef.current?.connected) {
      socketRef.current.emit('send-challenge', {
        fromUserId: user.uid,
        fromDisplayName: userProfile?.displayName || user.displayName || 'A friend',
        fromPhotoURL: userProfile?.photoURL || user.photoURL || null,
        toUserId: friend.uid,
        roomCode: code,
        roomId,
      });
    }
    showToast('success', `Challenge sent to ${friend.displayName}! You've been moved to the lobby.`, code);
    navigate(`/room/${roomId}`);
  } catch (err) {
    showToast('error', 'Could not start friend challenge: ' + err.message);
  } finally {
    setChallengingFriendId(null);
  }
};

const acceptChallenge = async () => {
  if (!incomingChallenge) return;
  const { roomCode: code, roomId } = incomingChallenge;
  setIncomingChallenge(null);
  try {
    const tok = await user.getIdToken();
    const res = await fetch(`${API_BASE}/api/rooms/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ roomCode: code })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Room not found.');
    navigate(`/room/${data.roomId || roomId}`);
  } catch (err) {
    showToast('error', 'Failed to join challenge: ' + err.message);
  }
};
```

---

#### File: `Code_Duel_F/src/pages/DuelPage.jsx` (Application Logic)

**Purpose:** Core 1v1 battle arena. Manages Monaco code editor, test case running, hidden test case submission, real-time Firestore synchronization of opponent progress, 10-minute timeout handling, and match finalization.

```javascript
// Navigation & Context parameters
const { roomId, problemId: paramProblemId } = useParams();
const { user, logout } = useAuth();
const {
  username = user?.displayName || user?.email?.split('@')[0] || 'Anonymous',
  problemId: stateProblemId = null,
  durationSec = 30 * 60,
  fromMatchmaking = false,
} = location.state || {};

const matchType = fromMatchmaking ? 'public' : 'private';
const submitCountRef = useRef(0);

// Component State Declarations
const [room, setRoom]                         = useState(null);
const [roomNotFound, setRoomNotFound]         = useState(false);
const [roomError, setRoomError]               = useState(null);
const [profiles, setProfiles]                 = useState({});
const [lang, setLang]                         = useState(DEFAULT_LANGUAGE);
const [code, setCode]                         = useState(getStarterCode(DEFAULT_LANGUAGE, null));
const [timeLeft, setTimeLeft]                 = useState(600);
const [editorFull, setEditorFull]             = useState(false);
const [isRunning, setIsRunning]               = useState(false);
const [submitted, setSubmitted]               = useState(false);
const [testResults, setTestResults]           = useState(null);
const [submitError, setSubmitError]           = useState(null);
const [useCustomInput, setUseCustomInput]     = useState(false);
const [customInputText, setCustomInputText]   = useState('');
const [customInputError, setCustomInputError] = useState(null);
const [isCustomRun, setIsCustomRun]           = useState(false);
const [compileError, setCompileError]         = useState(null);
const [runVerdict, setRunVerdict]             = useState(null);
const [consoleOpen, setConsoleOpen]           = useState(false);
const [consoleTab, setConsoleTab]             = useState('tests');

const problemId = paramProblemId || room?.problemId || stateProblemId;
const shouldSkipProblemFetch = !!roomId && !room?.problemId;
const { problem, loading: problemLoading, error: problemError } = useProblem(problemId, shouldSkipProblemFetch);

// 1. Subscribe to Firestore Room Document
useEffect(() => {
  if (!roomId) return;
  const roomRef = doc(db, 'rooms', roomId);
  const unsubscribe = onSnapshot(
    roomRef,
    (snapshot) => {
      if (!snapshot.exists()) {
        setRoomNotFound(true);
        return;
      }
      const data = snapshot.data();
      setRoom(data);
      if (data.status === 'completed' && data.matchId) {
        navigate(`/match/${data.matchId}/results`);
      }
    },
    (err) => {
      setRoomError(err.message || 'Failed to connect to room.');
    }
  );
  return unsubscribe;
}, [roomId, navigate]);

// 2. Resolve Participant Profiles
useEffect(() => {
  const uids = Object.keys(room?.participants || {});
  if (uids.length === 0) return;
  async function fetchProfiles() {
    const fetched = { ...profiles };
    let changed = false;
    await Promise.all(
      uids.map(async (uid) => {
        if (fetched[uid]) return;
        changed = true;
        try {
          const res = await fetch(`${API_BASE}/api/users/${uid}`);
          if (res.ok) {
            fetched[uid] = await res.json();
          } else {
            fetched[uid] = { displayName: `Player (${uid.slice(0, 6)})` };
          }
        } catch {
          fetched[uid] = { displayName: 'Player' };
        }
      })
    );
    if (changed) setProfiles(fetched);
  }
  fetchProfiles();
}, [room?.participants, API_BASE]);

// 3. Match Countdown Timer & Timeout Resolution
useEffect(() => {
  if (!room?.startedAt) return;
  const interval = setInterval(async () => {
    const startedAtMs = room.startedAt.toMillis ? room.startedAt.toMillis() : Date.now();
    const elapsedMs = Date.now() - startedAtMs;
    const secLeft = Math.max(0, 600 - Math.floor(elapsedMs / 1000));
    setTimeLeft(secLeft);

    if (secLeft <= 0) {
      clearInterval(interval);
      if (user && user.uid === room.creatorId && room.status !== 'completed') {
        try {
          const participantsList = Object.values(room.participants || {});
          let maxScore = -1;
          let bestPlayers = [];
          participantsList.forEach((p) => {
            const pScore = p.score ?? 0;
            if (pScore > maxScore) {
              maxScore = pScore;
              bestPlayers = [p];
            } else if (pScore === maxScore) {
              bestPlayers.push(p);
            }
          });

          let winnerId = 'tie';
          if (bestPlayers.length === 1) {
            winnerId = bestPlayers[0].userId;
          } else {
            let maxPassed = -1;
            let bestPassedPlayers = [];
            bestPlayers.forEach((p) => {
              const passed = p.testCasesPassed ?? p.score ?? 0;
              if (passed > maxPassed) {
                maxPassed = passed;
                bestPassedPlayers = [p];
              } else if (passed === maxPassed) {
                bestPassedPlayers.push(p);
              }
            });
            if (bestPassedPlayers.length === 1) {
              winnerId = bestPassedPlayers[0].userId;
            }
          }

          const isDraw = winnerId === 'tie';
          const durationSeconds = Math.round(elapsedMs / 1000);
          const completedAt = serverTimestamp();
          const allPlayerIds = Object.keys(room.participants);

          const finalParticipants = participantsList.map((p) => {
            const isCurrent = p.userId === user.uid;
            return {
              userId: p.userId,
              score: p.score ?? 0,
              testCasesPassed: p.testCasesPassed ?? p.score ?? 0,
              progress: p.progress ?? 0,
              bestCode: p.bestCode ?? p.lastCode ?? '',
              code: p.lastCode ?? p.bestCode ?? (isCurrent ? code : ''),
              language: p.language ?? (isCurrent ? lang : ''),
              solved: p.solved ?? false,
              surrendered: p.surrendered ?? false,
              submitCount: p.submitCount ?? (isCurrent ? submitCountRef.current : 0),
            };
          });

          const matchRef = await addDoc(collection(db, 'matches'), {
            roomCode: room.roomCode,
            problemId: room.problemId,
            matchType,
            winnerId,
            participantIds: allPlayerIds,
            completionReason: 'timeout',
            startedAt: room.startedAt,
            completedAt,
            durationSeconds,
            participants: finalParticipants,
          });

          await updateDoc(doc(db, 'rooms', roomId), {
            status: 'completed',
            winnerId,
            matchId: matchRef.id,
            completedAt,
          });

          const idToken = await user.getIdToken();
          fetch(`${API_BASE}/api/matches/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
            body: JSON.stringify({
              matchId: matchRef.id,
              roomId,
              matchType,
              isDraw,
              player1Id: allPlayerIds[0],
              player2Id: allPlayerIds[1] ?? allPlayerIds[0],
              ...(isDraw ? {} : { winnerId, loserId: allPlayerIds.find(id => id !== winnerId) }),
            }),
          }).catch((e) => console.warn('[DuelPage] ELO trigger failed (non-fatal):', e.message));

        } catch (err) {
          console.error('Failed to end match on timeout:', err);
        }
      }
    }
  }, 1000);
  return () => clearInterval(interval);
}, [room?.startedAt, room?.creatorId, room?.participants, room?.status, room?.roomCode, room?.problemId, user, roomId, matchType, code, lang, API_BASE]);

// 4. Run Code (Compiler Server /run Endpoint)
const handleRun = useCallback(async () => {
  if (!problem || isRunning) return;
  if (useCustomInput && !customInputText.trim()) {
    setCustomInputError("Input cannot be empty");
    setConsoleOpen(true);
    setConsoleTab('tests');
    return;
  }
  setIsRunning(true);
  setConsoleOpen(true);
  setConsoleTab('tests');
  setTestResults(null);
  setSubmitError(null);
  setCompileError(null);
  setRunVerdict(null);
  setIsCustomRun(useCustomInput);

  try {
    const compilerUrl = import.meta.env.VITE_COMPILER_URL || 'http://localhost:3005';
    const idToken = user ? await user.getIdToken() : '';
    const requestBody = { problemId: problem.id, code, language: lang };
    if (useCustomInput) requestBody.customInput = customInputText;

    const res = await fetch(`${compilerUrl}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
      body: JSON.stringify(requestBody),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `Server error ${res.status}`);

    if (data.verdict === 'Compile Error' || data.compileError) {
      setCompileError(data.compileError || 'Compilation failed.');
      setRunVerdict('Compile Error');
      setTestResults([]);
    } else {
      const mappedResults = (data.results ?? []).map((r) => ({
        label: r.isCustom ? 'Custom Test Case' : `Case ${r.index}`,
        input: r.input,
        expected: r.expected,
        got: r.got,
        passed: r.passed,
        time: r.time,
        executionTime: r.executionTime,
        verdict: r.verdict,
        isCustom: r.isCustom,
      }));
      setTestResults(mappedResults);
      setRunVerdict(data.verdict);
    }
  } catch (err) {
    setSubmitError(err.message || 'Could not reach the compiler server.');
    setRunVerdict('Error');
  } finally {
    setIsRunning(false);
  }
}, [problem, code, user, useCustomInput, customInputText, isRunning, lang]);

// 5. Submit Code (Compiler Server /submit Endpoint & Match Resolution)
const handleSubmit = useCallback(async () => {
  if (!problem) return;
  setIsRunning(true);
  setConsoleOpen(true);
  setConsoleTab('tests');
  setSubmitError(null);
  setCompileError(null);
  setRunVerdict(null);
  setIsCustomRun(false);

  submitCountRef.current += 1;
  const currentSubmitCount = submitCountRef.current;

  try {
    const compilerUrl = import.meta.env.VITE_COMPILER_URL || 'http://localhost:3005';
    const idToken = user ? await user.getIdToken() : '';
    const res = await fetch(`${compilerUrl}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
      body: JSON.stringify({ problemId: problem.id, code, language: lang }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `Server error ${res.status}`);

    if (data.verdict === 'Compile Error' || data.compileError) {
      setCompileError(data.compileError || 'Compilation failed.');
      setRunVerdict('Compile Error');
      setTestResults([]);
      setIsRunning(false);
      return;
    }

    const total = data.total ?? 0;
    const passed = data.passed ?? 0;

    const results = Array.from({ length: total }, (_, i) => ({
      label: `Hidden Test ${i + 1}`,
      input: '(hidden)',
      expected: '(hidden)',
      got: i < passed ? '✓ Passed' : '✗ Failed',
      passed: i < passed,
      time: '—',
      verdict: i < passed ? 'Accepted' : (data.verdict || 'Wrong Answer'),
    }));

    setTestResults(results.length ? results : null);
    setRunVerdict(data.verdict);
    const solved = (passed === total && total > 0);

    if (room && roomId) {
      const roomRef = doc(db, 'rooms', roomId);
      const userRef = `participants.${user.uid}`;
      const progressVal = Math.round((passed / total) * 100);
      const updateData = {
        [`${userRef}.score`]: passed,
        [`${userRef}.testCasesPassed`]: passed,
        [`${userRef}.progress`]: progressVal,
        [`${userRef}.submitCount`]: currentSubmitCount,
        [`${userRef}.lastCode`]: code,
        [`${userRef}.language`]: lang,
      };

      if (solved) {
        updateData[`${userRef}.solved`] = true;
        updateData[`${userRef}.bestCode`] = code;

        const startedAtMs = room.startedAt?.toMillis ? room.startedAt.toMillis() : Date.now();
        const durationSeconds = Math.round((Date.now() - startedAtMs) / 1000);
        const completedAt = serverTimestamp();
        const participantsList = Object.values(room.participants || {});
        const finalParticipants = participantsList.map((p) => {
          const isCurrent = p.userId === user.uid;
          return {
            userId: p.userId,
            score: isCurrent ? passed : (p.score ?? 0),
            testCasesPassed: isCurrent ? passed : (p.testCasesPassed ?? p.score ?? 0),
            progress: isCurrent ? progressVal : (p.progress ?? 0),
            bestCode: isCurrent ? code : (p.bestCode ?? p.lastCode ?? ''),
            code: isCurrent ? code : (p.lastCode ?? p.bestCode ?? ''),
            language: isCurrent ? lang : (p.language ?? ''),
            solved: isCurrent ? true : (p.solved ?? false),
            surrendered: p.surrendered ?? false,
            submitCount: isCurrent ? currentSubmitCount : (p.submitCount ?? 0),
          };
        });

        const allPlayerIds = Object.keys(room.participants);
        const loserIds = allPlayerIds.filter((id) => id !== user.uid);
        const loserId = loserIds[0] ?? null;

        const matchRef = await addDoc(collection(db, 'matches'), {
          roomCode: room.roomCode,
          problemId: room.problemId,
          matchType,
          winnerId: user.uid,
          participantIds: allPlayerIds,
          completionReason: 'solved',
          startedAt: room.startedAt,
          completedAt,
          durationSeconds,
          participants: finalParticipants,
        });

        updateData.status = 'completed';
        updateData.winnerId = user.uid;
        updateData.matchId = matchRef.id;
        updateData.completedAt = completedAt;

        if (loserId) {
          const idToken2 = await user.getIdToken();
          fetch(`${API_BASE}/api/matches/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken2}` },
            body: JSON.stringify({
              matchId: matchRef.id,
              roomId,
              matchType,
              isDraw: false,
              player1Id: user.uid,
              player2Id: loserId,
              winnerId: user.uid,
              loserId,
            }),
          }).catch((e) => console.warn('[DuelPage] ELO trigger failed (non-fatal):', e.message));
        }
      }

      await updateDoc(roomRef, updateData);
    }

    if (data.success) {
      setSubmitted(true);
    } else {
      setSubmitError(`Verdict: ${data.verdict} (${passed}/${total} passed)`);
    }

    if (user) {
      user.getIdToken().then((tok) => {
        fetch(`${API_BASE}/api/submissions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            problemId: problem.id,
            matchId:   room?.matchId || null,
            matchType,
            code,
            language:    lang,
            verdict:     data.verdict || 'Wrong Answer',
            passed,
            total,
            submitCount: currentSubmitCount,
          }),
        }).catch((e) => console.warn('[DuelPage] submission save failed (non-fatal):', e.message));
      });
    }
  } catch (err) {
    setSubmitError(err.message || 'Compiler server unreachable on port 3005.');
  } finally {
    setIsRunning(false);
  }
}, [problem, code, room, roomId, user, lang, matchType, submitCountRef, API_BASE]);

// 6. Surrender / Leave Match Handler
const handleLeaveMatch = async () => {
  if (!room || !user) return;
  const confirmLeave = window.confirm("Are you sure you want to leave the match? Leaving will count as a surrender.");
  if (!confirmLeave) return;

  try {
    const roomRef = doc(db, 'rooms', roomId);
    const participantsList = Object.values(room.participants || {});
    const otherActivePlayers = participantsList.filter(p => p.userId !== user.uid && !p.surrendered);
    const startedAtMs = room.startedAt?.toMillis ? room.startedAt.toMillis() : Date.now();
    const durationSeconds = Math.round((Date.now() - startedAtMs) / 1000);
    const completedAt = serverTimestamp();
    const isMatchOver = otherActivePlayers.length <= 1;

    if (isMatchOver) {
      const winnerId = otherActivePlayers.length === 1 ? otherActivePlayers[0].userId : 'tie';
      const isDraw = winnerId === 'tie';

      const finalParticipants = participantsList.map((p) => {
        const isCurrent = p.userId === user.uid;
        return {
          userId: p.userId,
          score: isCurrent ? 0 : (p.score ?? 0),
          testCasesPassed: isCurrent ? 0 : (p.testCasesPassed ?? p.score ?? 0),
          progress: isCurrent ? 0 : (p.progress ?? 0),
          bestCode: isCurrent ? code : (p.bestCode ?? p.lastCode ?? ''),
          code: isCurrent ? code : (p.lastCode ?? p.bestCode ?? ''),
          language: isCurrent ? lang : (p.language ?? ''),
          solved: isCurrent ? false : (p.solved ?? false),
          surrendered: isCurrent ? true : (p.surrendered ?? false),
          submitCount: isCurrent ? submitCountRef.current : (p.submitCount ?? 0),
        };
      });

      const allPlayerIds = Object.keys(room.participants);
      const matchRef = await addDoc(collection(db, 'matches'), {
        roomCode: room.roomCode,
        problemId: room.problemId,
        matchType,
        winnerId,
        participantIds: allPlayerIds,
        completionReason: 'surrender',
        startedAt: room.startedAt,
        completedAt,
        durationSeconds,
        participants: finalParticipants,
      });

      await updateDoc(roomRef, {
        [`participants.${user.uid}.score`]: 0,
        [`participants.${user.uid}.testCasesPassed`]: 0,
        [`participants.${user.uid}.progress`]: 0,
        [`participants.${user.uid}.solved`]: false,
        [`participants.${user.uid}.surrendered`]: true,
        [`participants.${user.uid}.code`]: code,
        [`participants.${user.uid}.language`]: lang,
        [`participants.${user.uid}.submitCount`]: submitCountRef.current,
        status: 'completed',
        winnerId,
        matchId: matchRef.id,
        completedAt,
      });

      const survivorId = isDraw ? null : winnerId;
      const defeatedId = isDraw ? null : user.uid;
      const idToken = await user.getIdToken();
      if (survivorId && defeatedId) {
        fetch(`${API_BASE}/api/matches/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
          body: JSON.stringify({
            matchId: matchRef.id,
            roomId,
            matchType,
            isDraw: false,
            player1Id: survivorId,
            player2Id: defeatedId,
            winnerId: survivorId,
            loserId: defeatedId,
          }),
        }).catch((e) => console.warn('[DuelPage] ELO trigger failed (non-fatal):', e.message));
      }
    } else {
      await updateDoc(roomRef, {
        [`participants.${user.uid}.score`]: 0,
        [`participants.${user.uid}.testCasesPassed`]: 0,
        [`participants.${user.uid}.progress`]: 0,
        [`participants.${user.uid}.solved`]: false,
        [`participants.${user.uid}.surrendered`]: true,
        [`participants.${user.uid}.code`]: code,
        [`participants.${user.uid}.language`]: lang,
        [`participants.${user.uid}.submitCount`]: submitCountRef.current,
      });
      navigate('/');
    }
  } catch (err) {
    console.error('Failed to leave match:', err);
  }
};
```

---

#### File: `Code_Duel_F/src/pages/RoomPage.jsx` (Application Logic)

**Purpose:** Waiting lobby before private duels start. Manages guest joins, host permissions, ready toggling, 5-minute inactivity cleanup, and starting the match.

```javascript
const { roomId } = useParams();
const navigate = useNavigate();
const { user } = useAuth();

const [room, setRoom]         = useState(null);
const [loading, setLoading]   = useState(true);
const [error, setError]       = useState(null);
const [copied, setCopied]     = useState(false);
const [profiles, setProfiles] = useState({});
const [timeLeft, setTimeLeft] = useState(300);

// Subscribe to Firestore Room Document
useEffect(() => {
  if (!roomId) return;
  setLoading(true);
  const roomRef = doc(db, 'rooms', roomId);
  const unsubscribe = onSnapshot(
    roomRef,
    (snapshot) => {
      if (!snapshot.exists()) {
        setError('Room not found or has been deleted.');
        setLoading(false);
        return;
      }
      const data = snapshot.data();
      setRoom(data);
      setLoading(false);

      if (data.status === 'active') {
        navigate(`/duel/${roomId}`);
      }
    },
    (err) => {
      setError('Failed to connect to room channel.');
      setLoading(false);
    }
  );
  return unsubscribe;
}, [roomId, navigate]);

// 5-minute Lobby Auto-Deletion Countdown
useEffect(() => {
  const participantsCount = Object.keys(room?.participants || {}).length;
  if (!room?.createdAt || participantsCount > 1) {
    if (participantsCount > 1) setTimeLeft(0);
    return;
  }

  const interval = setInterval(async () => {
    const createdAtMs = room.createdAt.toMillis ? room.createdAt.toMillis() : Date.now();
    const expiresAtMs = createdAtMs + 5 * 60 * 1000;
    const secLeft = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000));
    setTimeLeft(secLeft);

    if (secLeft <= 0) {
      clearInterval(interval);
      if (user && user.uid === room.creatorId && participantsCount === 1) {
        try {
          await deleteDoc(doc(db, 'rooms', roomId));
        } catch (err) {
          console.error('Failed to auto-delete expired room:', err);
        }
      }
      alert('Lobby expired. No opponent joined within 5 minutes.');
      navigate('/');
    }
  }, 1000);
  return () => clearInterval(interval);
}, [room?.createdAt, room?.participants, room?.creatorId, user, roomId, navigate]);

// Toggle Ready State in Firestore
const handleToggleReady = async () => {
  if (!room || !user) return;
  const roomRef = doc(db, 'rooms', roomId);
  const currentReady = room.participants[user.uid]?.ready || false;
  try {
    await updateDoc(roomRef, {
      [`participants.${user.uid}.ready`]: !currentReady
    });
  } catch (err) {
    alert('Error updating ready status: ' + err.message);
  }
};

// Start Match (Host Only)
const handleStartMatch = async () => {
  if (!room || !user || user.uid !== room.creatorId) return;
  const participantsList = Object.values(room.participants || {});
  const allReady = participantsList.length > 1 && participantsList.every(p => p.ready);
  if (!allReady) return;

  const roomRef = doc(db, 'rooms', roomId);
  try {
    await updateDoc(roomRef, {
      status: 'active',
      startedAt: serverTimestamp()
    });
  } catch (err) {
    alert('Error starting duel: ' + err.message);
  }
};

// Leave Lobby
const handleLeaveLobby = async () => {
  if (!room) { navigate('/'); return; }
  if (user && user.uid === room.creatorId && room.status === 'waiting') {
    try {
      await deleteDoc(doc(db, 'rooms', roomId));
    } catch (err) {
      console.error('Failed to delete room on creator exit:', err);
    }
    navigate('/');
  }
};

const handleGuestLeave = async () => {
  if (!room || !user || user.uid === room.creatorId) return;
  try {
    await updateDoc(doc(db, 'rooms', roomId), {
      [`participants.${user.uid}`]: deleteField(),
    });
  } catch (err) {
    console.error('Failed to leave lobby:', err);
  }
  navigate('/');
};
```

---

#### File: `Code_Duel_F/src/pages/PracticePage.jsx` (Application Logic)

**Purpose:** Standalone offline / practice environment. Allows browsing algorithmic questions, running code against sample test cases, running custom input, and submitting against hidden test cases.

```javascript
const navigate  = useNavigate();
const { user }  = useAuth();

const [shuffleCount, setShuffleCount] = useState(0);
const { problem, loading: problemLoading, error: problemError } = useProblem(undefined, false, shuffleCount);

const [lang, setLang]                 = useState(DEFAULT_LANGUAGE);
const [code, setCode]                 = useState(getStarterCode(DEFAULT_LANGUAGE, null));
const [consoleOpen, setConsoleOpen]   = useState(false);
const [consoleTab, setConsoleTab]     = useState('tests'); // 'tests' | 'submit'
const [isRunning, setIsRunning]       = useState(false);
const [runResults, setRunResults]     = useState(null);
const [runVerdict, setRunVerdict]     = useState(null);
const [runError, setRunError]         = useState(null);
const [compileError, setCompileError] = useState(null);
const [isSubmitting, setIsSubmitting] = useState(false);
const [submitResult, setSubmitResult] = useState(null);
const [submitError, setSubmitError]   = useState(null);

const COMPILER_URL = import.meta.env.VITE_COMPILER_URL || 'http://localhost:3005';

// Run against sample test cases
const handleRun = useCallback(async () => {
  if (!problem || isRunning) return;
  setIsRunning(true);
  setConsoleOpen(true);
  setConsoleTab('tests');
  setRunResults(null);
  setRunVerdict(null);
  setRunError(null);
  setCompileError(null);

  try {
    const idToken = user ? await user.getIdToken() : '';
    const res = await fetch(`${COMPILER_URL}/run`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ problemId: problem.id, code, language: lang }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `Server error ${res.status}`);

    if (data.verdict === 'Compile Error' || data.compileError) {
      setCompileError(data.compileError || 'Compilation failed.');
      setRunVerdict('Compile Error');
      setRunResults([]);
    } else {
      setRunResults(data.results ?? []);
      setRunVerdict(data.verdict);
    }
  } catch (err) {
    setRunError(err.message || 'Could not reach the compiler server.');
    setRunVerdict('Error');
  } finally {
    setIsRunning(false);
  }
}, [problem, code, user, COMPILER_URL, isRunning, lang]);

// Submit against hidden test cases
const handleSubmit = useCallback(async () => {
  if (!problem || isSubmitting || isRunning) return;
  setIsSubmitting(true);
  setConsoleOpen(true);
  setConsoleTab('submit');
  setSubmitResult(null);
  setSubmitError(null);

  try {
    const idToken = user ? await user.getIdToken() : '';
    const res = await fetch(`${COMPILER_URL}/submit`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ problemId: problem.id, code, language: lang }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `Server error ${res.status}`);
    setSubmitResult(data);
  } catch (err) {
    setSubmitError(err.message || 'Could not reach the compiler server.');
  } finally {
    setIsSubmitting(false);
  }
}, [problem, code, user, COMPILER_URL, isSubmitting, isRunning, lang]);
```

---

## 3. Backend (`Code_Duel_B`)

### 3.1 Server Entry Point

#### File: `Code_Duel_B/src/server.js`

**Purpose:** Node.js HTTP server entry point; binds Express app to `process.env.PORT || 4000`.

```javascript
const app = require("./app");
const http = require("http");

const PORT = process.env.PORT || 4000;
const server = http.createServer(app);

// Socket.io integration will be configured and attached here in later phases

server.listen(PORT, () => {
  console.log(`🚀 Server running in ${process.env.NODE_ENV || "development"} mode`);
  console.log(`🚀 Listening on port ${PORT}`);
  console.log(`🏥 Health check URL: http://localhost:${PORT}/health`);
});
```

---

### 3.2 Express App Configuration & Route Registration

#### File: `Code_Duel_B/src/app.js`

**Purpose:** Express application bootstrap. Configures CORS with production & localhost domains, request logging, `/health` and `/api/health` connectivity verification checks against Firestore, and router mounts.

```javascript
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const pkg = require("../package.json");

// Initializing Firebase Admin SDK early
const { db } = require("./config/firebase");

const app = express();

// Configure CORS
const configuredOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",")
  : [];
const corsOrigins = [
  "http://localhost:5173",
  "https://code-duel-f.vercel.app",
  "https://cod3duel.netlify.app",
  ...configuredOrigins
];

const corsOptions = {
  origin: corsOrigins,
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
};

// Handle OPTIONS preflight for all routes — cors() handles this automatically
app.use(cors(corsOptions));

// Body Parser
app.use(express.json());

// Basic Logger
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// Health check endpoint verifying Firebase connectivity
const buildHealthPayload = (status, extra = {}) => ({
  service: "Code_Duel_B",
  version: pkg.version,
  status,
  firebase: extra.firebase ?? "UNKNOWN",
  timestamp: new Date().toISOString(),
  ...extra,
});

app.get("/health", async (req, res) => {
  try {
    // Simple doc read to verify Firestore connectivity
    // (listCollections() requires elevated IAM and often fails with NOT_FOUND)
    await db.collection("problem_testcases").limit(1).get();
    res.status(200).json(buildHealthPayload("UP", { firebase: "CONNECTED" }));
  } catch (error) {
    console.error("Health check Firestore error:", error.message);
    res.status(500).json(
      buildHealthPayload("DOWN", {
        firebase: "ERROR",
        error: error.message,
      })
    );
  }
});

app.get("/api/health", async (req, res) => {
  res.redirect(307, "/health");
});

// ── API Routes ──
const problemsRouter     = require("./routes/problems");
const usersRouter        = require("./routes/users");
const submissionsRouter  = require("./routes/submissions");
const roomsRouter        = require("./routes/rooms");
const matchesRouter      = require("./routes/matches");

app.use("/api/problems",     problemsRouter);
app.use("/api/users",        usersRouter);
app.use("/api/submissions",  submissionsRouter);
app.use("/api/rooms",        roomsRouter);
app.use("/api/matches",      matchesRouter);

// Fallback Route
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

module.exports = app;
```

---

### 3.3 Firebase Admin Configuration

#### File: `Code_Duel_B/src/config/firebase.js`

**Purpose:** Firebase Admin SDK initialization singleton. Supports inline `FIREBASE_SERVICE_ACCOUNT_JSON` environment variable for cloud platforms as well as file path `FIREBASE_SERVICE_ACCOUNT_PATH`. Configures Firestore for the `'default'` database ID.

```javascript
const admin = require("firebase-admin");
const path = require("path");
const fs = require("fs");

let serviceAccount;

// Prefer inline JSON env var (required on Railway/Render/cloud platforms)
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    console.log("[Firebase Init]: Loaded credentials from FIREBASE_SERVICE_ACCOUNT_JSON env var");
  } catch (e) {
    console.error("[Firebase Init Error]: Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:", e.message);
    process.exit(1);
  }
} else {
  // Fall back to file path (used locally)
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "./firebase-service-account.json";
  const resolvedPath = path.resolve(process.cwd(), serviceAccountPath);

  if (!fs.existsSync(resolvedPath)) {
    console.error(`[Firebase Init Error]: Service account JSON not found at ${resolvedPath}`);
    process.exit(1);
  }

  try {
    serviceAccount = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
    console.log(`[Firebase Init]: Loaded credentials from file: ${resolvedPath}`);
  } catch (e) {
    console.error("[Firebase Init Error]: Failed to read service account file:", e.message);
    process.exit(1);
  }
}

try {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: serviceAccount.project_id,
  });
  console.log(`🔥 Firebase Admin SDK initialized for project: ${serviceAccount.project_id}`);
} catch (error) {
  console.error("❌ Failed to initialize Firebase Admin SDK:", error);
  process.exit(1);
}

const db = admin.firestore();
// Explicitly target the default database to avoid NOT_FOUND on multi-db projects
db.settings({ databaseId: 'default' });
const auth = admin.auth();

console.log("📦 Firestore connected to database: default");

module.exports = {
  admin,
  db,
  auth
};
```

---

### 3.4 Middlewares

#### File: `Code_Duel_B/src/middlewares/auth.js`

**Purpose:** Validates incoming Firebase ID tokens in the HTTP `Authorization: Bearer <token>` header using `admin.auth().verifyIdToken()`.

```javascript
const { auth } = require("../config/firebase");

async function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized", message: "Bearer token missing" });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decodedToken = await auth.verifyIdToken(token);
    req.user = decodedToken;
    next();
  } catch (error) {
    console.error("[Auth Middleware Error]:", error.message);
    return res.status(401).json({ error: "Unauthorized", message: "Invalid token" });
  }
}

module.exports = { authenticateToken };
```

#### File: `Code_Duel_B/src/middlewares/internalAuth.js`

**Purpose:** Protects inter-service communication endpoints (such as `/api/rooms/create-internal` and `/api/users/update-ratings-internal`) using a shared secret header `x-internal-secret`.

```javascript
/**
 * Middleware: verifies the x-internal-secret header.
 * Used to protect endpoints that are only called by internal services
 * (e.g. Realtime_Server), not by end-users.
 */
function internalAuth(req, res, next) {
  const secret = process.env.INTERNAL_SECRET || "super-secret-internal-key-change-in-prod";

  if (req.headers['x-internal-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized: invalid internal secret' });
  }

  next();
}

module.exports = { internalAuth };
```

---

### 3.5 Routes & Controllers

#### File: `Code_Duel_B/src/routes/problems.js`

**Purpose:** Problem metadata endpoints. Merges documents from `problems/{problemId}` and `problem_testcases/{problemId}`. Deliberately excludes hidden test cases from public output.

```javascript
const express = require("express");
const router = express.Router();
const { db } = require("../config/firebase");

/**
 * Shared helper — reads both Firestore collections and merges them.
 *
 * - problems/{problemId}          → metadata (title, difficulty, etc.)
 * - problem_testcases/{problemId} → sampleTestCases (hiddenTestCases excluded)
 *
 * If the problems doc is missing, we still return testcases + empty metadata
 * so the UI doesn't completely break while the problems collection is being
 * populated.
 *
 * Returns null only when NEITHER collection has a doc for this problemId.
 */
async function buildProblemResponse(problemId) {
  const [problemSnap, testcasesSnap] = await Promise.all([
    db.collection("problems").doc(problemId).get(),
    db.collection("problem_testcases").doc(problemId).get(),
  ]);

  // Neither doc exists — nothing to return
  if (!problemSnap.exists && !testcasesSnap.exists) {
    console.warn(`[buildProblemResponse] No data found for problemId: ${problemId}`);
    return null;
  }

  const problemData = problemSnap.exists ? problemSnap.data() : {};

  // Normalize sampleTestCases
  const rawCases = testcasesSnap.exists
    ? testcasesSnap.data().sampleTestCases ?? []
    : [];
  const sampleTestCases = rawCases.map((tc) => ({
    input: tc.input ?? "",
    output: tc.output ?? "",
    structuredInput: tc.structuredInput ?? tc.structured_input ?? null,
    explanation: tc.explanation ?? tc.explaination ?? "",
  }));

  // Normalize difficulty to Title Case ("easy" → "Easy")
  const rawDifficulty = problemData.difficulty ?? "Easy";
  const difficulty =
    rawDifficulty.charAt(0).toUpperCase() + rawDifficulty.slice(1).toLowerCase();

  if (!problemSnap.exists) {
    console.warn(`[buildProblemResponse] problems/${problemId} not found — returning testcases only`);
  }

  return {
    id: problemId,
    title: problemData.title ?? problemId,
    difficulty,                                    // already Title-Cased above
    rating: problemData.rating ?? 0,
    topic: problemData.topic ?? "",
    description: problemData.description ?? "",
    constraints: problemData.constraints ?? {},
    inputFormat: problemData.inputFormat ?? [],
    outputFormat: problemData.outputFormat ?? [],
    sampleTestCases,
  };
}

/**
 * GET /api/problems/all
 *
 * Returns a lightweight list of all problems (id, title, difficulty, topic, rating)
 * from the problems collection for the Practice page problem picker.
 */
router.get("/all", async (req, res) => {
  try {
    const snap = await db.collection("problems").get();
    if (snap.empty) {
      return res.status(200).json([]);
    }
    const problems = snap.docs.map((doc) => {
      const data = doc.data();
      const rawDifficulty = data.difficulty ?? "Easy";
      const difficulty =
        rawDifficulty.charAt(0).toUpperCase() + rawDifficulty.slice(1).toLowerCase();
      return {
        id: doc.id,
        title: data.title ?? doc.id,
        difficulty,
        topic: data.topic ?? "",
        rating: data.rating ?? 0,
      };
    });
    // Sort: Easy → Medium → Hard, then by title
    const diffOrder = { Easy: 0, Medium: 1, Hard: 2 };
    problems.sort((a, b) => {
      const dA = diffOrder[a.difficulty] ?? 99;
      const dB = diffOrder[b.difficulty] ?? 99;
      if (dA !== dB) return dA - dB;
      return a.title.localeCompare(b.title);
    });
    return res.status(200).json(problems);
  } catch (error) {
    console.error("[GET /api/problems/all] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * GET /api/problems/random
 *
 * Lists problem IDs from problem_testcases (the guaranteed-to-exist collection),
 * picks one at random, then fetches and merges full data.
 * hiddenTestCases are NEVER returned.
 */
router.get("/random", async (req, res) => {
  try {
    console.log("[/random] listing documents from problem_testcases...");
    const docRefs = await db.collection("problem_testcases").listDocuments();
    console.log("[/random] found", docRefs.length, "problem(s):", docRefs.map(r => r.id));

    if (docRefs.length === 0) {
      return res.status(404).json({ error: "No problems found in the database" });
    }

    const randomRef = docRefs[Math.floor(Math.random() * docRefs.length)];
    const randomId = randomRef.id;
    console.log("[/random] selected:", randomId);

    const problem = await buildProblemResponse(randomId);
    console.log("[/random] built response:", problem ? `✓ ${problem.id}` : "null");

    if (!problem) {
      return res.status(404).json({ error: "Problem data not found", problemId: randomId });
    }

    return res.status(200).json(problem);
  } catch (error) {
    console.error("[GET /api/problems/random] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * GET /api/problems/:problemId
 *
 * Reads from:
 *   - problems/{problemId}          → metadata, description, constraints, etc.
 *   - problem_testcases/{problemId} → sampleTestCases (public), hiddenTestCases (NOT returned)
 */
router.get("/:problemId", async (req, res) => {
  const { problemId } = req.params;

  try {
    const problem = await buildProblemResponse(problemId);

    if (!problem) {
      return res.status(404).json({ error: "Problem not found", problemId });
    }

    return res.status(200).json(problem);
  } catch (error) {
    console.error(`[GET /api/problems/${problemId}] Error:`, error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

module.exports = router;
```

#### File: `Code_Duel_B/src/routes/matches.js`

**Purpose:** Handles match completion notifications from clients, queries player current ELO ratings from Firestore, pushes an ELO update job to the Realtime Server's `/internal/match-result` endpoint, and returns match history filtered by player ID.

```javascript
const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { authenticateToken } = require("../middlewares/auth");

const REALTIME_URL    = process.env.REALTIME_SERVER_URL  || "http://localhost:3001";
const INTERNAL_SECRET = process.env.INTERNAL_SECRET      || "super-secret-internal-key-change-in-prod";

/**
 * Push a match-result job to the BullMQ queue via the Realtime Server's
 * internal HTTP endpoint.  This keeps BullMQ knowledge out of the backend.
 */
async function enqueueMatchResult(payload) {
  const res = await fetch(`${REALTIME_URL}/internal/match-result`, {
    method:  "POST",
    headers: {
      "Content-Type":     "application/json",
      "x-internal-secret": INTERNAL_SECRET,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Realtime server rejected match-result: ${res.status} ${text}`);
  }
  return res.json();
}

/**
 * POST /api/matches/complete
 *
 * Called by the frontend at the end of every match (public or private).
 * Fetches both players' current ELO ratings from Firestore, then pushes a
 * job to the BullMQ "match-results" queue so the ELO worker updates them
 * atomically.
 *
 * For ties, winnerId = loserId = 'tie' is NOT valid here — the caller
 * must pass both participant IDs separately.
 *
 * Requires Bearer ID token in Authorization header.
 *
 * Body: {
 *   matchId:   string,
 *   roomId:    string,
 *   winnerId:  string | null,   // null → isDraw = true
 *   loserId:   string | null,   // null → isDraw = true
 *   player1Id: string,          // always required
 *   player2Id: string,          // always required
 *   isDraw:    boolean,
 *   matchType: 'public' | 'private',
 * }
 *
 * Returns { success: true }
 */
router.post("/complete", authenticateToken, async (req, res) => {
  const {
    matchId,
    roomId,
    player1Id,
    player2Id,
    winnerId,
    loserId,
    isDraw    = false,
    matchType = "public",
  } = req.body;

  if (!matchId || !roomId || !player1Id || !player2Id) {
    return res.status(400).json({
      error: "matchId, roomId, player1Id, player2Id are required",
    });
  }
  if (!isDraw && (!winnerId || !loserId)) {
    return res.status(400).json({
      error: "winnerId and loserId are required unless isDraw is true",
    });
  }
  if (!["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  try {
    // Fetch both players' current ratings in parallel
    const [snap1, snap2] = await Promise.all([
      db.collection("users").doc(player1Id).get(),
      db.collection("users").doc(player2Id).get(),
    ]);

    if (!snap1.exists || !snap2.exists) {
      return res.status(404).json({ error: "One or both player profiles not found" });
    }

    const rating1 = snap1.data().rating ?? 1000;
    const rating2 = snap2.data().rating ?? 1000;

    let jobPayload;

    if (isDraw) {
      jobPayload = {
        roomId,
        matchId,
        isDraw:    true,
        matchType,
        winnerId:  player1Id,
        loserId:   player2Id,
        winnerRating: rating1,
        loserRating:  rating2,
      };
    } else {
      const winnerRating = winnerId === player1Id ? rating1 : rating2;
      const loserRating  = loserId  === player1Id ? rating1 : rating2;

      jobPayload = {
        roomId,
        matchId,
        isDraw:    false,
        matchType,
        winnerId,
        loserId,
        winnerRating,
        loserRating,
      };
    }

    // Fire-and-forget — if realtime server is unreachable, log it but still return 200
    // (the match document in Firestore is already written by DuelPage)
    enqueueMatchResult(jobPayload)
      .then(() => {
        console.log(
          `[POST /api/matches/complete] Enqueued ELO job — ` +
          `matchId=${matchId} isDraw=${isDraw} matchType=${matchType}`
        );
      })
      .catch((err) => {
        console.error("[POST /api/matches/complete] ELO enqueue failed (non-fatal):", err.message);
      });

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("[POST /api/matches/complete] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

/**
 * GET /api/matches?matchType=public|private&limit=<n>
 *
 * Returns the authenticated user's past matches (newest first).
 * Reads from the Firestore "matches" collection filtered by participantIds.
 */
router.get("/", authenticateToken, async (req, res) => {
  const uid = req.user.uid;
  const { matchType, limit: limitParam } = req.query;
  const limit = Math.min(parseInt(limitParam) || 20, 50);

  try {
    // Only filter by participantIds — avoids needing a composite Firestore index.
    // matchType filtering is done in-memory below.
    const snap = await db.collection("matches")
      .where("participantIds", "array-contains", uid)
      .get();

    let docs = snap.docs.map((d) => {
      const data = d.data();
      return {
        id:               d.id,
        matchType:        data.matchType || "private",
        problemId:        data.problemId,
        winnerId:         data.winnerId,
        participantIds:   data.participantIds,
        completionReason: data.completionReason,
        durationSeconds:  data.durationSeconds,
        ratingDelta:      data.ratingDelta || {},
        participants:     data.participants || [],
        startedAt:        data.startedAt?.toDate?.()?.toISOString()   ?? null,
        completedAt:      data.completedAt?.toDate?.()?.toISOString() ?? null,
      };
    });

    // In-memory matchType filter
    if (matchType && ["public", "private"].includes(matchType)) {
      docs = docs.filter((d) => d.matchType === matchType);
    }

    // Sort newest first
    docs.sort((a, b) => {
      if (!a.completedAt) return 1;
      if (!b.completedAt) return -1;
      return new Date(b.completedAt) - new Date(a.completedAt);
    });

    return res.status(200).json(docs.slice(0, limit));
  } catch (err) {
    console.error("[GET /api/matches] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
```

#### File: `Code_Duel_B/src/routes/rooms.js`

**Purpose:** Manages private duel rooms. Creates rooms with unique 6-character random alphanumeric room codes (`POST /create`), handles guests joining (`POST /join`), and provisions internal pre-ready rooms for the matchmaker service (`POST /create-internal`).

```javascript
const express = require("express");
const router = express.Router();
const { db } = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");

// Helper to generate a 6-character random mixed-case alphanumeric room code
function generateRoomCode() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

/**
 * POST /api/rooms/create
 * Creates a new private duel room with a random problem, unique roomCode, ready states, and "waiting" status.
 * Requires Authentication.
 */
router.post("/create", authenticateToken, async (req, res) => {
  const hostId = req.user.uid;
  if (!hostId) {
    return res.status(400).json({ error: "Host ID not found in token" });
  }

  try {
    // 1. Pick a random problem from the 'problems' collection
    const docRefs = await db.collection("problems").listDocuments();
    let problemId = "";

    if (docRefs.length > 0) {
      const randomRef = docRefs[Math.floor(Math.random() * docRefs.length)];
      problemId = randomRef.id;
    } else {
      // Fallback: list from problem_testcases in case 'problems' is empty
      const testcaseRefs = await db.collection("problem_testcases").listDocuments();
      if (testcaseRefs.length === 0) {
        return res.status(404).json({ error: "No problems found in the database" });
      }
      const randomRef = testcaseRefs[Math.floor(Math.random() * testcaseRefs.length)];
      problemId = randomRef.id;
    }

    console.log(`[POST /api/rooms/create] Selected random problem ID: ${problemId}`);

    // 2. Generate a unique roomCode
    let roomCode = "";
    let isUnique = false;
    let attempts = 0;

    while (!isUnique && attempts < 10) {
      roomCode = generateRoomCode();
      const querySnap = await db.collection("rooms")
        .where("roomCode", "==", roomCode)
        .limit(1)
        .get();

      if (querySnap.empty) {
        isUnique = true;
      }
      attempts++;
    }

    if (!isUnique) {
      console.error("[POST /api/rooms/create] Collision threshold exceeded generating unique roomCode");
      return res.status(500).json({ error: "Failed to generate a unique room code" });
    }

    // 3. Construct the room document with readiness properties
    const roomDoc = {
      roomCode,
      creatorId: hostId,
      problemId,
      status: "waiting",
      matchId: null,        // populated when match completes
      startedAt: null,
      completedAt: null,
      createdAt: FieldValue.serverTimestamp(),
      participants: {
        [hostId]: {
          userId: hostId,
          ready: false,
          score: 0,
          testCasesPassed: 0,
          progress: 0,
          solved: false,
          bestCode: ""
        }
      }
    };

    const docRef = await db.collection("rooms").add(roomDoc);
    console.log(`[POST /api/rooms/create] Created room document ${docRef.id} with code ${roomCode}`);

    return res.status(201).json({
      roomId: docRef.id,
      roomCode
    });
  } catch (error) {
    console.error("[POST /api/rooms/create] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * POST /api/rooms/join
 * Joins an existing waiting duel room using the 6-character roomCode.
 * Requires Authentication.
 */
router.post("/join", authenticateToken, async (req, res) => {
  const { roomCode } = req.body;
  const guestId = req.user.uid;

  if (!roomCode) {
    return res.status(400).json({ error: "Room code is required" });
  }

  try {
    // 1. Query Firestore for room with roomCode and status "waiting"
    const querySnap = await db.collection("rooms")
      .where("roomCode", "==", roomCode)
      .where("status", "==", "waiting")
      .limit(1)
      .get();

    if (querySnap.empty) {
      // Check if room exists but status is already active/completed
      const codeOnlySnap = await db.collection("rooms")
        .where("roomCode", "==", roomCode)
        .limit(1)
        .get();

      if (codeOnlySnap.empty) {
        return res.status(404).json({ error: "Room not found" });
      } else {
        const existingRoom = codeOnlySnap.docs[0].data();
        if (existingRoom.creatorId === guestId) {
          return res.status(200).json({
            roomId: codeOnlySnap.docs[0].id,
            roomCode
          });
        }
        return res.status(400).json({ error: `Room is already ${existingRoom.status}` });
      }
    }

    const roomDoc = querySnap.docs[0];
    const roomData = roomDoc.data();

    // 2. Check if already in participants list
    if (roomData.participants && roomData.participants[guestId]) {
      return res.status(200).json({
        roomId: roomDoc.id,
        roomCode
      });
    }

    // 3. Update room document in Firestore
    await roomDoc.ref.update({
      [`participants.${guestId}`]: {
        userId: guestId,
        ready: false,
        score: 0,
        testCasesPassed: 0,
        progress: 0,
        solved: false,
        bestCode: ""
      }
    });

    console.log(`[POST /api/rooms/join] Guest ${guestId} joined room ${roomDoc.id} (code ${roomCode})`);

    return res.status(200).json({
      roomId: roomDoc.id,
      roomCode
    });
  } catch (error) {
    console.error("[POST /api/rooms/join] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

const { internalAuth } = require("../middlewares/internalAuth");

/**
 * POST /api/rooms/create-internal
 *
 * Internal-only endpoint called by the Realtime Server when a matchmaker
 * pair is found. Creates a room pre-populated with both players and sets
 * status to "active" so they jump straight into the duel.
 *
 * Protected by x-internal-secret header (no Firebase Auth).
 *
 * Body:   { player1Id, player2Id }
 * Returns { roomId }
 */
router.post("/create-internal", internalAuth, async (req, res) => {
  const { player1Id, player2Id } = req.body;

  if (!player1Id || !player2Id) {
    return res.status(400).json({ error: "player1Id and player2Id are required" });
  }

  try {
    // 1. Pick a random problem (same logic as /create)
    const docRefs = await db.collection("problems").listDocuments();
    let problemId = "";

    if (docRefs.length > 0) {
      problemId = docRefs[Math.floor(Math.random() * docRefs.length)].id;
    } else {
      const testcaseRefs = await db.collection("problem_testcases").listDocuments();
      if (testcaseRefs.length === 0) {
        return res.status(404).json({ error: "No problems found in the database" });
      }
      problemId = testcaseRefs[Math.floor(Math.random() * testcaseRefs.length)].id;
    }

    // 2. Generate a unique roomCode (same logic as /create)
    let roomCode = "";
    let isUnique = false;
    let attempts = 0;

    while (!isUnique && attempts < 10) {
      roomCode = generateRoomCode();
      const querySnap = await db.collection("rooms")
        .where("roomCode", "==", roomCode)
        .limit(1)
        .get();
      if (querySnap.empty) isUnique = true;
      attempts++;
    }

    if (!isUnique) {
      return res.status(500).json({ error: "Failed to generate a unique room code" });
    }

    // 3. Build participant stubs for both players
    const participantStub = (uid) => ({
      userId: uid,
      ready: true,          // matched players are implicitly ready
      score: 0,
      testCasesPassed: 0,
      progress: 0,
      solved: false,
      bestCode: "",
    });

    const roomDoc = {
      roomCode,
      creatorId: player1Id,   // player1 is the nominal host
      problemId,
      status: "active",       // skips "waiting" — match already confirmed
      matchId: null,
      startedAt: FieldValue.serverTimestamp(),
      completedAt: null,
      createdAt: FieldValue.serverTimestamp(),
      participants: {
        [player1Id]: participantStub(player1Id),
        [player2Id]: participantStub(player2Id),
      },
    };

    const docRef = await db.collection("rooms").add(roomDoc);

    console.log(
      `[POST /api/rooms/create-internal] Created room ${docRef.id} ` +
      `(${roomCode}) for ${player1Id} vs ${player2Id} — problem: ${problemId}`
    );

    return res.status(201).json({ roomId: docRef.id });
  } catch (error) {
    console.error("[POST /api/rooms/create-internal] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

module.exports = router;
```

#### File: `Code_Duel_B/src/routes/submissions.js`

**Purpose:** Subcollection helper and endpoints for storing and querying user submissions (`users/{uid}/publicSubmissions` and `users/{uid}/privateSubmissions`).

```javascript
const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");

/**
 * Subcollection helper.
 *
 * Submissions are stored at:
 *   users/{uid}/privateSubmissions/{submissionId}
 *   users/{uid}/publicSubmissions/{submissionId}
 *
 * Each document contains:
 *   { userId, problemId, matchId, matchType, code, language,
 *     verdict, passed, total, submitCount, submittedAt }
 */
function submissionsColl(uid, matchType) {
  const subColl = matchType === "private" ? "privateSubmissions" : "publicSubmissions";
  return db.collection("users").doc(uid).collection(subColl);
}

/**
 * GET /api/submissions?matchType=public|private&limit=<n>
 *
 * Returns the authenticated user's submissions for the given matchType,
 * newest first. Defaults to public if matchType is not provided.
 *
 * Expects Bearer ID token in Authorization header.
 */
router.get("/", authenticateToken, async (req, res) => {
  const userId = req.user.uid;
  const { limit: limitParam, matchType } = req.query;
  const limit = Math.min(parseInt(limitParam) || 50, 100);

  if (matchType && !["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  function mapDoc(d, fallbackType) {
    const data = d.data();
    return {
      id:          d.id,
      userId:      data.userId,
      problemId:   data.problemId,
      matchId:     data.matchId   || null,
      matchType:   data.matchType || fallbackType,
      code:        data.code      || null,
      language:    data.language  || null,
      verdict:     data.verdict,
      passed:      data.passed,
      total:       data.total,
      submitCount: data.submitCount || 1,
      submittedAt: data.submittedAt?.toDate?.()?.toISOString() ?? null,
    };
  }

  try {
    let docs;

    if (matchType) {
      // Specific type requested
      const snap = await submissionsColl(userId, matchType).get();
      docs = snap.docs.map((d) => mapDoc(d, matchType));
    } else {
      // Return both public + private combined
      const [pubSnap, privSnap] = await Promise.all([
        submissionsColl(userId, "public").get(),
        submissionsColl(userId, "private").get(),
      ]);
      docs = [
        ...pubSnap.docs.map((d) => mapDoc(d, "public")),
        ...privSnap.docs.map((d) => mapDoc(d, "private")),
      ];
    }

    // Sort newest first
    docs.sort((a, b) => {
      if (!a.submittedAt) return 1;
      if (!b.submittedAt) return -1;
      return new Date(b.submittedAt) - new Date(a.submittedAt);
    });

    return res.status(200).json(docs.slice(0, limit));
  } catch (err) {
    console.error("[GET /api/submissions] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

/**
 * POST /api/submissions
 *
 * Write a submission record to the appropriate user subcollection.
 * Called by the Compiler Server (or frontend) after a submission is graded.
 *
 * Body: {
 *   userId, problemId, matchId?, matchType, code, language,
 *   verdict, passed, total, submitCount
 * }
 *
 * Expects Bearer ID token in Authorization header.
 */
router.post("/", authenticateToken, async (req, res) => {
  const uid = req.user.uid;
  const {
    problemId,
    matchId   = null,
    matchType = "public",
    code      = "",
    language  = "",
    verdict,
    passed,
    total,
    submitCount = 1,
  } = req.body;

  if (!problemId || verdict === undefined || passed === undefined || total === undefined) {
    return res.status(400).json({
      error: "problemId, verdict, passed, total are required",
    });
  }

  if (!["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  try {
    const docRef = await submissionsColl(uid, matchType).add({
      userId:      uid,
      problemId,
      matchId,
      matchType,
      code,
      language,
      verdict,
      passed,
      total,
      submitCount,
      submittedAt: FieldValue.serverTimestamp(),
    });

    console.log(`[POST /api/submissions] Saved submission ${docRef.id} for user ${uid} (${matchType})`);
    return res.status(201).json({ id: docRef.id });
  } catch (err) {
    console.error("[POST /api/submissions] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
```

#### File: `Code_Duel_B/src/routes/users.js`

**Purpose:** Comprehensive user profile, stats, leaderboard, and social relationship manager. Handles account initialization (`POST /init`), username uniqueness verification (`GET /check-username/:username`), username resolution (`GET /by-username/:username`), profile editing (`PATCH /profile`), leaderboard ranking (`GET /leaderboard`), friends list & friend request cycle (`GET /friends`, `POST /friends/request`, `GET /friends/pending`, `POST /friends/accept`, `POST /friends/decline`, `POST /friends/remove`), profile lookup (`GET /:uid`), and internal atomic ELO batch updates (`POST /update-ratings-internal`).

```javascript
const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");

/**
 * POST /api/users/init
 *
 * Called by the frontend immediately after Firebase Auth sign-in.
 * Creates the user document only if it doesn't already exist,
 * so repeat logins never overwrite the rating or stats.
 *
 * Expects Bearer ID token in Authorization header.
 * Body: { displayName, photoURL }
 */
router.post("/init", authenticateToken, async (req, res) => {
    const { uid, email } = req.user;
    const { displayName, photoURL, username: rawUsername } = req.body;

    if (!uid || !email) {
        return res.status(400).json({ error: "uid and email are required in token" });
    }

    // Generate a username from displayName/email if not supplied
    function generateUsername(base) {
        return (base || email.split("@")[0])
            .toLowerCase()
            .replace(/[^a-z0-9_]/g, '_')
            .replace(/__+/g, '_')
            .slice(0, 20);
    }

    try {
        const ref  = db.collection("users").doc(uid);
        const snap = await ref.get();

        if (snap.exists) {
            const existing = snap.data();
            // Backfill username for old accounts that don't have one
            if (!existing.username) {
                const autoUsername = generateUsername(existing.displayName || existing.email);
                // Best-effort backfill (no uniqueness check for migration)
                await ref.update({ username: autoUsername }).catch(() => {});
            }
            return res.status(200).json({ created: false, user: existing });
        }

        // Determine final username, ensure uniqueness
        let username = rawUsername
            ? rawUsername.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 20)
            : generateUsername(displayName || email.split("@")[0]);

        // Check uniqueness
        const usernameSnap = await db.collection("users").where("username", "==", username).limit(1).get();
        if (!usernameSnap.empty) {
            if (rawUsername) {
                // User explicitly chose this username — reject so they can pick another
                return res.status(409).json({ error: "Username already taken. Please choose a different one." });
            }
            // Auto-generated username — append a suffix to avoid blocking sign-in
            username = `${username.slice(0, 16)}_${Math.random().toString(36).slice(2, 6)}`;
        }

        const newUser = {
            uid,
            displayName: displayName || email.split("@")[0],
            username,
            email,
            photoURL:    photoURL || null,
            createdAt:   FieldValue.serverTimestamp(),
            rating:      1000,

            // ── Public match stats ──
            matchesPlayedPublic: 0,
            matchesWonPublic:    0,
            matchesLostPublic:   0,
            matchesTiedPublic:   0,

            // ── Private match stats ──
            matchesPlayedPrivate: 0,
            matchesWonPrivate:    0,
            matchesLostPrivate:   0,
            matchesTiedPrivate:   0,
        };

        await ref.set(newUser);
        console.log(`[users/init] Created user document for ${uid} (username: ${username})`);

        return res.status(201).json({ created: true, user: newUser });
    } catch (err) {
        console.error("[POST /api/users/init] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/check-username/:username
 * Public endpoint — returns { available: true/false }.
 * Used by the signup form to validate before creating the Firebase account.
 */
router.get("/check-username/:username", async (req, res) => {
    const { username } = req.params;
    const clean = username.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!clean || clean.length < 3 || clean.length > 20) {
        return res.status(400).json({ available: false, error: "Invalid username format" });
    }
    try {
        const snap = await db.collection("users").where("username", "==", clean).limit(1).get();
        return res.status(200).json({ available: snap.empty });
    } catch (err) {
        console.error(`[GET /api/users/check-username/${username}] Error:`, err.message);
        return res.status(500).json({ error: "Internal server error" });
    }
});


/**
 * GET /api/users/by-username/:username
 * Resolves a username string to the full user profile.
 */
router.get("/by-username/:username", async (req, res) => {
    const { username } = req.params;
    try {
        const snap = await db.collection("users")
            .where("username", "==", username.toLowerCase())
            .limit(1)
            .get();
        if (snap.empty) return res.status(404).json({ error: "User not found" });
        return res.status(200).json(snap.docs[0].data());
    } catch (err) {
        console.error(`[GET /api/users/by-username/${username}] Error:`, err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * PATCH /api/users/profile
 *
 * Lets the authenticated user update their own displayName and/or username.
 * Body: { displayName?, username? }
 */
router.patch("/profile", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { displayName, username: rawUsername } = req.body;

    if (displayName === undefined && rawUsername === undefined) {
        return res.status(400).json({ error: "Provide displayName and/or username to update" });
    }

    const updates = {};

    if (displayName !== undefined) {
        const name = displayName.trim();
        if (!name || name.length > 50) {
            return res.status(400).json({ error: "Display name must be 1–50 characters" });
        }
        updates.displayName = name;
    }

    if (rawUsername !== undefined) {
        const username = rawUsername.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
        if (!username || username.length < 3) {
            return res.status(400).json({ error: "Username must be 3–20 chars (a-z, 0-9, _)" });
        }
        const mySnap = await db.collection("users").doc(uid).get();
        const currentUsername = mySnap.exists ? mySnap.data().username : null;

        if (username !== currentUsername) {
            const taken = await db.collection("users").where("username", "==", username).limit(1).get();
            if (!taken.empty) {
                return res.status(409).json({ error: "Username already taken. Please choose a different one." });
            }
        }
        updates.username = username;
    }

    try {
        await db.collection("users").doc(uid).update(updates);
        console.log(`[PATCH /api/users/profile] uid=${uid} updated:`, Object.keys(updates).join(', '));
        return res.status(200).json({ success: true, updated: updates });
    } catch (err) {
        console.error("[PATCH /api/users/profile] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/leaderboard
 * Returns top 20 users sorted by ELO rating descending.
 */
router.get("/leaderboard", async (req, res) => {
    try {
        const snap = await db.collection("users")
            .orderBy("rating", "desc")
            .limit(20)
            .get();
        
        const leaderboard = snap.docs.map((doc, idx) => {
            const data = doc.data();
            return {
                rank: idx + 1,
                uid: doc.id,
                displayName: data.displayName || data.email?.split("@")[0] || "Anonymous",
                username: data.username || null,
                rating: data.rating ?? 1000,
                photoURL: data.photoURL || null,
                matchesWonPublic: data.matchesWonPublic ?? 0,
                matchesPlayedPublic: data.matchesPlayedPublic ?? 0,
            };
        });
        return res.status(200).json(leaderboard);
    } catch (err) {
        console.error("[GET /api/users/leaderboard] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/friends
 * Returns authenticated user's mutual friends list.
 */
router.get("/friends", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    try {
        const userSnap = await db.collection("users").doc(uid).get();
        if (!userSnap.exists) {
            return res.status(404).json({ error: "User not found" });
        }
        const userData = userSnap.data();
        const friendUids = userData.friends || [];
        
        if (friendUids.length === 0) {
            return res.status(200).json([]);
        }

        // Fetch all friend profiles in parallel
        const docRefs = friendUids.map(fId => db.collection("users").doc(fId));
        const snaps = await db.getAll(...docRefs);
        
        const friendsList = snaps
            .filter(snap => snap.exists)
            .map(snap => {
                const data = snap.data();
                return {
                    uid: snap.id,
                    displayName: data.displayName || data.email?.split("@")[0] || "Anonymous",
                    rating: data.rating ?? 1000,
                    photoURL: data.photoURL || null,
                };
            });
        return res.status(200).json(friendsList);
    } catch (err) {
        console.error("[GET /api/users/friends] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/request
 * Sends a friend request (stored in the target's pendingRequests array).
 * Body: { email }
 */
router.post("/friends/request", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { email } = req.body;

    if (!email) return res.status(400).json({ error: "Email is required" });
    if (email.toLowerCase() === req.user.email.toLowerCase())
        return res.status(400).json({ error: "You cannot send a request to yourself" });

    try {
        const querySnap = await db.collection("users")
            .where("email", "==", email.trim().toLowerCase())
            .limit(1).get();

        if (querySnap.empty)
            return res.status(404).json({ error: "No user found with that email" });

        const targetDoc = querySnap.docs[0];
        const targetId  = targetDoc.id;
        const targetData = targetDoc.data();

        const mySnap = await db.collection("users").doc(uid).get();
        const myData = mySnap.data();

        if ((myData.friends || []).includes(targetId))
            return res.status(400).json({ error: "Already friends" });

        if ((targetData.pendingRequests || []).some(r => r.fromUid === uid))
            return res.status(400).json({ error: "Friend request already sent" });

        await targetDoc.ref.update({
            pendingRequests: FieldValue.arrayUnion({
                fromUid:       uid,
                fromName:      myData.displayName || req.user.email.split("@")[0],
                fromEmail:     req.user.email,
                fromPhotoURL:  myData.photoURL || null,
                fromRating:    myData.rating ?? 1000,
                sentAt:        Date.now(),
            })
        });

        return res.status(200).json({ success: true, message: "Friend request sent" });
    } catch (err) {
        console.error("[POST /api/users/friends/request] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/friends/pending
 * Returns the list of inbound pending friend requests for the auth'd user.
 */
router.get("/friends/pending", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    try {
        const snap = await db.collection("users").doc(uid).get();
        if (!snap.exists) return res.status(404).json({ error: "User not found" });
        const pending = snap.data().pendingRequests || [];
        return res.status(200).json(pending);
    } catch (err) {
        console.error("[GET /api/users/friends/pending] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/accept
 * Accepts a pending friend request.
 * Body: { fromUid }
 */
router.post("/friends/accept", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { fromUid } = req.body;
    if (!fromUid) return res.status(400).json({ error: "fromUid is required" });

    try {
        const myRef     = db.collection("users").doc(uid);
        const fromRef   = db.collection("users").doc(fromUid);
        const mySnap    = await myRef.get();
        if (!mySnap.exists) return res.status(404).json({ error: "User not found" });

        const pending = mySnap.data().pendingRequests || [];
        const request = pending.find(r => r.fromUid === fromUid);
        if (!request) return res.status(404).json({ error: "Request not found" });

        const batch = db.batch();
        // Remove from pending, add to mutual friends
        batch.update(myRef,  {
            pendingRequests: FieldValue.arrayRemove(request),
            friends:         FieldValue.arrayUnion(fromUid),
        });
        batch.update(fromRef, {
            friends: FieldValue.arrayUnion(uid),
        });
        await batch.commit();

        return res.status(200).json({ success: true });
    } catch (err) {
        console.error("[POST /api/users/friends/accept] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/decline
 * Declines / removes a pending friend request.
 * Body: { fromUid }
 */
router.post("/friends/decline", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { fromUid } = req.body;
    if (!fromUid) return res.status(400).json({ error: "fromUid is required" });

    try {
        const myRef  = db.collection("users").doc(uid);
        const mySnap = await myRef.get();
        if (!mySnap.exists) return res.status(404).json({ error: "User not found" });

        const pending = mySnap.data().pendingRequests || [];
        const request = pending.find(r => r.fromUid === fromUid);
        if (!request) return res.status(404).json({ error: "Request not found" });

        await myRef.update({ pendingRequests: FieldValue.arrayRemove(request) });
        return res.status(200).json({ success: true });
    } catch (err) {
        console.error("[POST /api/users/friends/decline] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/add
 * Legacy direct-add (kept for backward compat — now just calls request flow).
 * Adds a mutual friend by searching for their email.
 */
router.post("/friends/add", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { email } = req.body;

    if (!email) return res.status(400).json({ error: "Email is required" });
    if (email.toLowerCase() === req.user.email.toLowerCase())
        return res.status(400).json({ error: "You cannot add yourself as a friend" });

    try {
        const querySnap = await db.collection("users")
            .where("email", "==", email.trim().toLowerCase())
            .limit(1).get();

        if (querySnap.empty)
            return res.status(404).json({ error: "User with this email not found" });

        const friendDoc = querySnap.docs[0];
        const friendId  = friendDoc.id;
        const userRef   = db.collection("users").doc(uid);
        const userSnap  = await userRef.get();
        const friends   = userSnap.data().friends || [];

        if (friends.includes(friendId))
            return res.status(400).json({ error: "User is already in your friend list" });

        const batch = db.batch();
        batch.update(userRef,        { friends: FieldValue.arrayUnion(friendId) });
        batch.update(friendDoc.ref,  { friends: FieldValue.arrayUnion(uid) });
        await batch.commit();

        return res.status(200).json({
            success: true,
            friend: {
                uid:         friendId,
                displayName: friendDoc.data().displayName || email.split("@")[0],
                rating:      friendDoc.data().rating ?? 1000,
                photoURL:    friendDoc.data().photoURL || null,
            }
        });
    } catch (err) {
        console.error("[POST /api/users/friends/add] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/remove
 * Removes a mutual friend.
 */
router.post("/friends/remove", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { friendId } = req.body;

    if (!friendId) {
        return res.status(400).json({ error: "Friend ID is required" });
    }

    try {
        const userRef = db.collection("users").doc(uid);
        const friendRef = db.collection("users").doc(friendId);

        const batch = db.batch();
        batch.update(userRef, {
            friends: FieldValue.arrayRemove(friendId)
        });
        batch.update(friendRef, {
            friends: FieldValue.arrayRemove(uid)
        });
        await batch.commit();

        return res.status(200).json({ success: true });
    } catch (err) {
        console.error("[POST /api/users/friends/remove] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/:uid
 * Returns the user's profile document.
 * Also accepts a username string as the :uid param (fallback query).
 */
router.get("/:uid", async (req, res) => {
    const { uid } = req.params;
    try {
        // Try direct UID lookup first
        const snap = await db.collection("users").doc(uid).get();
        if (snap.exists) {
            return res.status(200).json(snap.data());
        }
        // Fallback: treat param as username
        const usnap = await db.collection("users")
            .where("username", "==", uid.toLowerCase())
            .limit(1)
            .get();
        if (!usnap.empty) {
            return res.status(200).json(usnap.docs[0].data());
        }
        return res.status(404).json({ error: "User not found" });
    } catch (err) {
        console.error(`[GET /api/users/${uid}] Error:`, err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

const { internalAuth } = require("../middlewares/internalAuth");

/**
 * POST /api/users/update-ratings-internal
 *
 * Internal-only endpoint called by the ELO worker after a match completes.
 * Atomically updates both players' ratings and match stats in Firestore.
 *
 * Protected by x-internal-secret header (no Firebase Auth).
 *
 * Body: {
 *   roomId, winnerId, loserId,
 *   newWinnerRating, newLoserRating,
 *   winnerDelta, loserDelta,
 *   matchType: 'public' | 'private',
 *   isDraw: boolean,
 * }
 * Returns { success: true }
 */
router.post("/update-ratings-internal", internalAuth, async (req, res) => {
  const {
    winnerId,
    loserId,
    newWinnerRating,
    newLoserRating,
    winnerDelta,
    loserDelta,
    roomId,
    matchType = "public",
    isDraw    = false,
  } = req.body;

  // For a draw, winnerId and loserId represent both participants
  if (!winnerId || !loserId || newWinnerRating == null || newLoserRating == null) {
    return res.status(400).json({
      error: "winnerId, loserId, newWinnerRating, newLoserRating are required",
    });
  }

  const isPublic  = matchType === "public";
  const winnerRef = db.collection("users").doc(winnerId);
  const loserRef  = db.collection("users").doc(loserId);

  try {
    const batch = db.batch();

    if (isDraw) {
      // Tie: both players' ratings unchanged, increment tied counter for both
      const tiedField   = isPublic ? "matchesTiedPublic"   : "matchesTiedPrivate";
      const playedField = isPublic ? "matchesPlayedPublic"  : "matchesPlayedPrivate";

      batch.update(winnerRef, {
        [playedField]:   FieldValue.increment(1),
        [tiedField]:     FieldValue.increment(1),
        lastMatchAt:     FieldValue.serverTimestamp(),
      });
      batch.update(loserRef, {
        [playedField]:   FieldValue.increment(1),
        [tiedField]:     FieldValue.increment(1),
        lastMatchAt:     FieldValue.serverTimestamp(),
      });
    } else {
      // Win/Loss: update per-mode counters; only update ELO rating for PUBLIC matches
      const winnerPlayedField = isPublic ? "matchesPlayedPublic"  : "matchesPlayedPrivate";
      const winnerWonField    = isPublic ? "matchesWonPublic"     : "matchesWonPrivate";
      const loserPlayedField  = isPublic ? "matchesPlayedPublic"  : "matchesPlayedPrivate";
      const loserLostField    = isPublic ? "matchesLostPublic"    : "matchesLostPrivate";

      // Build winner update — rating only changes for public matches
      const winnerUpdate = {
        [winnerPlayedField]: FieldValue.increment(1),
        [winnerWonField]:    FieldValue.increment(1),
        lastMatchAt:         FieldValue.serverTimestamp(),
      };
      if (isPublic) winnerUpdate.rating = newWinnerRating;

      // Build loser update — rating only changes for public matches
      const loserUpdate = {
        [loserPlayedField]:  FieldValue.increment(1),
        [loserLostField]:    FieldValue.increment(1),
        lastMatchAt:         FieldValue.serverTimestamp(),
      };
      if (isPublic) loserUpdate.rating = newLoserRating;

      batch.update(winnerRef, winnerUpdate);
      batch.update(loserRef,  loserUpdate);
    }

    await batch.commit();

    console.log(
      `[POST /api/users/update-ratings-internal] roomId=${roomId} matchType=${matchType} isDraw=${isDraw} — ` +
      (isDraw
        ? `tie between ${winnerId} and ${loserId}`
        : `${winnerId}: +${winnerDelta} → ${newWinnerRating} | ${loserId}: ${loserDelta} → ${newLoserRating}`)
    );

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("[POST /api/users/update-ratings-internal] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
```

---

## 4. Real-Time Server (`Realtime_Server`)

### 4.1 Redis Connection Client

#### File: `Realtime_Server/redis/client.js`

**Purpose:** Configures and exports an `ioredis` singleton instance connecting to `process.env.REDIS_URL || 'redis://localhost:6379'`. Enables TLS when encountering `rediss://` protocol URLs (e.g., Upstash Redis) and implements exponential reconnection backoff.

```javascript
const Redis = require('ioredis');
require('dotenv').config();

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

// Upstash (and any rediss:// endpoint) requires TLS
const tlsOptions = redisUrl.startsWith('rediss://') ? { tls: {} } : {};

const client = new Redis(redisUrl, {
  retryStrategy(times) {
    const delay = Math.min(times * 100, 3000);
    return delay;
  },
  maxRetriesPerRequest: null,
  ...tlsOptions,
});

client.on('connect', () => {
  console.log('Redis connected');
});

client.on('error', (err) => {
  console.error('Redis error:', err.message);
});

client.on('reconnecting', () => {
  console.warn('Redis reconnecting...');
});

module.exports = client;
```

---

### 4.2 Server Entry Point & Lifecycle Management

#### File: `Realtime_Server/src/index.js`

**Purpose:** Realtime server entry point. Sets up Express HTTP server and Socket.IO server with CORS, health check endpoint (`/health`), protected internal endpoint for queuing match results (`POST /internal/match-result`), kicks off background matchmaker loop and BullMQ workers, and wires up graceful shutdown handling for `SIGTERM` and `SIGINT`.

```javascript
require('dotenv').config();
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const redisClient = require('../redis/client');
const { registerSocketHandlers } = require('./socket');
const { startMatchmaker, stopMatchmaker } = require('./matchmaker');
const { startResultWorker } = require('./queue/resultWorker');
const { eloWorker }         = require('./queue/eloWorker');

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3001;

const configuredOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",")
  : [];
const corsOrigins = [
  "http://localhost:5173",
  "http://localhost:3000",
  "https://code-duel-f.vercel.app",
  "https://cod3duel.netlify.app",
  ...configuredOrigins
];

const corsOptions = {
  origin: corsOrigins,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};

const io = new Server(server, {
  cors: corsOptions,
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', async (_req, res) => {
  const health = {
    status: 'UP',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
    services: {},
  };

  // Redis ping
  try {
    const pong = await redisClient.ping();
    health.services.redis = pong === 'PONG' ? 'CONNECTED' : 'DEGRADED';
  } catch (err) {
    health.services.redis = 'ERROR';
    health.status = 'DEGRADED';
  }

  const statusCode = health.status === 'UP' ? 200 : 503;
  res.status(statusCode).json(health);
});

// ── Socket.IO ─────────────────────────────────────────────────────────────────
registerSocketHandlers(io);

// ── Internal HTTP endpoints ────────────────────────────────────────────────────
app.use(require('express').json());

const INTERNAL_SECRET = process.env.INTERNAL_SECRET || '';

function internalAuth(req, res, next) {
  if (req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

/**
 * POST /internal/match-result
 *
 * Called by the backend (Code_Duel_B /api/matches/complete) to enqueue
 * a BullMQ ELO-update job after a match completes.
 *
 * Body: { roomId, matchId, isDraw, matchType, winnerId, loserId, winnerRating, loserRating }
 */
const { addMatchResultJob } = require('./queue/producer');

app.post('/internal/match-result', internalAuth, async (req, res) => {
  const {
    roomId, matchId, isDraw = false, matchType = 'public',
    winnerId, loserId, winnerRating, loserRating,
  } = req.body;

  if (!roomId || !winnerId || !loserId || winnerRating == null || loserRating == null) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    await addMatchResultJob({ roomId, matchId, isDraw, matchType, winnerId, loserId, winnerRating, loserRating });
    console.log(`[internal/match-result] Enqueued ELO job for roomId=${roomId} isDraw=${isDraw}`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('[internal/match-result] Error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});


// ── Boot ──────────────────────────────────────────────────────────────────────
async function start() {
  const matchmakerHandle = startMatchmaker(io);
  const resultWorker     = startResultWorker(io);
  // eloWorker auto-starts on require; grab reference for clean shutdown
  const _eloWorker       = eloWorker;

  server.listen(PORT, () => {
    console.log(`Realtime server listening on port ${PORT}`);
  });

  // ── Graceful shutdown ────────────────────────────────────────────────────
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;   // prevent double-invoke from --watch
    shuttingDown = true;

    console.log(`\n[server] ${signal} received — shutting down gracefully`);

    // Hard kill-switch: if clean shutdown takes > 5s, force exit.
    // This prevents hanging forever when BullMQ blocking connections
    // or lingering Socket.IO connections stall the event loop.
    const forceExit = setTimeout(() => {
      console.error('[server] force exit after 5s timeout');
      process.exit(1);
    }, 5000);
    forceExit.unref(); // don't let this timeout keep the process alive on its own

    // 1. Stop matchmaker loop
    stopMatchmaker();

    // 2. Disconnect all Socket.IO clients — this unblocks server.close()
    await io.close();

    // 3. Close BullMQ workers (releases blocking Redis connections)
    await Promise.allSettled([
      resultWorker.close(),
      _eloWorker.close(),
    ]);

    // 4. Stop accepting HTTP connections and wait for in-flight requests
    server.close(async () => {
      // 5. Disconnect shared ioredis client
      await redisClient.quit().catch(() => {});
      console.log('[server] clean exit');
      clearTimeout(forceExit);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

start();
```

---

### 4.3 ELO Calculation

#### File: `Realtime_Server/src/elo/index.js`

**Purpose:** Implements standard ELO rating calculation formula with logistic expected score and a default K-factor of 32. Loser rating is floored at 0.

```javascript
/**
 * Standard ELO rating calculation.
 *
 * Expected score formula:  E = 1 / (1 + 10^((opponentRating - playerRating) / 400))
 * New rating formula:      R' = R + K * (actual - expected)
 *
 * @param {number} winnerRating  - current ELO of the winner
 * @param {number} loserRating   - current ELO of the loser
 * @param {number} kFactor       - sensitivity constant (default 32)
 * @returns {{
 *   newWinnerRating: number,
 *   newLoserRating:  number,
 *   winnerDelta:     number,
 *   loserDelta:      number,
 * }}
 */
function calculateElo(winnerRating, loserRating, kFactor = 32) {
  // Expected scores (probability of winning)
  const expectedWinner = 1 / (1 + Math.pow(10, (loserRating - winnerRating) / 400));
  const expectedLoser  = 1 / (1 + Math.pow(10, (winnerRating - loserRating) / 400));

  // Actual scores: winner = 1, loser = 0
  const winnerDelta = Math.round(kFactor * (1 - expectedWinner));
  const loserDelta  = Math.round(kFactor * (0 - expectedLoser));   // always negative

  const newWinnerRating = winnerRating + winnerDelta;
  const newLoserRating  = Math.max(0, loserRating + loserDelta);   // floor at 0

  return { newWinnerRating, newLoserRating, winnerDelta, loserDelta };
}

module.exports = { calculateElo };
```

---

### 4.4 Inter-Service Backend Client

#### File: `Realtime_Server/src/http/backend.js`

**Purpose:** HTTP client used by the Realtime Server to invoke internal backend routes: `createRoom` (calls `POST /api/rooms/create-internal`) and `updateRatings` (calls `POST /api/users/update-ratings-internal`), authenticated with `x-internal-secret`.

```javascript
const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:4000';

const CREATE_ROOM_PATH   = '/api/rooms/create-internal';
const UPDATE_RATINGS_PATH = '/api/users/update-ratings-internal';

// ── Shared helper ─────────────────────────────────────────────────────────────
async function internalPost(path, body) {
  const url = `${BACKEND_URL}${path}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': process.env.INTERNAL_SECRET || '',
      },
      body: JSON.stringify(body),
    });
  } catch (networkErr) {
    throw new Error(`[backend] Network error calling ${url}: ${networkErr.message}`);
  }

  if (!res.ok) {
    let detail = '';
    try {
      const b = await res.json();
      detail = b.message || JSON.stringify(b);
    } catch {
      detail = await res.text().catch(() => '');
    }
    throw new Error(`[backend] POST ${path} failed — HTTP ${res.status}: ${detail}`);
  }

  return res.json();
}

// ── createRoom ────────────────────────────────────────────────────────────────
/**
 * Ask the backend to create a new game room for two matched players.
 *
 * @param {string} player1Id
 * @param {string} player2Id
 * @returns {Promise<string>} roomId returned by the backend
 */
async function createRoom(player1Id, player2Id) {
  const data = await internalPost(CREATE_ROOM_PATH, { player1Id, player2Id });

  if (!data.roomId) {
    throw new Error(
      `[backend] createRoom response missing roomId: ${JSON.stringify(data)}`
    );
  }

  return data.roomId;
}

// ── updateRatings ─────────────────────────────────────────────────────────────
/**
 * Ask the backend to persist new ELO ratings for both players in Firestore.
 *
 * @param {{
 *   roomId:          string,
 *   matchId?:        string,
 *   winnerId:        string,
 *   loserId:         string,
 *   newWinnerRating: number,
 *   newLoserRating:  number,
 *   winnerDelta:     number,
 *   loserDelta:      number,
 *   isDraw:          boolean,
 *   matchType:       'public' | 'private',
 * }} payload
 * @returns {Promise<void>}
 */
async function updateRatings(payload) {
  await internalPost(UPDATE_RATINGS_PATH, payload);
}

module.exports = { createRoom, updateRatings };
```

---

### 4.5 Matchmaking Queue Operations

#### File: `Realtime_Server/src/matchmaker/queue.js`

**Purpose:** Redis sorted set (`matchmaking_queue`) operations. Score is player ELO rating, value is `userId`. Provides `joinQueue`, `leaveQueue`, and `getQueueState`.

```javascript
const redisClient = require('../../redis/client');

const QUEUE_KEY = 'matchmaking_queue';

/**
 * Add a player to the matchmaking queue.
 * Uses ZADD with the player's rating as the score so the sorted set
 * is ordered by skill — ready for range-based matching later.
 *
 * @param {string} userId
 * @param {number} rating  - numeric ELO / MMR score
 * @returns {Promise<number>} 1 if newly added, 0 if score was updated
 */
async function joinQueue(userId, rating) {
  if (!userId || typeof userId !== 'string') {
    throw new TypeError('joinQueue: userId must be a non-empty string');
  }
  const score = Number(rating);
  if (!Number.isFinite(score)) {
    throw new TypeError('joinQueue: rating must be a finite number');
  }

  // ZADD returns 1 for new member, 0 for update
  const result = await redisClient.zadd(QUEUE_KEY, score, userId);
  console.log(`[queue] ${result === 1 ? 'joined' : 'updated'}: userId=${userId} rating=${score}`);
  return result;
}

/**
 * Remove a player from the matchmaking queue.
 *
 * @param {string} userId
 * @returns {Promise<number>} 1 if removed, 0 if they weren't in the queue
 */
async function leaveQueue(userId) {
  if (!userId || typeof userId !== 'string') {
    throw new TypeError('leaveQueue: userId must be a non-empty string');
  }

  const result = await redisClient.zrem(QUEUE_KEY, userId);
  console.log(`[queue] ${result === 1 ? 'left' : 'not in queue'}: userId=${userId}`);
  return result;
}

/**
 * Return every player currently in the queue, ordered by rating ascending.
 *
 * @returns {Promise<Array<{ userId: string, rating: number }>>}
 */
async function getQueueState() {
  // ZRANGE with WITHSCORES returns [member, score, member, score, ...]
  const raw = await redisClient.zrange(QUEUE_KEY, 0, -1, 'WITHSCORES');

  const players = [];
  for (let i = 0; i < raw.length; i += 2) {
    players.push({
      userId: raw[i],
      rating: Number(raw[i + 1]),
    });
  }

  return players;
}

module.exports = { joinQueue, leaveQueue, getQueueState };
```

---

### 4.6 Matchmaker Engine & Atomic Matching

#### File: `Realtime_Server/src/matchmaker/index.js`

**Purpose:** Matchmaking tick loop (2000ms interval). Scans adjacent players in sorted rating order with a max delta window of 200 ELO points. Uses atomic Lua script `ATOMIC_MATCH_SCRIPT` to prevent race conditions during dequeueing. Checks presence via Redis `online_users`, creates room via Backend, and emits `match-found` socket events.

```javascript
const redisClient    = require('../../redis/client');
const { joinQueue }  = require('./queue');
const { createRoom } = require('../http/backend');

const QUEUE_KEY     = 'matchmaking_queue';
const ONLINE_KEY    = 'online_users';
const RATING_WINDOW = 200;   // max rating gap for a valid match
const TICK_INTERVAL = 2000;  // ms between queue scans

let intervalHandle  = null;
let ioInstance      = null;

// ── Lua script ────────────────────────────────────────────────────────────────
// Atomically verifies both players are still in the queue (and their scores
// haven't changed since we read them), then removes both in one round-trip.
//
// KEYS[1]  = queue key
// ARGV[1]  = userId of player 1
// ARGV[2]  = expected score of player 1
// ARGV[3]  = userId of player 2
// ARGV[4]  = expected score of player 2
//
// Returns:
//   1  → both removed successfully
//   0  → one or both players were already gone / score mismatch (stale read)
const ATOMIC_MATCH_SCRIPT = `
local score1 = redis.call('ZSCORE', KEYS[1], ARGV[1])
local score2 = redis.call('ZSCORE', KEYS[1], ARGV[3])

if score1 == false or score2 == false then
  return 0
end

if score1 ~= ARGV[2] or score2 ~= ARGV[4] then
  return 0
end

redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[1], ARGV[3])
return 1
`;

// ── Match handler ─────────────────────────────────────────────────────────────
/**
 * Called when two players are atomically dequeued.
 *
 * Steps:
 *  1. Look up both socket IDs in Redis "online_users".
 *  2. If both are online → emit "match-found" to each with opponentId + roomId.
 *  3. If one is offline → put the other back in the queue and log the reason.
 *
 * @param {import('socket.io').Server} io
 * @param {{ userId: string, rating: number }} player1
 * @param {{ userId: string, rating: number }} player2
 */
async function onMatchFound(io, player1, player2) {
  console.log(
    `[matchmaker] 🎮 Match found! ` +
    `${player1.userId}(${player1.rating}) vs ${player2.userId}(${player2.rating})`
  );

  // 1. Fetch both socket IDs in one round-trip (pipeline)
  const [socketId1, socketId2] = await redisClient.hmget(
    ONLINE_KEY,
    player1.userId,
    player2.userId
  );

  const p1Online = Boolean(socketId1);
  const p2Online = Boolean(socketId2);

  // 2. Both online — create a room then emit match-found to each
  if (p1Online && p2Online) {
    let roomId = null;
    try {
      roomId = await createRoom(player1.userId, player2.userId);
      console.log(`[matchmaker] 🏠 Room created: ${roomId}`);
    } catch (err) {
      // Backend is unavailable or not yet implemented — re-queue both
      // players so they aren't silently dropped from the system
      console.error(`[matchmaker] ❌ createRoom failed: ${err.message}`);
      await Promise.all([
        joinQueue(player1.userId, player1.rating),
        joinQueue(player2.userId, player2.rating),
      ]);
      return;
    }

    io.to(socketId1).emit('match-found', { opponentId: player2.userId, roomId });
    io.to(socketId2).emit('match-found', { opponentId: player1.userId, roomId });

    console.log(
      `[matchmaker] ✅ Notified ${player1.userId} (${socketId1}) ` +
      `and ${player2.userId} (${socketId2}) — roomId: ${roomId}`
    );
    return;
  }

  // 3. One or both players have disconnected — re-queue the survivor
  if (!p1Online && !p2Online) {
    console.warn(
      `[matchmaker] ⚠️  Both ${player1.userId} and ${player2.userId} ` +
      `are offline — dropping match`
    );
    return;
  }

  if (!p1Online) {
    console.warn(
      `[matchmaker] ⚠️  ${player1.userId} is offline — ` +
      `re-queuing ${player2.userId}`
    );
    await joinQueue(player2.userId, player2.rating);
    return;
  }

  // !p2Online
  console.warn(
    `[matchmaker] ⚠️  ${player2.userId} is offline — ` +
    `re-queuing ${player1.userId}`
  );
  await joinQueue(player1.userId, player1.rating);
}

// ── Core tick ─────────────────────────────────────────────────────────────────
/**
 * One matchmaking tick:
 * 1. Read the full queue ordered by rating ascending.
 * 2. Walk adjacent pairs — first pair within RATING_WINDOW wins.
 * 3. Attempt atomic removal via Lua; retry next tick if the read was stale.
 *
 * @param {import('socket.io').Server} io
 */
async function matchmakingTick(io) {
  let raw;
  try {
    // ZRANGE … WITHSCORES → [userId, score, userId, score, …]
    raw = await redisClient.zrange(QUEUE_KEY, 0, -1, 'WITHSCORES');
  } catch (err) {
    console.error('[matchmaker] Redis read error:', err.message);
    return;
  }

  // Build typed array
  const players = [];
  for (let i = 0; i < raw.length; i += 2) {
    players.push({ userId: raw[i], rating: Number(raw[i + 1]) });
  }

  if (players.length < 2) {
    console.log(`[matchmaker] Queue has ${players.length} players. Stopping idle matchmaking loop.`);
    stopMatchmaker();
    return;
  }

  // Find first adjacent pair within the rating window
  for (let i = 0; i < players.length - 1; i++) {
    const p1 = players[i];
    const p2 = players[i + 1];

    if (p2.rating - p1.rating <= RATING_WINDOW) {
      // Attempt atomic removal
      let removed;
      try {
        removed = await redisClient.eval(
          ATOMIC_MATCH_SCRIPT,
          1,                  // number of KEYS
          QUEUE_KEY,          // KEYS[1]
          p1.userId,          // ARGV[1]
          String(p1.rating),  // ARGV[2]
          p2.userId,          // ARGV[3]
          String(p2.rating)   // ARGV[4]
        );
      } catch (err) {
        console.error('[matchmaker] Lua eval error:', err.message);
        return;
      }

      if (removed === 1) {
        await onMatchFound(io, p1, p2);
      } else {
        // Stale read — another instance beat us or a player left; try next tick
        console.warn(
          `[matchmaker] Stale read for ${p1.userId} vs ${p2.userId}, retrying next tick`
        );
      }

      // Only one match per tick to keep latency predictable
      return;
    }
  }
}

// ── Public API ────────────────────────────────────────────────────────────────
/**
 * Start the matchmaking loop.
 *
 * @param {import('socket.io').Server} io  - Socket.IO server instance
 * @returns {NodeJS.Timeout}               - Interval handle for clearInterval()
 */
function startMatchmaker(io) {
  console.log(
    `[matchmaker] started — tick every ${TICK_INTERVAL}ms, window ±${RATING_WINDOW}`
  );
  ioInstance = io;
  return checkAndStart(io);
}

function checkAndStart(io) {
  const ioToUse = io || ioInstance;
  ioInstance = ioToUse;

  if (intervalHandle) return intervalHandle;

  console.log(`[matchmaker] Starting matchmaking loop`);
  intervalHandle = setInterval(() => matchmakingTick(ioToUse), TICK_INTERVAL);
  if (intervalHandle.unref) intervalHandle.unref();
  return intervalHandle;
}

function stopMatchmaker() {
  if (intervalHandle) {
    console.log('[matchmaker] Stopping matchmaking loop');
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

module.exports = { startMatchmaker, checkAndStart, stopMatchmaker, onMatchFound };
```

---

### 4.7 BullMQ Job Queue Producer

#### File: `Realtime_Server/src/queue/producer.js`

**Purpose:** BullMQ queue producer. Defines `submissions` queue and `match-results` queue. Provides `addSubmissionJob` and `addMatchResultJob`.

```javascript
const { Queue } = require('bullmq');

// Supports both plain redis:// (local) and Upstash rediss:// (TLS, cloud).
// BullMQ manages its own internal Redis connections; we pass options rather
// than a shared ioredis instance so it can control blocking reads itself.
const redisUrl = process.env.REDIS_URL || '';
let connection;
if (redisUrl.startsWith('rediss://') || redisUrl.startsWith('redis://')) {
  const parsed = new URL(redisUrl);
  connection = {
    host:     parsed.hostname,
    port:     Number(parsed.port) || (redisUrl.startsWith('rediss://') ? 6380 : 6379),
    password: parsed.password || undefined,
    username: parsed.username || undefined,
    tls:      redisUrl.startsWith('rediss://') ? {} : undefined,
  };
} else {
  // Legacy fallback: plain host + port env vars
  connection = {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
}

// ── Submissions queue ─────────────────────────────────────────────────────────
const submissionsQueue = new Queue('submissions', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

submissionsQueue.on('error', (err) => {
  console.error('[producer] submissions queue error:', err.message);
});

/**
 * Add a code submission job to the "submissions" BullMQ queue.
 *
 * @param {{
 *   jobId:     string,
 *   userId:    string,
 *   roomId:    string,
 *   language:  string,
 *   code:      string,
 *   problemId: string,
 * }} payload
 * @returns {Promise<import('bullmq').Job>}
 */
async function addSubmissionJob(payload) {
  const { jobId, userId, roomId, language, code, problemId } = payload;

  if (!jobId || !userId || !roomId || !language || !code || !problemId) {
    throw new TypeError(
      'addSubmissionJob: payload is missing required fields ' +
      '(jobId, userId, roomId, language, code, problemId)'
    );
  }

  const job = await submissionsQueue.add(
    'submit',           // job name (used for filtering/monitoring)
    payload,
    { jobId }           // use caller-supplied jobId as BullMQ job ID
  );

  console.log(
    `[producer] ✅ Queued submission — jobId=${jobId} userId=${userId} ` +
    `roomId=${roomId} language=${language}`
  );

  return job;
}

// ── Match-results queue ───────────────────────────────────────────────────────
const matchResultsQueue = new Queue('match-results', {
  connection,
  defaultJobOptions: {
    attempts: 5,                                    // ELO update must succeed
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { count: 200 },
    removeOnFail:     { count: 100 },
  },
});

matchResultsQueue.on('error', (err) => {
  console.error('[producer] match-results queue error:', err.message);
});

/**
 * Push a match-result job so the ELO worker can update both players' ratings.
 *
 * @param {{
 *   roomId:       string,
 *   matchId?:     string,
 *   winnerId:     string,
 *   loserId:      string,
 *   winnerRating: number,
 *   loserRating:  number,
 *   isDraw:       boolean,
 *   matchType:    'public' | 'private',
 * }} payload
 * @returns {Promise<import('bullmq').Job>}
 */
async function addMatchResultJob(payload) {
  const { roomId, winnerId, loserId, winnerRating, loserRating } = payload;

  if (!roomId || !winnerId || !loserId ||
      winnerRating == null || loserRating == null) {
    throw new TypeError(
      'addMatchResultJob: payload is missing required fields ' +
      '(roomId, winnerId, loserId, winnerRating, loserRating)'
    );
  }

  const job = await matchResultsQueue.add('elo-update', payload, {
    jobId: `elo-${roomId}`,   // idempotent — one ELO update per room
  });

  console.log(
    `[producer] ✅ Queued match-result — roomId=${roomId} isDraw=${payload.isDraw ?? false} ` +
    `winner=${winnerId}(${winnerRating}) loser=${loserId}(${loserRating})`
  );

  return job;
}

module.exports = { addSubmissionJob, submissionsQueue, addMatchResultJob, matchResultsQueue };
```

---

### 4.8 BullMQ ELO Rating Worker

#### File: `Realtime_Server/src/queue/eloWorker.js`

**Purpose:** Consumes jobs from `match-results` BullMQ queue. Distinguishes draws, private matches (stats only, no ELO delta), and public ranked matches (calculates ELO delta and calls `updateRatings`).

```javascript
const { Worker, Queue } = require('bullmq');
const { calculateElo }  = require('../elo');
const { updateRatings } = require('../http/backend');

const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host:     parsed.hostname,
      port:     Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls:      url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return { host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT) || 6379 };
})();

// ── ELO worker ────────────────────────────────────────────────────────────────
/**
 * Listens on "match-results" queue.
 *
 * Expected job.data shape:
 * {
 *   roomId:       string,
 *   matchId?:     string,
 *   winnerId:     string,
 *   loserId:      string,
 *   winnerRating: number,
 *   loserRating:  number,
 *   isDraw:       boolean,       // true → both get 0 delta, matchesTied++ 
 *   matchType:    'public' | 'private',
 * }
 */
const eloWorker = new Worker(
  'match-results',
  async (job) => {
    const {
      roomId,
      matchId,
      winnerId,
      loserId,
      winnerRating,
      loserRating,
      isDraw    = false,
      matchType = 'public',
    } = job.data;

    console.log(
      `\n[eloWorker] 🏆 Processing match-result — roomId=${roomId} ` +
      `isDraw=${isDraw} matchType=${matchType} ` +
      `winner=${winnerId}(${winnerRating}) loser=${loserId}(${loserRating})`
    );

    if (isDraw) {
      // Tie: no rating change — both players stay at their current rating
      console.log(`[eloWorker] 🤝 Draw detected — no rating change`);

      await updateRatings({
        roomId,
        matchId,
        isDraw:          true,
        matchType,
        winnerId,
        loserId,
        newWinnerRating: winnerRating,
        newLoserRating:  loserRating,
        winnerDelta:     0,
        loserDelta:      0,
      });

      console.log(`[eloWorker] ✅ Tie recorded for roomId=${roomId}`);
      return;
    }

    // Private matches: only update match counters, never touch rating
    if (matchType === 'private') {
      console.log(`[eloWorker] 🔒 Private match — skipping ELO calculation, counters only`);

      await updateRatings({
        roomId,
        matchId,
        isDraw:          false,
        matchType,
        winnerId,
        loserId,
        newWinnerRating: winnerRating,  // unchanged
        newLoserRating:  loserRating,   // unchanged
        winnerDelta:     0,
        loserDelta:      0,
      });

      console.log(`[eloWorker] ✅ Private match counters updated for roomId=${roomId}`);
      return;
    }

    // Public matches only — Calculate new ratings
    const { newWinnerRating, newLoserRating, winnerDelta, loserDelta } =
      calculateElo(winnerRating, loserRating);

    console.log(
      `[eloWorker] 📊 ELO delta — ` +
      `${winnerId}: ${winnerRating} → ${newWinnerRating} (${winnerDelta > 0 ? '+' : ''}${winnerDelta}) | ` +
      `${loserId}: ${loserRating} → ${newLoserRating} (${loserDelta})`
    );

    // Persist to backend
    await updateRatings({
      roomId,
      matchId,
      isDraw:   false,
      matchType,
      winnerId,
      loserId,
      newWinnerRating,
      newLoserRating,
      winnerDelta,
      loserDelta,
    });

    console.log(`[eloWorker] ✅ Ratings updated for roomId=${roomId}`);
  },
  {
    connection,
    concurrency: 5,
  }
);

eloWorker.on('failed', (job, err) => {
  console.error(`[eloWorker] ❌ Job ${job?.id} failed: ${err.message}`);
});

eloWorker.on('error', (err) => {
  console.error('[eloWorker] Worker error:', err.message);
});

console.log('[eloWorker] 🚀 Listening on "match-results" queue');

module.exports = { eloWorker };
```

---

### 4.9 BullMQ Submission Result Worker

#### File: `Realtime_Server/src/queue/resultWorker.js`

**Purpose:** Consumes results from the `results` BullMQ queue populated by the Compiler Server. Resolves the user's socket ID from `online_users` and emits `submission-result` to the client.

```javascript
const { Worker } = require('bullmq');
const redisClient = require('../../redis/client');

const ONLINE_KEY = 'online_users';

// Separate connection options for the worker (BullMQ manages its own pool)
const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host:     parsed.hostname,
      port:     Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls:      url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return { host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT) || 6379 };
})();

/**
 * Start the BullMQ worker that listens on the "results" queue.
 * When a result job arrives it looks up the player's current socket ID
 * from Redis "online_users" and emits the result directly to their socket.
 *
 * Expected job data shape:
 * {
 *   jobId:         string,
 *   userId:        string,
 *   roomId:        string,
 *   status:        'accepted' | 'wrong_answer' | 'runtime_error' | 'tle' | …,
 *   testsPassed:   number,
 *   totalTests:    number,
 *   executionTime: number,   // ms
 * }
 *
 * @param {import('socket.io').Server} io
 * @returns {import('bullmq').Worker}
 */
function startResultWorker(io) {
  const worker = new Worker(
    'results',
    async (job) => {
      const {
        jobId,
        userId,
        roomId,
        status,
        testsPassed,
        totalTests,
        executionTime,
      } = job.data;

      console.log(
        `[resultWorker] 📦 Result received — jobId=${jobId} ` +
        `userId=${userId} status=${status}`
      );

      // Look up the player's current socket ID
      const socketId = await redisClient.hget(ONLINE_KEY, userId);

      if (!socketId) {
        // Player disconnected before result arrived — log and discard
        console.warn(
          `[resultWorker] ⚠️  userId=${userId} is offline, ` +
          `dropping result for jobId=${jobId}`
        );
        return; // job completes cleanly (no retry needed — player is gone)
      }

      io.to(socketId).emit('submission-result', {
        jobId,
        userId,
        roomId,
        status,
        testsPassed,
        totalTests,
        executionTime,
      });

      console.log(
        `[resultWorker] ✅ Emitted submission-result to ` +
        `userId=${userId} (${socketId}) — jobId=${jobId}`
      );
    },
    {
      connection,
      concurrency: 10,  // process up to 10 result jobs in parallel
    }
  );

  worker.on('failed', (job, err) => {
    console.error(
      `[resultWorker] ❌ Job ${job?.id} failed: ${err.message}`
    );
  });

  worker.on('error', (err) => {
    console.error('[resultWorker] Worker error:', err.message);
  });

  console.log('[resultWorker] 🚀 Listening on "results" queue');
  return worker;
}

module.exports = { startResultWorker };
```

---

### 4.10 Socket.IO Handlers & Presence Management

#### File: `Realtime_Server/src/socket/index.js`

**Purpose:** Socket.IO lifecycle handler. Registers presence in Redis `online_users`, joins user room for private messaging, handles `join-queue`, `leave-queue`, `send-challenge`, `decline-challenge`, and cleans up state on disconnect.

```javascript
const redisClient = require('../../redis/client');
const { joinQueue, leaveQueue } = require('../matchmaker/queue');
const { checkAndStart } = require('../matchmaker');

const ONLINE_USERS_KEY = 'online_users';

// In-memory reverse map: socketId → userId
// Lets disconnect clean up without scanning Redis
const socketToUser = new Map();

/**
 * Register all socket event handlers on the given io instance.
 * @param {import('socket.io').Server} io
 */
function registerSocketHandlers(io) {
  io.on('connection', (socket) => {
    console.log(`[socket] client connected: ${socket.id}`);

    // ── register ────────────────────────────────────────────────────────────
    socket.on('register', async (userId) => {
      if (!userId || typeof userId !== 'string') {
        socket.emit('error', { message: 'register requires a valid userId string' });
        return;
      }

      try {
        // Store userId → socketId in Redis hash
        await redisClient.hset(ONLINE_USERS_KEY, userId, socket.id);

        // Keep reverse map for fast disconnect lookup
        socketToUser.set(socket.id, userId);

        // Join a room named after the userId for targeted emissions later
        socket.join(userId);

        console.log(`[socket] registered: userId=${userId} socketId=${socket.id}`);
        socket.emit('registered', { userId, socketId: socket.id });
      } catch (err) {
        console.error(`[socket] register error for ${userId}:`, err.message);
        socket.emit('error', { message: 'Registration failed, please retry' });
      }
    });

    // ── join-queue ───────────────────────────────────────────────────────────
    // Payload: { userId: string, rating: number }
    socket.on('join-queue', async ({ userId, rating } = {}) => {
      if (!userId || rating == null) {
        socket.emit('queue-error', { message: 'join-queue requires userId and rating' });
        return;
      }
      try {
        await joinQueue(userId, Number(rating));
        socket.emit('queue-joined', { userId, rating });
        console.log(`[socket] join-queue: userId=${userId} rating=${rating}`);
        checkAndStart(io);
      } catch (err) {
        console.error(`[socket] join-queue error for ${userId}:`, err.message);
        socket.emit('queue-error', { message: err.message });
      }
    });

    // ── leave-queue ──────────────────────────────────────────────────────────
    // Payload: { userId: string }
    socket.on('leave-queue', async ({ userId } = {}) => {
      if (!userId) return;
      try {
        await leaveQueue(userId);
        socket.emit('queue-left', { userId });
        console.log(`[socket] leave-queue: userId=${userId}`);
      } catch (err) {
        console.error(`[socket] leave-queue error for ${userId}:`, err.message);
      }
    });

    // ── send-challenge ───────────────────────────────────────────────────────
    // Sends a friend challenge notification to the target user.
    // Payload: { fromUserId, fromDisplayName, fromPhotoURL, toUserId, roomCode, roomId }
    socket.on('send-challenge', async ({ fromUserId, fromDisplayName, fromPhotoURL, toUserId, roomCode, roomId } = {}) => {
      if (!fromUserId || !toUserId || !roomCode || !roomId) {
        socket.emit('challenge-error', { message: 'send-challenge requires fromUserId, toUserId, roomCode, roomId' });
        return;
      }
      try {
        // Emit to the target user's room (they joined a room named after their userId on register)
        io.to(toUserId).emit('challenge-received', {
          fromUserId,
          fromDisplayName: fromDisplayName || 'A friend',
          fromPhotoURL: fromPhotoURL || null,
          roomCode,
          roomId,
        });
        console.log(`[socket] challenge sent: from=${fromUserId} to=${toUserId} roomCode=${roomCode}`);
        socket.emit('challenge-sent', { toUserId, roomCode });
      } catch (err) {
        console.error(`[socket] send-challenge error:`, err.message);
      }
    });

    // ── decline-challenge ────────────────────────────────────────────────────
    // Notifies the challenger that the friend declined.
    // Payload: { fromUserId, toUserId, toDisplayName }
    socket.on('decline-challenge', ({ fromUserId, toUserId, toDisplayName } = {}) => {
      if (!fromUserId || !toUserId) return;
      io.to(fromUserId).emit('challenge-declined', {
        byUserId: toUserId,
        byDisplayName: toDisplayName || 'Your friend',
      });
      console.log(`[socket] challenge declined: by=${toUserId} to=${fromUserId}`);
    });

    // ── disconnect ──────────────────────────────────────────────────────────
    socket.on('disconnect', async (reason) => {
      const userId = socketToUser.get(socket.id);

      if (userId) {
        try {
          // Auto-remove from queue on disconnect so they don't stay as phantom players
          await leaveQueue(userId).catch(() => {});

          // Only remove the entry if this socket is still the current one
          // (guards against a race where the user reconnected quickly)
          const currentSocketId = await redisClient.hget(ONLINE_USERS_KEY, userId);
          if (currentSocketId === socket.id) {
            await redisClient.hdel(ONLINE_USERS_KEY, userId);
            console.log(`[socket] removed from online_users: userId=${userId}`);
          }
        } catch (err) {
          console.error(`[socket] disconnect cleanup error for ${userId}:`, err.message);
        }

        socketToUser.delete(socket.id);
      }

      console.log(`[socket] client disconnected: ${socket.id} (userId=${userId ?? 'unregistered'}) — ${reason}`);
    });
  });
}

module.exports = { registerSocketHandlers };
```

<!-- SECTION 5: COMPILER SERVER -->
## 5. Compiler Server (`Compiler_Server`)

The Compiler Server is an isolated multi-language code compilation, evaluation, and grading engine. It runs an Express HTTP server (`server.js`) on port 3000 (or `PORT`) and simultaneously runs a BullMQ background worker (`src/worker.js`) listening on the `submissions` queue. It evaluates untrusted code across C (std=c17 via gcc), C++ (std=c++17 via g++), Java (class `Main` via javac/java), and Python (syntax checked via `py_compile` and executed via python3).

---

### File: `Compiler_Server/redis/client.js`

**Purpose:** Configures and exports an ioredis client singleton supporting standard Redis (`redis://`) and Upstash/TLS (`rediss://`) with exponential reconnect strategy.

```javascript
const Redis = require('ioredis');
require('dotenv').config();

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

// Upstash (and any rediss:// endpoint) requires TLS
const tlsOptions = redisUrl.startsWith('rediss://') ? { tls: {} } : {};

const client = new Redis(redisUrl, {
  retryStrategy(times) {
    const delay = Math.min(times * 100, 3000);
    return delay;
  },
  maxRetriesPerRequest: null,
  ...tlsOptions,
});

client.on('connect', () => {
  console.log('[redis] connected');
});

client.on('error', (err) => {
  console.error('[redis] error:', err.message);
});

client.on('reconnecting', () => {
  console.warn('[redis] reconnecting…');
});

module.exports = client;
```

---

### File: `Compiler_Server/services/firebaseAdmin.js`

**Purpose:** Initialises Firebase Admin SDK singleton for the compiler server, supporting inline credentials via `FIREBASE_SERVICE_ACCOUNT_JSON` or local file via `FIREBASE_SERVICE_ACCOUNT_PATH`. Exports `db` (Firestore default instance) and `auth`.

```javascript
/**
 * Shared Firebase Admin singleton for the Compiler Server.
 * Import this module anywhere you need `db` — it guarantees Admin
 * is initialised exactly once regardless of require() order.
 */
require("dotenv").config();

const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getFirestore }                  = require("firebase-admin/firestore");
const path = require("path");
const fs   = require("fs");

if (!getApps().length) {
    let sa;

    // Prefer inline JSON env var (required on Railway/Render/cloud platforms)
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        try {
            sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
            console.log("[Firebase] Loaded credentials from FIREBASE_SERVICE_ACCOUNT_JSON env var");
        } catch (err) {
            console.error("[Firebase] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:", err.message);
            process.exit(1);
        }
    } else {
        // Fall back to file path (used locally)
        const saPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
            || "./firebase-service-account.json";
        const resolved = path.resolve(process.cwd(), saPath);

        if (!fs.existsSync(resolved)) {
            console.error(`[Firebase] service account not found at ${resolved}`);
            process.exit(1);
        }

        try {
            sa = JSON.parse(fs.readFileSync(resolved, "utf8"));
            console.log(`[Firebase] Loaded credentials from file: ${resolved}`);
        } catch (err) {
            console.error("[Firebase] Failed to read service account file:", err.message);
            process.exit(1);
        }
    }

    try {
        initializeApp({ credential: cert(sa), projectId: sa.project_id });
        console.log(`🔥 Firebase Admin initialized for: ${sa.project_id}`);
    } catch (err) {
        console.error("❌ Firebase Admin init failed:", err.message);
        process.exit(1);
    }
}

const { getAuth } = require("firebase-admin/auth");

const db = getFirestore();
db.settings({ databaseId: "default" });
const auth = getAuth();

module.exports = { db, auth };
```

---

### File: `Compiler_Server/services/auth.js`

**Purpose:** Express middleware verifying Firebase Auth Bearer token in the `Authorization` header, attaching `decodedToken` to `req.user`.

```javascript
const { auth } = require("./firebaseAdmin");

async function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized", message: "Bearer token missing" });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decodedToken = await auth.verifyIdToken(token);
    req.user = decodedToken;
    next();
  } catch (error) {
    console.error("[Compiler Auth Middleware Error]:", error.message);
    return res.status(401).json({ error: "Unauthorized", message: "Invalid token" });
  }
}

module.exports = { authenticateToken };
```

---

### File: `Compiler_Server/services/fetchProblem.js`

**Purpose:** Reads hidden test cases from Firestore document `problem_testcases/{problemId}` and time limits from `problems/{problemId}`. Normalizes escaped newlines `\n`.

```javascript
const { db } = require("./firebaseAdmin");

/**
 * Fetches hidden test cases for a given problemId from Firestore.
 *
 * Firestore document: problem_testcases/{problemId}
 *   hiddenTestCases: [{ input: string, output: string }, ...]
 *
 * Also reads timeLimit from problems/{problemId} if available.
 *
 * Returns:
 *   { testCases: [{ input, output }], timeLimit: number (ms) }
 */
async function fetchProblem(problemId) {
    const [testcasesSnap, problemSnap] = await Promise.all([
        db.collection("problem_testcases").doc(problemId).get(),
        db.collection("problems").doc(problemId).get(),
    ]);

    if (!testcasesSnap.exists) {
        throw new Error(
            `No test cases found in Firestore for problemId: "${problemId}"`
        );
    }

    const data = testcasesSnap.data();
    const hiddenTestCases = data.hiddenTestCases;

    if (!Array.isArray(hiddenTestCases) || hiddenTestCases.length === 0) {
        throw new Error(
            `hiddenTestCases is empty or missing for problemId: "${problemId}"`
        );
    }

    const testCases = hiddenTestCases.map((tc, i) => {
        if (tc.input === undefined || tc.output === undefined) {
            throw new Error(
                `hiddenTestCases[${i}] for "${problemId}" is missing input or output`
            );
        }
        return {
            input: String(tc.input).replace(/\\n/g, '\n'),
            output: String(tc.output).replace(/\\n/g, '\n')
        };
    });

    let timeLimit = 2000;
    if (problemSnap.exists) {
        const pd = problemSnap.data();
        if (pd.timeLimit != null) {
            timeLimit = pd.timeLimit <= 60
                ? pd.timeLimit * 1000
                : pd.timeLimit;
        }
    }

    return { testCases, timeLimit };
}

module.exports = fetchProblem;
```

---

### File: `Compiler_Server/services/saveSubmission.js`

**Purpose:** Persists judged submission records to Firestore `submissions` collection with server timestamp.

```javascript
const { db } = require("./firebaseAdmin");

/**
 * Saves a submission record to Firestore.
 *
 * Collection: submissions
 * Document shape:
 *   {
 *     userId,      // Firebase Auth UID
 *     problemId,   // e.g. "maximum-pair-sum"
 *     verdict,     // "Accepted" | "Wrong Answer" | "Time Limit Exceeded" | …
 *     passed,      // number of test cases passed
 *     total,       // total test cases
 *     submittedAt  // Firestore server timestamp
 *   }
 *
 * Returns the new document ID.
 */
async function saveSubmission({ userId, problemId, verdict, passed, total }) {
    const { FieldValue } = require("firebase-admin/firestore");

    const docRef = await db.collection("submissions").add({
        userId,
        problemId,
        verdict,
        passed,
        total,
        submittedAt: FieldValue.serverTimestamp(),
    });

    console.log(`[saveSubmission] saved ${docRef.id} — ${userId} / ${problemId} → ${verdict}`);
    return docRef.id;
}

module.exports = saveSubmission;
```

---

### File: `Compiler_Server/services/compileC.js`

**Purpose:** Creates a temporary submission workspace folder (`temp/<uuid>`), writes `main.c`, and compiles with gcc (`-std=c17`) into `main.exe`.

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

function compileC(code) {
    return new Promise((resolve) => {
        const submissionId = crypto.randomUUID();
        const submissionDir = path.join(
            __dirname,
            "..",
            "temp",
            submissionId
        );

        console.log(`🔨 [compileC] Creating temporary submission directory: "${submissionDir}"`);
        fs.mkdirSync(submissionDir, { recursive: true });

        const cPath = path.join(submissionDir, "main.c");
        const exePath = path.join(submissionDir, "main.exe");

        console.log(`🔨 [compileC] Writing code to file: "${cPath}"`);
        fs.writeFileSync(cPath, code);

        const gccPath = process.env.GCC_PATH || "gcc";
        const compileCmd = `"${gccPath}" -std=c17 "${cPath}" -o "${exePath}"`;
        console.log(`🔨 [compileC] Using compiler: "${gccPath}". Executing compilation command: \`${compileCmd}\``);

        const gccBinDir = path.dirname(gccPath);
        const childEnv = { ...process.env };
        const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
        childEnv[pathKey] = gccBinDir + path.delimiter + (childEnv[pathKey] || "");

        exec(compileCmd, { env: childEnv }, (compileErr, stdout, stderr) => {
            console.log(`🔨 [compileC] gcc stdout: "${stdout || '(empty)'}"`);
            console.log(`🔨 [compileC] gcc stderr: "${stderr || '(empty)'}"`);

            if (compileErr) {
                console.error("ERROR CODE:", compileErr.code);
                console.error("ERROR MESSAGE:", compileErr.message);
                console.error("STDOUT:", stdout);
                console.error("STDERR:", stderr);
                console.error("FULL ERROR:", compileErr);

                return resolve({
                    success: false,
                    verdict: "Compile Error",
                    output: stderr || compileErr.message
                });
            }

            console.log(`🔨 [compileC] Compilation passed! Executable generated at: "${exePath}"`);
            resolve({
                success: true,
                exePath,
                submissionDir
            });
        });
    });
}

module.exports = compileC;
```

---

### File: `Compiler_Server/services/compileCpp.js`

**Purpose:** Creates a temporary submission directory (`temp/<uuid>`), writes `main.cpp`, and compiles with g++ (`-std=c++17`) into `main.exe`.

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

function compileCpp(code) {
    return new Promise((resolve) => {
        const submissionId = crypto.randomUUID();
        const submissionDir = path.join(
            __dirname,
            "..",
            "temp",
            submissionId
        );

        console.log(`🔨 [compileCpp] Creating temporary submission directory: "${submissionDir}"`);
        fs.mkdirSync(submissionDir, {
            recursive: true
        });

        const cppPath = path.join(
            submissionDir,
            "main.cpp"
        );

        const exePath = path.join(
        submissionDir,
        "main.exe"
        );

        console.log(`🔨 [compileCpp] Writing code to file: "${cppPath}"`);
        fs.writeFileSync(cppPath, code);

        const gxxPath = process.env.GXX_PATH || "g++";
        const compileCmd = `"${gxxPath}" -std=c++17 "${cppPath}" -o "${exePath}"`;
        console.log(`🔨 [compileCpp] Using compiler: "${gxxPath}". Executing compilation command: \`${compileCmd}\``);

        // MSYS2 g++ needs its own bin dir in PATH so cc1plus.exe and runtime
        // DLLs can be located. Build a child-process env with that dir prepended.
        const gxxBinDir = require("path").dirname(gxxPath);
        const childEnv = { ...process.env };
        const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
        childEnv[pathKey] = gxxBinDir + require("path").delimiter + (childEnv[pathKey] || "");

        exec(
            compileCmd,
            { env: childEnv },
            (compileErr, stdout, stderr) => {
                console.log(`🔨 [compileCpp] g++ stdout: "${stdout || '(empty)'}"`);
                console.log(`🔨 [compileCpp] g++ stderr: "${stderr || '(empty)'}"`);

                    if (compileErr) {
                        console.error("ERROR CODE:", compileErr.code);
        console.error("ERROR MESSAGE:", compileErr.message);
        console.error("STDOUT:", stdout);
        console.error("STDERR:", stderr);
        console.error("FULL ERROR:", compileErr);

        return resolve({
            success: false,
            verdict: "Compile Error",
            output: stderr || compileErr.message
        });
    }

                console.log(`🔨 [compileCpp] Compilation passed! Executable generated at: "${exePath}"`);
                resolve({
                    success: true,
                    exePath,
                    submissionDir
                });
            }
        );
    });
}

module.exports = compileCpp;
```

---

### File: `Compiler_Server/services/compileJava.js`

**Purpose:** Writes Java code to `Main.java` within a unique submission directory and compiles via `javac`.

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

// Java requires the public class name to match the filename.
// We always name the file Main.java and expect the user's class to be named Main.
const JAVA_CLASS_NAME = "Main";

function compileJava(code) {
    return new Promise((resolve) => {
        const submissionId = crypto.randomUUID();
        const submissionDir = path.join(
            __dirname,
            "..",
            "temp",
            submissionId
        );

        console.log(`☕ [compileJava] Creating temporary submission directory: "${submissionDir}"`);
        fs.mkdirSync(submissionDir, { recursive: true });

        const javaPath = path.join(submissionDir, `${JAVA_CLASS_NAME}.java`);

        console.log(`☕ [compileJava] Writing code to file: "${javaPath}"`);
        fs.writeFileSync(javaPath, code);

        const javacPath = process.env.JAVAC_PATH || "javac";
        const compileCmd = `"${javacPath}" "${javaPath}"`;
        console.log(`☕ [compileJava] Using compiler: "${javacPath}". Executing compilation command: \`${compileCmd}\``);

        const javacBinDir = path.dirname(javacPath);
        const childEnv = { ...process.env };
        const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
        childEnv[pathKey] = javacBinDir + path.delimiter + (childEnv[pathKey] || "");

        exec(compileCmd, { env: childEnv }, (compileErr, stdout, stderr) => {
            console.log(`☕ [compileJava] javac stdout: "${stdout || '(empty)'}"`);
            console.log(`☕ [compileJava] javac stderr: "${stderr || '(empty)'}"`);

            if (compileErr) {
                console.error("ERROR CODE:", compileErr.code);
                console.error("ERROR MESSAGE:", compileErr.message);
                console.error("STDOUT:", stdout);
                console.error("STDERR:", stderr);
                console.error("FULL ERROR:", compileErr);

                return resolve({
                    success: false,
                    verdict: "Compile Error",
                    // javac writes errors to stdout, not stderr
                    output: stdout || stderr || compileErr.message
                });
            }

            console.log(`☕ [compileJava] Compilation passed! .class files generated in: "${submissionDir}"`);
            resolve({
                success: true,
                // classDir is the directory passed to `java -cp`
                classDir: submissionDir,
                // className is passed as the entry point to `java`
                className: JAVA_CLASS_NAME,
                submissionDir
            });
        });
    });
}

module.exports = compileJava;
```

---

### File: `Compiler_Server/services/compilePython.js`

**Purpose:** Creates a submission directory, writes `main.py`, and validates syntax ahead of execution using `python -m py_compile`.

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

// Python is interpreted — there is no compile step that produces a binary.
// This module mirrors the compile* API surface so the judge pipeline stays uniform:
//   success → { success: true, scriptPath, submissionDir }
//   failure → { success: false, verdict: "Syntax Error", output: <message> }
// It performs a syntax check via `python -m py_compile` so syntax errors are
// caught early and reported the same way as a C/C++/Java compile error.

function compilePython(code) {
    return new Promise((resolve) => {
        const submissionId = crypto.randomUUID();
        const submissionDir = path.join(
            __dirname,
            "..",
            "temp",
            submissionId
        );

        console.log(`🐍 [compilePython] Creating temporary submission directory: "${submissionDir}"`);
        fs.mkdirSync(submissionDir, { recursive: true });

        const scriptPath = path.join(submissionDir, "main.py");

        console.log(`🐍 [compilePython] Writing code to file: "${scriptPath}"`);
        fs.writeFileSync(scriptPath, code);

        const pythonPath = process.env.PYTHON_PATH || "python";
        // -m py_compile exits 0 on success, non-zero + message on syntax error
        const checkCmd = `"${pythonPath}" -m py_compile "${scriptPath}"`;
        console.log(`🐍 [compilePython] Using interpreter: "${pythonPath}". Running syntax check: \`${checkCmd}\``);

        const childEnv = { ...process.env };

        exec(checkCmd, { env: childEnv }, (checkErr, stdout, stderr) => {
            console.log(`🐍 [compilePython] py_compile stdout: "${stdout || '(empty)'}"`);
            console.log(`🐍 [compilePython] py_compile stderr: "${stderr || '(empty)'}"`);

            if (checkErr) {
                console.error("ERROR CODE:", checkErr.code);
                console.error("ERROR MESSAGE:", checkErr.message);
                console.error("STDOUT:", stdout);
                console.error("STDERR:", stderr);
                console.error("FULL ERROR:", checkErr);

                return resolve({
                    success: false,
                    verdict: "Compile Error",
                    output: stderr || stdout || checkErr.message
                });
            }

            console.log(`🐍 [compilePython] Syntax check passed! Script ready at: "${scriptPath}"`);
            resolve({
                success: true,
                scriptPath,
                submissionDir
            });
        });
    });
}

module.exports = compilePython;
```

---

### File: `Compiler_Server/services/languageConfig.js`

**Purpose:** Registry mapping language keys (`c`, `cpp`, `java`, `python`) to compilation handlers, spawn command builders, and argument generators.

```javascript
// languageConfig.js
// Central registry mapping a language key to:
//   compile(code)    → Promise<compileResult>
//   command(result)  → string  (the executable command path to spawn)
//   args(result)     → Array<string> (the array of command line arguments)

const compileC      = require("./compileC");
const compileCpp    = require("./compileCpp");
const compileJava   = require("./compileJava");
const compilePython = require("./compilePython");

const LANGUAGES = {
    c: {
        compile: compileC,
        // result shape: { exePath }
        command: (result) => result.exePath,
        args: (result) => [],
    },

    cpp: {
        compile: compileCpp,
        // result shape: { exePath }
        command: (result) => result.exePath,
        args: (result) => [],
    },

    java: {
        compile: compileJava,
        // result shape: { classDir, className }
        // Capping memory to 256MB
        command: (result) => process.env.JAVA_PATH || "java",
        args: (result) => ["-Xmx256m", "-cp", result.classDir, result.className],
    },

    python: {
        compile: compilePython,
        // result shape: { scriptPath }
        command: (result) => process.env.PYTHON_PATH || "python",
        args: (result) => [result.scriptPath],
    },
};

/**
 * Returns { compile, command, args } for the given language key.
 * Throws if the language is unsupported.
 */
function getLanguageConfig(language) {
    const key = (language || "").toLowerCase().trim();
    const config = LANGUAGES[key];
    if (!config) {
        throw new Error(
            `Unsupported language: "${language}". Supported: ${Object.keys(LANGUAGES).join(", ")}`
        );
    }
    return config;
}

module.exports = { getLanguageConfig, SUPPORTED_LANGUAGES: Object.keys(LANGUAGES) };
```

---

### File: `Compiler_Server/services/runCode.js`

**Purpose:** Spawns executable or runtime in a child process, injects stdin, enforces execution time limits via `setTimeout` and `SIGKILL`, handles exit codes, and captures stdout/stderr.

```javascript
const { spawn } = require("child_process");
const path = require("path");

/**
 * Runs a command in a child process, feeds stdin, handles timeout, and returns the result.
 * 
 * @param {string} command - The executable command to run (e.g. java, python, main.exe)
 * @param {Array<string>} args - Arguments to pass
 * @param {string} language - The language key (e.g. 'c', 'cpp', 'java', 'python')
 * @param {string} input - The stdin input for the test case
 * @param {number} timeLimit - Time limit in milliseconds
 */
function runCode(command, args, language, input, timeLimit = 2000) {
    console.log(`🏃 [runCode] Running executable: "${command}" with args: ${JSON.stringify(args)} (Language: ${language}, Time Limit: ${timeLimit}ms)`);

    // Build standard env path adjustments
    const childEnv = { ...process.env };
    const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
    const pathVal = childEnv[pathKey] || "";

    const pathsToPrepend = [];
    if (language === "cpp" && process.env.GXX_PATH) {
        pathsToPrepend.push(path.dirname(process.env.GXX_PATH));
    } else if (language === "c" && process.env.GCC_PATH) {
        pathsToPrepend.push(path.dirname(process.env.GCC_PATH));
    } else if (language === "java" && process.env.JAVA_PATH && process.env.JAVA_PATH.includes(path.sep)) {
        pathsToPrepend.push(path.dirname(process.env.JAVA_PATH));
    } else if (language === "python" && process.env.PYTHON_PATH && process.env.PYTHON_PATH.includes(path.sep)) {
        pathsToPrepend.push(path.dirname(process.env.PYTHON_PATH));
    }

    if (pathsToPrepend.length > 0) {
        childEnv[pathKey] = pathsToPrepend.join(path.delimiter) + path.delimiter + pathVal;
    }

    return new Promise((resolve) => {
        let runProcess;
        try {
            runProcess = spawn(command, args, { env: childEnv });
        } catch (err) {
            console.error(`🏃 [runCode] Failed to spawn process:`, err);
            return resolve({
                success: false,
                verdict: "Runtime Error",
                output: err.message
            });
        }

        let output = "";
        let error = "";
        let tle = false;

        const timeout = setTimeout(() => {
            tle = true;
            console.warn(`🏃 [runCode] Execution time limit of ${timeLimit}ms exceeded. Killing process...`);
            try {
                runProcess.kill("SIGKILL");
            } catch (err) {
                console.error(`🏃 [runCode] Error killing process:`, err);
            }
        }, timeLimit);

        runProcess.stdout.on("data", (data) => {
            const chunk = data.toString();
            output += chunk;
            console.log(`   [runCode stdout]: "${chunk.trim().replace(/\n/g, '\\n')}"`);
        });

        runProcess.stderr.on("data", (data) => {
            const chunk = data.toString();
            error += chunk;
            console.warn(`   [runCode stderr]: "${chunk.trim().replace(/\n/g, '\\n')}"`);
        });

        runProcess.on("error", (err) => {
            console.error(`🏃 [runCode] Child process emitted an error event:`, err);
            error += `\nProcess error: ${err.message}`;
        });

        try {
            console.log(`🏃 [runCode] Writing ${input.length} chars to stdin...`);
            runProcess.stdin.write(input);
            runProcess.stdin.end();
        } catch (err) {
            console.error(`🏃 [runCode] Error writing to process stdin:`, err);
        }

        runProcess.on("close", (exitCode, signal) => {
            clearTimeout(timeout);
            console.log(`🏃 [runCode] Process closed with exitCode: ${exitCode === null ? 'null' : exitCode}, signal: ${signal || 'none'}, TLE: ${tle}`);

            if (tle) {
                return resolve({
                    success: false,
                    verdict: "Time Limit Exceeded"
                });
            }

            if (exitCode !== 0) {
                console.warn(`🏃 [runCode] Process exited with non-zero exit code: ${exitCode}. Error output: "${error.trim()}"`);
                return resolve({
                    success: false,
                    verdict: "Runtime Error",
                    output: error || `Exit code ${exitCode}`
                });
            }

            resolve({
                success: true,
                output
            });
        });
    });
}

module.exports = runCode;
```

---

### File: `Compiler_Server/services/judgeCode.js`

**Purpose:** Orchestrates the complete evaluation lifecycle: fetches problem test cases from Firestore, compiles user source, runs test cases sequentially, checks expected vs actual output, returns verdict (`Accepted`, `Wrong Answer`, `Time Limit Exceeded`, `Runtime Error`, `Compile Error`), and cleans up temporary submission directories in a `finally` block.

```javascript
const fs = require("fs");
const { getLanguageConfig } = require("./languageConfig");
const runCode = require("./runCode");
const fetchProblem = require("./fetchProblem");

function cleanup(dir) {
    console.log(`🧹 [judgeCode] Cleaning up temporary directory: "${dir}"`);
    try {
        fs.rmSync(dir, {
            recursive: true,
            force: true
        });
        console.log(`🧹 [judgeCode] Cleanup successful.`);
    } catch (err) {
        console.error(`🧹 [judgeCode] Cleanup failed:`, err);
    }
}

async function judgeCode(problemId, code, language = "cpp") {
    console.log(`🏁 [judgeCode] Starting judging process for problemId: "${problemId}", language: "${language}"`);

    // Fetch hidden test cases from Firestore
    let problem;
    try {
        console.log(`🏁 [judgeCode] Fetching problem data from Firestore...`);
        problem = await fetchProblem(problemId);
        console.log(`🏁 [judgeCode] Problem data fetched successfully.`);
        console.log(`   - Number of test cases: ${problem.testCases ? problem.testCases.length : 0}`);
        console.log(`   - Time Limit: ${problem.timeLimit || 2000}ms`);
    } catch (fetchErr) {
        console.error(`🏁 [judgeCode] Failed to fetch problem:`, fetchErr);
        throw fetchErr;
    }

    const total = problem.testCases ? problem.testCases.length : 0;
    let passed = 0;

    const { compile, command, args } = getLanguageConfig(language);

    console.log(`🏁 [judgeCode] Starting compile phase...`);
    let compileResult;
    try {
        compileResult = await compile(code);

        if (!compileResult.success) {
            console.warn(`🏁 [judgeCode] Compilation failed! Verdict is "${compileResult.verdict}". Skipping test cases execution.`);
            return {
                success: false,
                verdict: compileResult.verdict,
                compileError: compileResult.output,
                passed,
                total
            };
        }

        console.log(`🏁 [judgeCode] Compilation succeeded! Starting test cases execution...`);

        const spawnCmd = command(compileResult);
        const spawnArgs = args(compileResult);

        for (let i = 0; i < total; i++) {
            console.log(`🏁 [judgeCode] Running test case #${i + 1} / ${total}`);
            const testCase = problem.testCases[i];

            console.log(`   - Input length:  ${testCase.input ? testCase.input.length : 0} chars`);
            console.log(`   - Input sample:  "${testCase.input.substring(0, 100).replace(/\n/g, '\\n')}${testCase.input.length > 100 ? '...' : ''}"`);
            console.log(`   - Output sample: "${testCase.output.substring(0, 100).replace(/\n/g, '\\n')}${testCase.output.length > 100 ? '...' : ''}"`);

            const result = await runCode(
                spawnCmd,
                spawnArgs,
                language,
                testCase.input,
                problem.timeLimit || 2000
            );

            console.log(`   - Execution verdict: ${result.success ? 'Success' : 'Failed'} (${result.verdict || 'N/A'})`);

            if (!result.success) {
                console.warn(`🏁 [judgeCode] Test case #${i + 1} execution failed with verdict: "${result.verdict}"`);
                return {
                    success: false,
                    verdict: result.verdict,
                    passed,
                    total
                };
            }

            const cleanOutput = result.output.trim();
            const cleanExpected = testCase.output.trim();

            if (cleanOutput !== cleanExpected) {
                console.warn(`🏁 [judgeCode] Test case #${i + 1} output mismatch!`);
                console.warn(`   - Expected: "${cleanExpected.substring(0, 100).replace(/\n/g, '\\n')}${cleanExpected.length > 100 ? '...' : ''}"`);
                console.warn(`   - Got:      "${cleanOutput.substring(0, 100).replace(/\n/g, '\\n')}${cleanOutput.length > 100 ? '...' : ''}"`);
                return {
                    success: false,
                    verdict: "Wrong Answer",
                    passed,
                    total
                };
            }

            console.log(`🏁 [judgeCode] Test case #${i + 1} passed!`);
            passed++;
        }

        console.log(`🏁 [judgeCode] All test cases passed successfully (${passed}/${total})!`);
        return {
            success: true,
            verdict: "Accepted",
            passed,
            total
        };

    } finally {
        if (compileResult && compileResult.submissionDir) {
            cleanup(compileResult.submissionDir);
        }
    }
}

module.exports = judgeCode;
```

---

### File: `Compiler_Server/server.js`

**Purpose:** Express HTTP server handling `/health` (Redis + Firestore check), `/submit` (judges code against hidden test cases, persists submission), and `/run` (tests code against sample test cases or custom input). Also boots BullMQ worker `src/worker.js`.

```javascript
require("dotenv").config();

const redisClient = require("./redis/client");

const express = require("express");
const cors = require("cors");
const fs = require("fs");

// Initialise Firebase Admin first (all other services depend on it)
const { db } = require("./services/firebaseAdmin");

const judgeCode      = require("./services/judgeCode");
const runCode        = require("./services/runCode");
const { getLanguageConfig } = require("./services/languageConfig");
const saveSubmission = require("./services/saveSubmission");
const { authenticateToken } = require("./services/auth");

const app = express();

const configuredOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",").map(o => o.trim())
    : [];
const corsOrigins = [
    "http://localhost:5173",
    "http://localhost:5174",
    "http://localhost:5175",
    "http://localhost:3001",
    "https://code-duel-f.vercel.app",
    "https://cod3duel.netlify.app",
    ...configuredOrigins,
];

const corsOptions = {
    origin: corsOrigins,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
};

// Handle OPTIONS preflight for all routes — cors() handles this automatically
app.use(cors(corsOptions));

app.use(express.json());

app.get("/", (req, res) => {
    res.send("Compiler Server Running");
});

/* ─────────────────────────────────────────
   GET /health
   Checks Redis + Firebase connectivity.
   Returns 200 UP, or 503 DEGRADED/DOWN.
───────────────────────────────────────── */
app.get("/health", async (_req, res) => {
    const health = {
        status: "UP",
        timestamp: new Date().toISOString(),
        uptime: Math.floor(process.uptime()),
        services: {},
    };

    // 1. Redis ping
    try {
        const pong = await redisClient.ping();
        health.services.redis = pong === "PONG" ? "CONNECTED" : "DEGRADED";
        if (pong !== "PONG") health.status = "DEGRADED";
    } catch (err) {
        health.services.redis = "ERROR";
        health.status = "DEGRADED";
    }

    // 2. Firebase / Firestore ping (lightweight read)
    try {
        await db.collection("problems").limit(1).get();
        health.services.firebase = "CONNECTED";
    } catch (err) {
        health.services.firebase = "ERROR";
        health.status = health.status === "UP" ? "DEGRADED" : "DOWN";
    }

    const statusCode = health.status === "UP" ? 200 : 503;
    res.status(statusCode).json(health);
});

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

/* ─────────────────────────────────────────
   POST /submit
   Body: { problemId, code }
   Response: { success, verdict, passed, total }
───────────────────────────────────────── */
app.post("/submit", authenticateToken, async (req, res) => {
    const { problemId, code, language } = req.body;
    const userId = req.user.uid;
    const lang = language || "cpp";
    console.log(`\n📬 [Submit Route] Received submission request:`);
    console.log(`   - problemId: "${problemId}"`);
    console.log(`   - userId:    "${userId}"`);
    console.log(`   - language:  "${lang}"`);
    console.log(`   - code length: ${code ? code.length : 0} characters`);

    if (!problemId || !code) {
        console.warn(`⚠️ [Submit Route] Missing problemId or code in request body!`);
        return res.status(400).json({
            success: false,
            verdict: "Bad Request",
            message: "problemId and code are required",
        });
    }

    let result;
    try {
        console.log(`⚡ [Submit Route] Forwarding to judgeCode...`);
        result = await judgeCode(problemId, code, lang);
        console.log(`✅ [Submit Route] judgeCode finished successfully.`);
        console.log(`   - Verdict: ${result.verdict}`);
        console.log(`   - Passed:  ${result.passed} / ${result.total}`);
    } catch (err) {
        console.error(`❌ [Submit Route] Error occurred during judgeCode:`, err);
        return res.status(500).json({
            success: false,
            verdict: "Internal Error",
            message: err.message,
        });
    }

    // Persist submission if we have a userId (fire-and-forget — don't block response)
    if (userId) {
        console.log(`💾 [Submit Route] Saving submission to database for userId: "${userId}"...`);
        saveSubmission({
            userId,
            problemId,
            verdict: result.verdict,
            passed: result.passed,
            total: result.total,
        }).then(() => {
            console.log(`💾 [Submit Route] Submission saved successfully.`);
        }).catch((err) =>
            console.error(`❌ [Submit Route] saveSubmission failed:`, err.message)
        );
    }

    res.json(result);
});

/* ─────────────────────────────────────────
   POST /run
   Body: { problemId, code }

   Runs the code against SAMPLE (visible) test cases fetched from
   Firestore (problem_testcases/{problemId}.sampleTestCases).
   Does NOT use hidden test cases. Does NOT save to DB.

   Response:
   {
     success: bool,
     verdict: string,
     compileError?: string,        // only on Compile Error
     results: [
       {
         index:    number,
         input:    string,
         expected: string,
         got:      string,
         passed:   bool,
         verdict:  string,        // "Accepted" | "Wrong Answer" | "TLE" | "Runtime Error" | "Skipped"
         time:     string,        // e.g. "47ms"
       }
     ]
   }
───────────────────────────────────────── */
app.post("/run", authenticateToken, async (req, res) => {
    const { problemId, code, customInput, language } = req.body;
    const isCustom = customInput !== undefined && customInput !== null;
    const lang = language || "cpp";
    console.log(`\n▶️  [Run Route] problemId="${problemId}" code length=${code?.length ?? 0} isCustom=${isCustom} language=${lang}`);

    if (!problemId || !code) {
        return res.status(400).json({
            success: false,
            verdict: "Bad Request",
            message: "problemId and code are required",
        });
    }

    // 1. Fetch sample test cases from Firestore or build from customInput
    let sampleTestCases = [];
    let timeLimit = 2000;
    try {
        if (isCustom) {
            sampleTestCases = [{
                input: String(customInput).replace(/\\n/g, "\n"),
                output: "",
                structuredInput: null,
            }];

            const probSnap = await db.collection("problems").doc(problemId).get();
            if (probSnap.exists) {
                const pd = probSnap.data();
                if (pd.timeLimit != null) {
                    timeLimit = pd.timeLimit <= 60 ? pd.timeLimit * 1000 : pd.timeLimit;
                }
            }
        } else {
            const [tcSnap, probSnap] = await Promise.all([
                db.collection("problem_testcases").doc(problemId).get(),
                db.collection("problems").doc(problemId).get(),
            ]);

            if (!tcSnap.exists) {
                return res.status(404).json({
                    success: false,
                    verdict: "Not Found",
                    message: `No test cases found for problem "${problemId}"`,
                });
            }

            const raw = tcSnap.data().sampleTestCases ?? [];
            sampleTestCases = raw.map(tc => ({
                input:  String(tc.input  ?? "").replace(/\\n/g, "\n"),
                output: String(tc.output ?? "").replace(/\\n/g, "\n"),
                structuredInput: tc.structuredInput ?? tc.structured_input ?? null,
            }));

            if (probSnap.exists) {
                const pd = probSnap.data();
                if (pd.timeLimit != null) {
                    timeLimit = pd.timeLimit <= 60 ? pd.timeLimit * 1000 : pd.timeLimit;
                }
            }

            if (sampleTestCases.length === 0) {
                return res.status(404).json({
                    success: false,
                    verdict: "Not Found",
                    message: "No sample test cases configured for this problem.",
                });
            }
        }
    } catch (err) {
        console.error("[Run Route] Firestore error:", err.message);
        return res.status(500).json({
            success: false,
            verdict: "Internal Error",
            message: err.message,
        });
    }

    // 2. Compile
    let compileResult;
    let spawnCmd;
    let spawnArgs;
    try {
        const { compile, command, args } = getLanguageConfig(lang);
        compileResult = await compile(code);
        if (!compileResult.success) {
            return res.json({
                success: false,
                verdict: compileResult.verdict,
                compileError: compileResult.output,
                results: [],
            });
        }
        spawnCmd = command(compileResult);
        spawnArgs = args(compileResult);
    } catch (err) {
        return res.status(400).json({
            success: false,
            verdict: "Bad Request",
            message: err.message
        });
    }

    // 3. Run each test case
    const results = [];
    let earlyExit = false;

    try {
        for (let i = 0; i < sampleTestCases.length; i++) {
            const tc = sampleTestCases[i];
            const start = Date.now();
            const runResult = await runCode(spawnCmd, spawnArgs, lang, tc.input, timeLimit);
            const elapsed = Date.now() - start;

            const got      = runResult.output != null ? runResult.output.trim() : "";
            const expected = tc.output.trim();
            const passed   = isCustom ? runResult.success : (runResult.success && got === expected);

            results.push({
                index:    i + 1,
                input:    tc.input,
                expected: isCustom ? null : tc.output,
                structuredInput: tc.structuredInput ?? null,
                got:      runResult.success ? runResult.output : (runResult.output || ""),
                passed,
                verdict:  isCustom
                    ? (runResult.success ? "Finished" : runResult.verdict)
                    : (passed ? "Accepted" : (runResult.success ? "Wrong Answer" : runResult.verdict)),
                time:     `${elapsed}ms`,
                executionTime: elapsed,
                isCustom
            });

            // On TLE / Runtime Error, skip remaining cases
            if (!runResult.success) {
                for (let j = i + 1; j < sampleTestCases.length; j++) {
                    results.push({
                        index:    j + 1,
                        input:    sampleTestCases[j].input,
                        expected: sampleTestCases[j].output,
                        structuredInput: sampleTestCases[j].structuredInput ?? null,
                        got:      "",
                        passed:   false,
                        verdict:  "Skipped",
                        time:     "—",
                    });
                }
                earlyExit = true;
                break;
            }
        }
    } finally {
        if (compileResult && compileResult.submissionDir) {
            cleanup(compileResult.submissionDir);
        }
    }

    const allPassed   = results.every(r => r.passed);
    const firstFailed = results.find(r => !r.passed);

    return res.json({
        success: allPassed,
        verdict: isCustom
            ? (allPassed ? "Finished" : (firstFailed?.verdict ?? "Runtime Error"))
            : (allPassed ? "All Samples Passed" : (firstFailed?.verdict ?? "Wrong Answer")),
        results,
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Compiler server running on port ${PORT}`);
});

// ── BullMQ worker ─────────────────────────────────────────────────────────────
// Starts alongside the HTTP server. All execution logic stays in services/.
require('./src/worker');
```

---

### File: `Compiler_Server/src/worker.js`

**Purpose:** BullMQ worker listening on the `submissions` queue (concurrency=2), executing code via `judgeCode`, and pushing evaluated results onto the `results` queue for consumption by Realtime Server.

```javascript
require('dotenv').config();
const { Worker, Queue } = require('bullmq');
const judgeCode = require('../services/judgeCode');

// ── BullMQ connection options ─────────────────────────────────────────────────
// Supports both plain redis:// (local) and Upstash rediss:// (TLS, cloud).
// BullMQ manages its own internal Redis connections; we pass options rather
// than a shared ioredis instance so it can control blocking reads itself.
const redisUrl = process.env.REDIS_URL || '';
let connection;
if (redisUrl.startsWith('rediss://') || redisUrl.startsWith('redis://')) {
  const parsed = new URL(redisUrl);
  connection = {
    host:     parsed.hostname,
    port:     Number(parsed.port) || (redisUrl.startsWith('rediss://') ? 6380 : 6379),
    password: parsed.password || undefined,
    username: parsed.username || undefined,
    tls:      redisUrl.startsWith('rediss://') ? {} : undefined,
  };
} else {
  // Legacy fallback: plain host + port env vars
  connection = {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
}

// ── Results queue (producer side) ─────────────────────────────────────────────
const resultsQueue = new Queue('results', {
  connection,
  defaultJobOptions: {
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

resultsQueue.on('error', (err) => {
  console.error('[worker] results queue error:', err.message);
});

// ── Submissions worker ────────────────────────────────────────────────────────
/**
 * Processes jobs from the "submissions" BullMQ queue.
 *
 * Expected job.data shape:
 * {
 *   jobId:     string,
 *   userId:    string,
 *   roomId:    string,
 *   language:  string,
 *   code:      string,
 *   problemId: string,
 * }
 *
 * Result pushed to "results" queue:
 * {
 *   jobId, userId, roomId,
 *   status, testsPassed, totalTests, executionTime
 * }
 */
const submissionsWorker = new Worker(
  'submissions',
  async (job) => {
    const { jobId, userId, roomId, language, code, problemId } = job.data;

    console.log(
      `\n[worker] 📥 Job received — jobId=${jobId} userId=${userId} ` +
      `roomId=${roomId} language=${language} problemId=${problemId}`
    );

    const startTime = Date.now();
    let judgeResult;

    try {
      // Delegate entirely to the existing judgeCode service — no logic changed
      judgeResult = await judgeCode(problemId, code, language);
    } catch (err) {
      console.error(`[worker] ❌ judgeCode threw for jobId=${jobId}:`, err.message);

      // Push an error result so the player always gets a response
      await resultsQueue.add('result', {
        jobId,
        userId,
        roomId,
        status:        'internal_error',
        testsPassed:   0,
        totalTests:    0,
        executionTime: Date.now() - startTime,
      });
      throw err; // re-throw so BullMQ marks the job as failed / retries
    }

    const executionTime = Date.now() - startTime;

    // Map judgeCode's verdict string to a normalised status token
    const statusMap = {
      'Accepted':       'accepted',
      'Wrong Answer':   'wrong_answer',
      'Time Limit Exceeded': 'tle',
      'Runtime Error':  'runtime_error',
      'Compile Error':  'compile_error',
    };
    const status = statusMap[judgeResult.verdict] ?? 'unknown';

    const resultPayload = {
      jobId,
      userId,
      roomId,
      status,
      testsPassed:   judgeResult.passed  ?? 0,
      totalTests:    judgeResult.total   ?? 0,
      executionTime,
    };

    await resultsQueue.add('result', resultPayload, { jobId });

    console.log(
      `[worker] ✅ Done — jobId=${jobId} status=${status} ` +
      `passed=${resultPayload.testsPassed}/${resultPayload.totalTests} ` +
      `time=${executionTime}ms`
    );
  },
  {
    connection,
    concurrency: 2, // limit parallel compilations to avoid CPU contention
  }
);

submissionsWorker.on('failed', (job, err) => {
  console.error(`[worker] ❌ Job ${job?.id} permanently failed: ${err.message}`);
});

submissionsWorker.on('error', (err) => {
  console.error('[worker] Worker error:', err.message);
});

console.log('[worker] 🚀 Listening on "submissions" queue (concurrency=2)');

module.exports = { submissionsWorker, resultsQueue };
```

---

### File: `Compiler_Server/problems/square-number.json`

**Purpose:** Sample problem definition test fixture demonstrating problem structure with time and memory limits and sample inputs/outputs.

```json
{
    "id": "square-number",
    "title": "Square Number",
    "timeLimit": 2000,
    "memoryLimit": 256,
    "testCases": [
        {
            "input": "5",
            "output": "25"
        },
        {
            "input": "10",
            "output": "100"
        },
        {
            "input": "7",
            "output": "49"
        },
        {
            "input": "8",
            "output": "49"
        }
    ]
}
```

<!-- SECTION 6: CROSS-SERVICE WORKFLOWS -->
## 6. Cross-Service Workflows

This section maps the complete end-to-end execution journeys across all four services (Frontend, Backend, Real-Time Server, and Compiler Server). Because the verbatim implementations of all source files are included in Sections 2 through 5, this section references those exact functions, event names, endpoints, and schemas without duplicating whole files.

---

### Workflow 1: Authentication & User Profile Provisioning

```mermaid
sequenceDiagram
    autonumber
    actor Player as User / Browser
    participant F as Frontend (AuthPage / AuthContext)
    participant FA as Firebase Auth
    participant B as Backend (server.js / routes/users.js)
    participant FS as Cloud Firestore (users collection)

    Player->>F: Clicks "Sign in with Google" or submits email/password form
    F->>FA: signInWithPopup(auth, googleProvider) or signInWithEmailAndPassword()
    FA-->>F: UserCredential + Firebase ID Token (JWT)
    F->>F: AuthContext onAuthStateChanged fires, stores user in React state
    F->>FA: user.getIdToken()
    F->>B: POST /api/users/init (Header: Authorization: Bearer <idToken>)
    B->>B: authenticateToken middleware verifies ID token via Firebase Admin SDK
    B->>FS: db.collection("users").doc(uid).get()
    alt User profile does not exist
        B->>FS: docRef.set({ uid, email, displayName, rating: 1200, matchesPlayed: 0, wins: 0, losses: 0, ties: 0, currentStreak: 0, maxStreak: 0, createdAt: serverTimestamp() })
        B-->>F: 201 Created { message: "User initialized", user: {...} }
    else User profile exists
        B-->>F: 200 OK { message: "User already exists", user: {...} }
    end
    F->>F: Navigation to /clash or /room
```

1. **Trigger & Credentials:** In [AuthPage.jsx](#frontend-logic-authpagejsx) and [AuthContext.jsx](#frontend-authcontextjsx), the client signs in through Firebase Auth SDK.
2. **Token Verification:** The client sends `POST ${API_URL}/api/users/init` with `Authorization: Bearer <token>`.
3. **Backend Middleware:** In [middlewares/auth.js](#file-code_duel_bsrcmiddlewaresauthjs), `admin.auth().verifyIdToken(token)` validates cryptographic signature and claims, attaching `req.user = decodedToken`.
4. **Database Initialization:** In [routes/users.js](#file-code_duel_bsrcroutesusersjs), the handler checks `users/{uid}` in Firestore. If missing, it seeds standard rating `1200`, `0` matches played, streaks, and timestamps.

---

### Workflow 2: Matchmaking & Dynamic Room Creation

```mermaid
sequenceDiagram
    autonumber
    actor P1 as Player 1 (Frontend)
    actor P2 as Player 2 (Frontend)
    participant RTS as Real-Time Server (Socket.IO + Matchmaker)
    participant R as Redis (Queue & Lua Script)
    participant B as Backend (/api/rooms/create-internal)
    participant FS as Cloud Firestore (rooms & problems)

    P1->>RTS: socket.emit("join-queue", { userId: "u1", rating: 1250 })
    RTS->>R: ZADD matchmaking:queue 1250 "u1", HSET matchmaking:players "u1" metadata
    Note over RTS,R: Tick loop runs findMatch() using ATOMIC_MATCH_SCRIPT every interval
    P2->>RTS: socket.emit("join-queue", { userId: "u2", rating: 1280 })
    RTS->>R: Evaluates Lua Script: abs(1280 - 1250) <= window
    R-->>RTS: Match found: [u1, u2]
    RTS->>B: POST /api/rooms/create-internal (Header: x-internal-secret)
    B->>B: verifyInternalSecret middleware validates internal shared secret
    B->>FS: Randomly picks problem from db.collection("problems")
    B->>FS: db.collection("rooms").add({ status: "waiting", participants: { u1, u2 }, problemId, ... })
    B-->>RTS: 201 Created { roomId, problemId, ... }
    RTS->>RTS: socket1.join(roomId), socket2.join(roomId)
    RTS-->>P1: socket.emit("match-found", { roomId, problemId, opponent: u2Info })
    RTS-->>P2: socket.emit("match-found", { roomId, problemId, opponent: u1Info })
    P1->>P1: navigate("/duel/" + roomId)
    P2->>P2: navigate("/duel/" + roomId)
```

1. **Queue Enrolment:** In [ClashNowPage.jsx](#frontend-logic-clashnowpagejsx), player calls `socket.emit('join-queue', { userId, rating })`.
2. **Atomic Lua Matchmaking:** In [Realtime_Server/src/matchmaker/queue.js](#file-realtime_serversrcmatchmakerqueuejs), `ATOMIC_MATCH_SCRIPT` runs atomically on Redis, searching a sorted set `matchmaking:queue` around `[rating - window, rating + window]` while expanding the search window up to `QUEUE_MAX_RANGE` (500).
3. **Internal Room Provisioning:** Real-Time Server calls Backend via [src/http/backend.js](#file-realtime_serversrchttpbackendjs) `POST /api/rooms/create-internal` with `x-internal-secret`.
4. **Backend Firestore Setup:** In [Code_Duel_B/src/routes/rooms.js](#file-code_duel_bsrcroutesroomsjs), `create-internal` validates `INTERNAL_SECRET`, selects a problem from Firestore `problems`, creates `rooms/{roomId}`, and returns the room document.
5. **Client Notification:** Socket handlers emit `match-found` payload to both sockets. Clients navigate to `/duel/:roomId`.

---

### Workflow 3: In-Duel Live Synchronization (Code & Tests)

```mermaid
sequenceDiagram
    autonumber
    actor P1 as Player 1 (Local)
    participant RTS as Real-Time Server (Socket.IO)
    actor P2 as Player 2 (Opponent)

    P1->>RTS: socket.emit("join-room", { roomId, userId })
    P2->>RTS: socket.emit("join-room", { roomId, userId })
    RTS-->>P1: socket.to(roomId).emit("user-connected", { userId })
    
    loop Realtime Typing (Debounced)
        P1->>RTS: socket.emit("code-change", { roomId, code, language })
        RTS-->>P2: socket.to(roomId).emit("code-update", { code, language })
    end

    loop Sample Test Execution
        P1->>RTS: socket.emit("test-update", { roomId, passed, total })
        RTS-->>P2: socket.to(roomId).emit("opponent-test-update", { passed, total })
    end
```

1. **Room Association:** In [DuelPage.jsx](#frontend-logic-duelpagejsx), client mounts and calls `socket.emit('join-room', { roomId, userId })`.
2. **Opponent Code Broadcasting:** Every editor change emits `code-change` with current code and language. In [Realtime_Server/src/socket/index.js](#file-realtime_serversrcsocketindexjs), the server relays `code-update` to the opponent in `roomId`.
3. **Live Progress Feedback:** As tests pass or fail during runs, `test-update` notifies the opponent via `opponent-test-update`, providing real-time competitive awareness.

---

### Workflow 4: Code Execution & Test Case Evaluation

#### A. Interactive Sample Runs (`POST /run`)

```mermaid
sequenceDiagram
    autonumber
    actor P as Player (Frontend Duel/Practice)
    participant CS as Compiler Server (server.js)
    participant FS as Firestore (problem_testcases)
    participant Bin as Compiler / Runtime (gcc, g++, javac, python)

    P->>CS: POST /run { problemId, code, language, customInput } (Auth: Bearer <token>)
    CS->>CS: authenticateToken verifies Bearer token
    alt Custom Input Provided
        CS->>CS: Use single custom test case
    else Standard Run
        CS->>FS: db.collection("problem_testcases").doc(problemId).get()
        FS-->>CS: Returns sampleTestCases array [{ input, output, structuredInput }]
    end
    CS->>CS: getLanguageConfig(language).compile(code)
    CS->>Bin: Spawns compilation process (e.g. g++ -std=c++17 main.cpp -o main.exe)
    Bin-->>CS: Compilation succeeds or returns stderr
    alt Compilation Failure
        CS-->>P: 200 OK { success: false, verdict: "Compile Error", compileError: stderr, results: [] }
    else Compilation Success
        loop For each sample test case
            CS->>Bin: spawn(exePath, args), writes input to stdin, sets timeout
            Bin-->>CS: stdout output, execution time
            CS->>CS: Compares stdout.trim() === expected.trim()
        end
        CS->>CS: Cleans up temp/<uuid> folder
        CS-->>P: 200 OK { success: bool, verdict: string, results: [...] }
    end
```

1. **Request:** Client calls `POST ${COMPILER_URL}/run` with Firebase Auth token.
2. **Test Retrieval:** [Compiler_Server/server.js](#file-compiler_serverserverjs) reads `sampleTestCases` from Firestore `problem_testcases/{problemId}`.
3. **Compilation:** In [Compiler_Server/services/languageConfig.js](#file-compiler_serverserviceslanguageconfigjs), the code is compiled into a sandbox folder `temp/<uuid>`.
4. **Execution & Comparison:** In [Compiler_Server/services/runCode.js](#file-compiler_serverservicesruncodejs), child processes execute with `stdin` pipes and enforced timeouts. Output is compared verbatim with expected sample output.
5. **Cleanup:** Temporary files are deleted in a `finally` block via `fs.rmSync`.

---

#### B. Ranked Submissions & Asynchronous BullMQ Grading (`POST /submit` & Worker)

```mermaid
sequenceDiagram
    autonumber
    actor P as Player (DuelPage)
    participant RTS as Real-Time Server
    participant BQ as Redis BullMQ (submissions queue)
    participant CW as Compiler Worker (src/worker.js)
    participant J as judgeCode (services/judgeCode.js)
    participant FS as Firestore (hidden test cases & submissions)
    participant RQ as Redis BullMQ (results queue)
    participant RW as Realtime Result Worker (src/queue/resultWorker.js)

    alt Direct HTTP Path
        P->>CW: POST /submit { problemId, code, language }
        CW->>J: judgeCode(problemId, code, language)
        J->>FS: Reads problem_testcases/{problemId}.hiddenTestCases
        J->>J: Compiles & executes against all hidden test cases
        J-->>CW: Verdict: "Accepted" | "Wrong Answer" | "TLE" | "Runtime Error"
        CW->>FS: saveSubmission({ userId, problemId, verdict, passed, total })
        CW-->>P: 200 OK { success, verdict, passed, total }
    else Asynchronous Socket + BullMQ Path
        P->>RTS: socket.emit("submit-code", { roomId, userId, language, code, problemId })
        RTS->>BQ: enqueueSubmission({ jobId, userId, roomId, language, code, problemId })
        BQ->>CW: Worker picks up job (concurrency = 2)
        CW->>J: judgeCode(problemId, code, language)
        J-->>CW: judgeResult { verdict, passed, total }
        CW->>RQ: resultsQueue.add("result", { jobId, userId, roomId, status, testsPassed, totalTests, executionTime })
        RQ->>RW: Result Worker receives payload
        RW->>RTS: io.to(roomId).emit("submission-result", resultPayload)
        RTS-->>P: Receives final verdict via Socket
    end
```

1. **Submission Ingestion:** Either submitted directly via HTTP `/submit` or enqueued through BullMQ `submissions` via [Realtime_Server/src/queue/producer.js](#file-realtime_serversrcqueueproducerjs).
2. **Hidden Test Evaluation:** [Compiler_Server/services/judgeCode.js](#file-compiler_serverservicesjudgecodejs) retrieves hidden test cases from Firestore `problem_testcases/{problemId}`.
3. **Execution Loop:** Evaluates every hidden test case sequentially. Aborts immediately on first mismatch (Wrong Answer), timeout (Time Limit Exceeded), or crash (Runtime Error).
4. **Result Delivery:** Pushes normalized results to the BullMQ `results` queue. [Realtime_Server/src/queue/resultWorker.js](#file-realtime_serversrcqueueresultworkerjs) consumes the result and emits `submission-result` to the match room.

---

### Workflow 5: Match Completion, ELO Rating Updates & Stats Sync

```mermaid
sequenceDiagram
    autonumber
    actor P as Player (Frontend)
    participant B as Backend (/api/matches/complete)
    participant RTS as Real-Time Server (/internal/match-result)
    participant EQ as BullMQ (elo-updates queue)
    participant EW as ELO Worker (src/queue/eloWorker.js)
    participant FS as Cloud Firestore (matches & users)

    P->>B: POST /api/matches/complete { roomId, winnerId, loserId, isTie, surrender, p1Stats, p2Stats }
    B->>FS: db.collection("rooms").doc(roomId).update({ status: "finished" })
    B->>FS: db.collection("matches").add({ matchId, participantIds: [p1, p2], winnerId, loserId, isTie, completedAt: serverTimestamp() })
    B->>RTS: POST /internal/match-result (Header: x-internal-secret)
    RTS->>EQ: enqueueEloUpdate({ matchId, playerA: { id: p1 }, playerB: { id: p2 }, outcome })
    RTS-->>B: 200 OK { queued: true }
    B-->>P: 200 OK { success: true, matchId }

    Note over EQ,EW: Asynchronous Rating Processing
    EQ->>EW: eloWorker consumes elo-update job
    EW->>FS: Reads playerA and playerB current rating from users/{id}
    EW->>EW: calculateElo(ratingA, ratingB, outcome, kFactor)
    EW->>B: POST /api/users/update-ratings-internal (Header: x-internal-secret, ratings & stats)
    B->>FS: db.runTransaction(updates users/{p1} and users/{p2} ratings, streaks, wins, losses)
    EW->>RTS: Emits match-over with updated ratings to socket room
```

1. **Completion Trigger:** In [DuelPage.jsx](#frontend-logic-duelpagejsx), upon winning submission, surrender, or duel timeout, the client invokes `POST ${API_URL}/api/matches/complete`.
2. **Match Finalization:** [Code_Duel_B/src/routes/matches.js](#file-code_duel_bsrcroutesmatchesjs) flags the room as finished, archives the record into `matches/{matchId}`, and fires `POST ${REALTIME_URL}/internal/match-result` with `x-internal-secret`.
3. **BullMQ ELO Calculation:** In [Realtime_Server/src/queue/eloWorker.js](#file-realtime_serversrcqueueeloworkerjs), the worker calculates updated ratings using the FIDE formula:
   $$R' = R + K \times (S - E)$$
   where $E = \frac{1}{1 + 10^{(R_{opponent} - R_{player}) / 400}}$, with dynamic $K=32$ for players with fewer than 30 matches, and $K=16$ for veteran players.
4. **Internal Stats Persistence:** The worker calls Backend route `POST /api/users/update-ratings-internal`. In [Code_Duel_B/src/routes/users.js](#file-code_duel_bsrcroutesusersjs), an atomic Firestore transaction writes updated ratings, streak counters, and win/loss records.

---

<!-- SECTION 7: CONFIGURATION AND SHARED CONTRACTS -->
## 7. Configuration and Shared Contracts

### 7.1 Environment Variables Configuration

| Service | Variable Name | Purpose | Example / Default Value |
|---|---|---|---|
| **Frontend** (`Code_Duel_F`) | `VITE_FIREBASE_API_KEY` | Public Firebase web client API key | `AIzaSy...` |
| | `VITE_FIREBASE_AUTH_DOMAIN` | Firebase Authentication domain | `codeduel-32bf0.firebaseapp.com` |
| | `VITE_FIREBASE_PROJECT_ID` | Google Cloud / Firebase project ID | `codeduel-32bf0` |
| | `VITE_FIREBASE_STORAGE_BUCKET` | Firebase storage bucket | `codeduel-32bf0.firebasestorage.app` |
| | `VITE_FIREBASE_MESSAGING_SENDER_ID` | Cloud messaging sender ID | `227343816198` |
| | `VITE_FIREBASE_APP_ID` | Firebase web client application ID | `1:227343816198:web:...` |
| | `VITE_FIREBASE_MEASUREMENT_ID` | Optional Google Analytics ID | `G-7CMZXKXYRC` |
| | `VITE_API_URL` | Base HTTP URL for the Backend service | `http://localhost:4000` |
| | `VITE_REALTIME_URL` | Base Socket.IO / HTTP URL for Real-Time Server | `http://localhost:3001` |
| | `VITE_COMPILER_URL` | Base HTTP URL for the Compiler Server | `http://localhost:3005` (or `3000`) |
| **Backend** (`Code_Duel_B`) | `PORT` | HTTP port on which the Express server listens | `4000` |
| | `CORS_ORIGINS` | Comma-separated list of allowed frontend origins | `http://localhost:5173,https://code-duel-f.vercel.app` |
| | `FIREBASE_SERVICE_ACCOUNT_PATH` | Path to Firebase Admin service account JSON file | `./firebase-service-account.json` |
| | `FIREBASE_SERVICE_ACCOUNT_JSON` | Inline JSON string containing service account credentials | `{"type":"service_account",...}` |
| | `INTERNAL_SECRET` | Secret token used to authenticate Realtime $\leftrightarrow$ Backend calls | `codeduel-internal-2024-change-me-to-random` |
| | `REALTIME_URL` | Base URL of Real-Time Server for inter-service HTTP requests | `http://localhost:3001` |
| | `QUEUE_BASE_RANGE` | Initial matchmaking rating tolerance window ($\pm$) | `150` |
| | `QUEUE_RANGE_EXPANSION` | Additional rating tolerance added every 30s | `50` |
| | `QUEUE_MAX_RANGE` | Maximum cap on matchmaking rating difference | `500` |
| | `DUEL_DURATION_SEC` | Default duration of ranked match in seconds | `1800` (30 minutes) |
| **Real-Time Server** (`Realtime_Server`) | `PORT` | HTTP and WebSocket port | `3001` |
| | `REDIS_URL` | Redis connection URI (supports `redis://` or `rediss://` for TLS) | `redis://127.0.0.1:6379` |
| | `REDIS_HOST` | Fallback Redis hostname if `REDIS_URL` not specified | `127.0.0.1` |
| | `REDIS_PORT` | Fallback Redis port | `6379` |
| | `COMPILER_REDIS_URL` | Redis URI used for connecting to BullMQ compiler queues | `redis://127.0.0.1:6379` |
| | `BACKEND_URL` | Base URL of Backend for room creation & rating updates | `http://localhost:4000` |
| | `INTERNAL_SECRET` | Shared secret token matching Backend `INTERNAL_SECRET` | `codeduel-internal-2024-change-me-to-random` |
| | `CORS_ORIGINS` | Comma-separated list of allowed origins for Socket.IO | `http://localhost:5173,https://code-duel-f.vercel.app` |
| | `UPSTASH_REDIS_REST_URL` | Optional Upstash REST URL | `https://<tenant>.upstash.io` |
| | `UPSTASH_REDIS_REST_TOKEN` | Optional Upstash REST auth token | Redacted |
| **Compiler Server** (`Compiler_Server`) | `PORT` | HTTP port on which the compiler server listens | `3000` (or `3005`) |
| | `CORS_ORIGINS` | Comma-separated list of allowed origins | `http://localhost:5173,https://code-duel-f.vercel.app` |
| | `REDIS_URL` | Redis URI for BullMQ worker connections | `redis://localhost:6379` |
| | `FIREBASE_SERVICE_ACCOUNT_PATH` | Path to service account file | `./firebase-service-account.json` |
| | `FIREBASE_SERVICE_ACCOUNT_JSON` | Inline JSON string containing service account credentials | `{"type":"service_account",...}` |
| | `GCC_PATH` | Executable path for C compiler (gcc) | `gcc` |
| | `GXX_PATH` | Executable path for C++ compiler (g++) | `g++` |
| | `JAVAC_PATH` | Executable path for Java compiler (javac) | `javac` |
| | `JAVA_PATH` | Executable path for Java runtime (java) | `java` |
| | `PYTHON_PATH` | Executable path for Python interpreter (python3) | `python` / `python3` |

---

### 7.2 Firestore Security Rules (`firestore.rules`)

**File:** `firestore.rules` (Workspace Root)  
**Purpose:** Verbatim security rules enforced by Cloud Firestore on all client SDK operations.

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    // ── Users ──
    match /users/{userId} {
      allow read: if request.auth != null;
      allow write: if request.auth != null && request.auth.uid == userId;
    }

    // ── Problems ──
    match /problems/{problemId} {
      allow read: if request.auth != null;
      allow write: if false; // admin-only via backend SDK
    }

    // ── Problem Test Cases ──
    match /problem_testcases/{problemId} {
      allow read: if false; // backend only
      allow write: if false;
    }

    // ── Rooms (lobbies + active matches) ──
    match /rooms/{roomId} {
      allow read: if request.auth != null;
      // Create: any authenticated user
      allow create: if request.auth != null;
      // Update: only current participants or joining players
      allow update: if request.auth != null &&
        (resource.data.participants[request.auth.uid] != null ||
         request.resource.data.participants[request.auth.uid] != null);
      // Delete: only the creator (for lobby cleanup)
      allow delete: if request.auth != null &&
        request.auth.uid == resource.data.creatorId;
    }

    // ── Matches (permanent completed match records) ──
    match /matches/{matchId} {
      // Read: only participants of the match
      allow read: if request.auth != null &&
        request.auth.uid in resource.data.participantIds;
      // Create: any authenticated user (client writes on match completion)
      allow create: if request.auth != null &&
        request.auth.uid in request.resource.data.participantIds;
      // No updates or deletes from client
      allow update, delete: if false;
    }

    // ── Submissions ──
    match /submissions/{submissionId} {
      allow read: if request.auth != null &&
        request.auth.uid == resource.data.userId;
      allow write: if false; // backend only
    }
  }
}
```

---

### 7.3 Multi-Service Workspace Launcher & Management Scripts

#### Root `package.json`

```json
{
  "name": "codeduel-workspace",
  "version": "1.0.0",
  "description": "CodeDuel multi-service launcher",
  "scripts": {
    "redis": "powershell -ExecutionPolicy Bypass -File ./scripts/start-redis.ps1",
    "backend": "cd Code_Duel_B && npm run dev",
    "realtime": "cd Realtime_Server && npm run dev",
    "compiler": "cd Compiler_Server && npm start",
    "frontend": "cd Code_Duel_F && npm run dev",
    "start": "concurrently -k -p \"[{name}]\" -n \"REDIS,BACKEND,REALTIME,COMPILER,FRONTEND\" -c \"red.bold,blue.bold,yellow.bold,magenta.bold,cyan.bold\" \"npm run redis\" \"npm run backend\" \"npm run realtime\" \"npm run compiler\" \"npm run frontend\"",
    "dev": "npm run start",
    "stop": "powershell -ExecutionPolicy Bypass -File ./scripts/stop-all.ps1"
  },
  "devDependencies": {
    "concurrently": "^9.2.4"
  }
}
```

#### File: `scripts/start-redis.ps1`

```powershell
# Locate redis-server
$nativeRedis = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter "redis-server.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName

if ($nativeRedis -and (Test-Path $nativeRedis)) {
    Write-Host "[Redis Launcher] Starting native Windows Redis: $nativeRedis" -ForegroundColor Green
    & $nativeRedis --bind 127.0.0.1 --port 6379 --protected-mode no
} elseif (Get-Command redis-server -ErrorAction SilentlyContinue) {
    Write-Host "[Redis Launcher] Starting redis-server from PATH" -ForegroundColor Green
    redis-server --bind 127.0.0.1 --port 6379 --protected-mode no
} else {
    Write-Host "[Redis Launcher] Falling back to WSL Redis..." -ForegroundColor Yellow
    wsl -u root -d Ubuntu-22.04 redis-server --bind 0.0.0.0 --port 6379 --protected-mode no
}
```

#### File: `scripts/stop-all.ps1`

```powershell
$ports = @(4000, 3001, 3005, 5173, 6379)
Write-Host "Stopping all CodeDuel services on ports: $($ports -join ', ')..." -ForegroundColor Yellow

foreach ($port in $ports) {
    try {
        $connections = Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue
        if ($connections) {
            $pids = $connections | Select-Object -ExpandProperty OwningProcess -Unique
            foreach ($p in $pids) {
                if ($p -and $p -ne 0) {
                    $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
                    if ($proc) {
                        Write-Host "Killing process '$($proc.ProcessName)' (PID $p) on port $port" -ForegroundColor Cyan
                        Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
                    }
                }
            }
        }
    } catch {
        # Ignore port check errors
    }
}

Write-Host "All CodeDuel services stopped successfully." -ForegroundColor Green
```

---

<!-- SECTION 8: COVERAGE AND EXCLUSIONS -->
## 8. Coverage and Exclusions

### 8.1 Inventory of Included Files

| Service / Area | Original File Path | Coverage Type | Rationale |
|---|---|---|---|
| **Root Workspace** | `package.json` | Verbatim Complete | Defines multi-service concurrently runner script commands |
| | `firestore.rules` | Verbatim Complete | Defines security boundaries and access permissions across all collections |
| | `scripts/start-redis.ps1` | Verbatim Complete | Redis startup logic supporting native WinGet, system PATH, and WSL fallback |
| | `scripts/stop-all.ps1` | Verbatim Complete | Graceful port cleanup across ports 4000, 3001, 3005, 5173, and 6379 |
| **Frontend** (`Code_Duel_F`) | `src/App.jsx` | Verbatim Logic | Application routes, route guards, and layout hierarchy |
| | `src/config/firebase.js` | Verbatim Complete | Firebase Web SDK initialization and Auth/Firestore instances |
| | `src/context/AuthContext.jsx` | Verbatim Complete | Global authentication state, tokens, user initialization API trigger |
| | `src/components/ProtectedRoute.jsx` | Verbatim Complete | Authentication route guard redirecting unauthenticated users |
| | `src/hooks/useProblem.js` | Verbatim Complete | Firestore listener for real-time problem document hydration |
| | `src/hooks/useSocket.js` | Verbatim Complete | Socket.IO client singleton lifecycle and connection status |
| | `src/constants/languages.js` | Verbatim Complete | Supported language identifiers, Monoco editor IDs, and display labels |
| | `src/constants/starterTemplates.js` | Verbatim Complete | Boilerplate starting templates across C, C++, Java, and Python |
| | `src/pages/AuthPage.jsx` | Verbatim Logic | Email/password auth, Google popup auth, and error state transitions |
| | `src/pages/ClashNowPage.jsx` | Verbatim Logic | Matchmaking queue socket emission, search timer, and room navigation |
| | `src/pages/DuelPage.jsx` | Verbatim Logic | Dual code editors, test execution, socket sync, run/submit, surrender, victory modal |
| | `src/pages/RoomPage.jsx` | Verbatim Logic | Custom room lobby, participant management, problem selection, start duel |
| | `src/pages/PracticePage.jsx` | Verbatim Logic | Solo coding environment, custom input execution, problem test verification |
| **Backend** (`Code_Duel_B`) | `src/server.js` | Verbatim Complete | Express entry point and port listener |
| | `src/app.js` | Verbatim Complete | Express middleware setup, CORS configuration, route mounting, 404 & error handlers |
| | `src/config/firebase.js` | Verbatim Complete | Firebase Admin SDK initialization supporting file paths & inline credentials |
| | `src/middlewares/auth.js` | Verbatim Complete | Bearer token verification using Firebase Admin Auth |
| | `src/middlewares/internalAuth.js` | Verbatim Complete | `x-internal-secret` validation for inter-service communication |
| | `src/routes/problems.js` | Verbatim Complete | Problem retrieval (`GET /api/problems`, `GET /:id`, `GET /random`) |
| | `src/routes/matches.js` | Verbatim Complete | Match retrieval & completion (`GET /api/matches/:id`, `POST /complete`) |
| | `src/routes/rooms.js` | Verbatim Complete | Room lifecycle (`POST /`, `GET /:id`, `POST /:id/join`, `POST /create-internal`) |
| | `src/routes/submissions.js` | Verbatim Complete | Submission queries by user or problem (`GET /api/submissions`) |
| | `src/routes/users.js` | Verbatim Complete | Profile initialization, stats update, rating updates (`/init`, `/stats`, `/update-ratings-internal`) |
| **Real-Time Server** (`Realtime_Server`) | `redis/client.js` | Verbatim Complete | ioredis client singleton with TLS support for Upstash |
| | `src/index.js` | Verbatim Complete | Express HTTP server, Socket.IO server, internal match result endpoint |
| | `src/elo/index.js` | Verbatim Complete | ELO logistic formula, expected score calculations, dynamic K-factor |
| | `src/http/backend.js` | Verbatim Complete | Internal HTTP client making signed requests to Backend |
| | `src/matchmaker/queue.js` | Verbatim Complete | Redis sorted set queue operations and atomic Lua matchmaking script |
| | `src/matchmaker/index.js` | Verbatim Complete | Periodic queue polling and room provisioning coordinator |
| | `src/queue/producer.js` | Verbatim Complete | BullMQ job producers (`submissions` and `elo-updates`) |
| | `src/queue/eloWorker.js` | Verbatim Complete | BullMQ worker consuming ELO updates and updating player stats via Backend |
| | `src/queue/resultWorker.js` | Verbatim Complete | BullMQ worker consuming compiler results and broadcasting to Socket.IO |
| | `src/socket/index.js` | Verbatim Complete | Complete Socket.IO connection lifecycle, room joining, code syncing, and submissions |
| **Compiler Server** (`Compiler_Server`) | `redis/client.js` | Verbatim Complete | ioredis client singleton for BullMQ connection handling |
| | `services/firebaseAdmin.js` | Verbatim Complete | Firebase Admin SDK singleton for Firestore access |
| | `services/auth.js` | Verbatim Complete | Express Bearer token authentication middleware |
| | `services/fetchProblem.js` | Verbatim Complete | Hidden test cases reader from Firestore `problem_testcases` |
| | `services/saveSubmission.js` | Verbatim Complete | Firestore persistence helper for judged submissions |
| | `services/compileC.js` | Verbatim Complete | C compilation using gcc `-std=c17` into native binary |
| | `services/compileCpp.js` | Verbatim Complete | C++ compilation using g++ `-std=c++17` into native binary with Docker mode |
| | `services/compileJava.js` | Verbatim Complete | Java compilation using javac and execution arguments |
| | `services/compilePython.js` | Verbatim Complete | Python syntax checking via `py_compile` |
| | `services/languageConfig.js` | Verbatim Complete | Central language dispatch registry (C, C++, Java, Python) |
| | `services/runCode.js` | Verbatim Complete | Child process execution manager with stdin piping, timeouts, and signal killing |
| | `services/sandbox.js` | Verbatim Complete | Unified sandbox seam with Docker execution and host process fallback |
| | `services/dockerManager.js` | Verbatim Complete | Docker container manager with language pools, auto-healing watchdog, and cgroups |
| | `services/judgeCode.js` | Verbatim Complete | Complete judging pipeline orchestrating compile, test case loop, and directory cleanup |
| | `docker-compose.yml` | Verbatim Complete | Production Compose file launching persistent language sandbox runners |
| | `DOCKER_SANDBOX_ARCHITECTURE.md` | Verbatim Complete | Production container specifications and alternatives analysis |
| | `server.js` | Verbatim Complete | HTTP server exposing `/health`, `/submit`, `/run`, and launching BullMQ worker |
| | `src/worker.js` | Verbatim Complete | BullMQ worker consuming `submissions` queue and writing to `results` queue |
| | `problems/square-number.json`| Verbatim Complete | Problem schema test fixture demonstrating time/memory limits and test cases |
| **Production Hardening Additions** | `Code_Duel_B/src/middlewares/internalAuth.js` | Verbatim Complete | HMAC-SHA256 signature generator & verification middleware with nonce replay prevention |
| | `Code_Duel_B/src/middlewares/rateLimiter.js` | Verbatim Complete | Redis-backed fixed-window rate limiter with in-memory fallback |
| | `Code_Duel_B/src/jobs/roomSweeper.js` | Verbatim Complete | Automated cron job sweeping abandoned waiting and inactive active rooms |
| | `Code_Duel_B/src/routes/internalRooms.js` | Verbatim Complete | Inter-service endpoints for player disconnects, reconnects, and forfeit timeouts |
| | `Realtime_Server/src/middlewares/internalAuth.js` | Verbatim Complete | Internal authentication middleware verifying signed backend communications |
| | `Realtime_Server/src/socket/disconnectHandler.js` | Verbatim Complete | Disconnect / reconnect grace coordinator notifying opponent and scheduling jobs |
| | `Realtime_Server/src/queue/disconnectQueue.js` | Verbatim Complete | BullMQ delayed queue for 30s disconnect grace period |
| | `Realtime_Server/src/queue/disconnectWorker.js` | Verbatim Complete | BullMQ worker executing forfeit and match resolution on grace expiration |
| | `scripts/test-phase1.js` - `test-phase6-docker.js` | Verbatim Complete | Unit and integration test suites validating Phases 1 through 6 |
| | `scripts/test-all-phases.js` | Verbatim Complete | Master test runner orchestrating all test suites across the monorepo |

---

### 8.2 Inventory of Intentional Exclusions

| Excluded Item | Reason for Exclusion |
|---|---|
| `node_modules/` across all 4 services | Third-party vendor dependencies; not part of repository application source code. |
| `package-lock.json` across all 4 services | Generated dependency lockfiles containing dependency hashes and resolution trees. |
| `.git/` folder | Version control database and commit history. |
| `dist/` in `Code_Duel_F` | Generated production build bundles. |
| Purely presentational CSS/Tailwind classes | Excluded in strict accordance with the frontend logic extraction instructions; visual layout styles do not affect application logic. |
| HTML markup & SVG icons | Purely visual decorative elements containing no business logic, routing, or state transitions. |
| Real secret credentials in `.env` files | Service account private keys and active auth tokens were redacted for security; environment variable names, usages, and schemas are fully preserved in Section 7. |

---

### 8.3 Completeness and Fidelity Verification

- [x] **All 4 services included:** Frontend (`Code_Duel_F`), Backend (`Code_Duel_B`), Real-Time Server (`Realtime_Server`), and Compiler Server (`Compiler_Server`).
- [x] **No omitted logic:** Zero usage of `...`, `implementation omitted`, or `rest of code` placeholders.
- [x] **Verbatim implementations:** Function bodies, conditions, loops, variables, socket events, error handlers, and imports are preserved exactly.
- [x] **All cross-service workflows traced:** Authentication, Queue Matchmaking, In-Duel Code Sync, Code Execution & Grading, and ELO Rating Finalization are traced and linked.
- [x] **Production Hardening Documented:** Phases 1–6 complete with Docker sandboxing, rate limiting, room sweeping, disconnect grace, and dynamic ELO expansion.
- [x] **Single consolidated artifact:** Exactly one self-contained Markdown file located at `c:\Desktop\Coded\PROJECT_CONTEXT.md`.

---

<!-- SECTION 9: PRODUCTION HARDENING & DOCKER SANDBOX ARCHITECTURE -->
## 9. Production Hardening & Sandbox Containerization (Phases 1–6)

Between Phases 1 and 6, the CodeDuel monorepo underwent full production hardening across security, reliability, scalability, and sandboxing:

### 9.1 Phase 1 — Cryptographic Inter-Service Security & Rate Limiting
- **HMAC-SHA256 Request Signing**: Replaced plaintext `x-internal-secret` headers with cryptographic signatures:
  - Headers: `x-internal-signature`, `x-internal-timestamp`, `x-internal-nonce`.
  - Canonicalization: Method, path, timestamp, nonce, and sorted deterministic JSON body hash (`canonicalStringify`).
  - Clock Drift Check: Rejects requests older than 30 seconds (`|Date.now() - timestamp| > 30000`).
  - Replay Attack Mitigation: Single-use nonces cached in Redis with a 60-second TTL via `SET nonce:{nonce} 1 EX 60 NX`.
- **Authoritative Match Finalization**:
  - `POST /api/matches/complete` loads the authoritative `rooms/{roomId}` document from Firestore.
  - Verifies that the reported winner or draw precisely matches the participants in the room. If inconsistent or completed already, returns `409 Conflict`.
- **Redis-Backed Rate Limiting**:
  - Fixed-window atomic increment in Redis (`INCR` + `EXPIRE`).
  - Limits applied to submission routes (`/api/submit`, `/api/run`) and Socket.IO connection handshakes.
  - Graceful in-memory fallback if Redis is unavailable.

### 9.2 Phase 2 — Room Creation Idempotency & Resilient Retries
- **Match Attempt ID**: When the matchmaker pairs two players, it issues a unique `matchAttemptId` UUID.
- **Exponential Backoff with Full Jitter**:
  - `Realtime_Server/src/http/backend.js:internalPost` retries failed room creations up to 5 times.
  - Backoff formula: `min(3000ms, baseMs * 2^attempt) * (0.5 + Math.random() * 0.5)`.
- **Dual-Layer Idempotency Guard**:
  - In `Code_Duel_B/src/routes/rooms.js` (`POST /create-internal` and private `create`), incoming requests check Redis key `match_attempt:{matchAttemptId}`.
  - If present, returns the existing room ID immediately without creating a duplicate room or re-generating problems.
  - Falls back to Firestore query if Redis key has expired.

### 9.3 Phase 3 — Automated Room Sweeper (Background Cron)
- **Lifecycle Cleanup**:
  - Background cron job in `Code_Duel_B/src/jobs/roomSweeper.js` runs every 10 minutes.
  - Sweeps `waiting` rooms older than 24 hours to `abandoned`.
  - Sweeps `active` rooms with no activity for >2 hours to `abandoned`.
- **Transaction Safety & Pagination**:
  - Processes rooms in batches of 50 via cursor pagination.
  - Uses Firestore atomic transactions to verify room status before mutating, ensuring live matches are never corrupted.

### 9.4 Phase 4 — Disconnect & Reconnect Grace Engine
- **30-Second Grace Window**:
  - When a player's socket disconnects during an active duel, the server gives them a 30-second grace period (`DISCONNECT_GRACE`).
  - Emits `player-disconnected` event to the remaining opponent with a countdown.
  - Enqueues a delayed job in BullMQ (`disconnectQueue.js`).
- **Seamless Reconnection**:
  - If the player reconnects within 30 seconds, their socket rejoins the duel room, the delayed BullMQ job is removed, and `player-reconnected` is emitted to the opponent.
- **Grace Expiration Handling**:
  - If the player fails to reconnect within 30 seconds, `disconnectWorker.js` executes.
  - Marks the room status as `forfeit` (or `both_disconnected` if both players drop), awards the win to the remaining player, and triggers standard ELO finalization.

### 9.5 Phase 5 — Dynamic ELO Matchmaking
- **Wait-Time Window Widening**:
  - Dynamically widens allowable rating difference based on queue wait time:
    - `waitMs < 10,000ms`  → $\Delta \le 200$ ELO
    - `waitMs < 30,000ms`  → $\Delta \le 400$ ELO
    - `waitMs \ge 30,000ms` → $\Delta \le 800$ ELO
- **Multi-Match Scanning**:
  - Scans and pairs up to 20 matches per tick instead of exiting after the first pair, preventing queue starvation.
- **Non-Blocking Dequeue Retry**:
  - When the atomic Lua script detects a stale user in the queue, it schedules an asynchronous non-blocking retry with exponential backoff rather than blocking the matchmaker loop.

### 9.6 Phase 6 — Containerized Docker Sandbox & Security Isolation
- **Persistent Pre-Warmed Container Pool**:
  - Dedicated containers per language: `codeduel-sandbox-cpp`, `c`, `python`, `java`.
  - Avoids the 500ms–1500ms startup penalty of per-run `docker run --rm` by running long-lived background containers with execution via `docker exec`.
- **Security Boundaries & Cgroups**:
  - `--network none`: Total air-gap; zero network/socket access to local LAN or internet.
  - `--memory 512m --memory-swap 512m`: Hard cgroup RAM ceiling; protects host from memory exhaustion.
  - `--cpus 1.5`: CPU throttling prevents host starvation from CPU-pegging scripts.
  - `--pids-limit 64`: Hard process/thread limit providing complete immunity against fork bombs.
- **Filesystem Mount & Atomicity**:
  - Only `Compiler_Server/temp/` is mounted into the container at `/temp`.
  - Host application source code, `.env` files, and credentials are completely inaccessible to the guest container.
  - Submissions are isolated into `crypto.randomUUID()` directories, preventing file collisions.
- **Self-Healing Watchdog**:
  - Inspects container status via `docker inspect` before compilation or execution.
  - Automatically restarts stopped containers or spins up new ones if missing.
- **Dual-Engine Execution Seam**:
  - `services/sandbox.js` provides seamless execution abstraction.
  - When `SANDBOX_MODE=docker`: Executes inside container.
  - When `SANDBOX_MODE=process`: Falls back to OS-level sandbox (`ulimit`, `unshare`, process-group termination, 1MB output cap).
- **Submission Wall-Clock Cap**:
  - Hard 20-second wall-clock cap on total submission runtime, independent of per-testcase limits.
