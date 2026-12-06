const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedCerts = null;
let certsExpiresAt = 0;

function resolveProjectId() {
  if (process.env.FIREBASE_PROJECT_ID) {
    return process.env.FIREBASE_PROJECT_ID.trim();
  }
  const candidates = [
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    path.resolve(__dirname, '../../../Code_Duel_B/firebase-service-account.json'),
    path.resolve(__dirname, '../../../Compiler_Server/firebase-service-account.json'),
  ].filter(Boolean);

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed?.project_id) return parsed.project_id;
      }
    } catch (_) {}
  }
  return null;
}

const FIREBASE_PROJECT_ID = resolveProjectId();

function decodeBase64UrlJson(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

async function getGooglePublicCerts() {
  const now = Date.now();
  if (cachedCerts && now < certsExpiresAt) {
    return cachedCerts;
  }

  const res = await fetch(GOOGLE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public keys: HTTP ${res.status}`);
  }
  const certs = await res.json();
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;

  cachedCerts = certs;
  certsExpiresAt = now + maxAgeSec * 1000;
  return cachedCerts;
}

/**
 * Verifies a Firebase ID token using Google's RS256 public X.509 certificates.
 * Throws if invalid, expired, or mismatched audience/issuer.
 */
async function verifyFirebaseIdToken(token) {
  if (!token || typeof token !== 'string') {
    throw new Error('Missing Firebase ID token');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported JWT algorithm or missing key ID');
  }

  const certs = await getGooglePublicCerts();
  let certPem = certs[header.kid];
  if (!certPem) {
    // Force refresh once in case keys rotated recently
    certsExpiresAt = 0;
    const refreshed = await getGooglePublicCerts();
    certPem = refreshed[header.kid];
  }
  if (!certPem) {
    throw new Error('Unknown Firebase signing key ID');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();

  const sigBuf = Buffer.from(
    signatureB64.replace(/-/g, '+').replace(/_/g, '/'),
    'base64'
  );
  if (!verifier.verify(certPem, sigBuf)) {
    throw new Error('Invalid Firebase token signature');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Firebase token expired');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Firebase token issued in the future');
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    throw new Error('Firebase token missing subject (uid)');
  }

  if (FIREBASE_PROJECT_ID) {
    if (payload.aud !== FIREBASE_PROJECT_ID) {
      throw new Error('Firebase token audience mismatch');
    }
    if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
      throw new Error('Firebase token issuer mismatch');
    }
  }

  return payload;
}

/**
 * Socket.IO handshake middleware verifying `socket.handshake.auth.token`
 * (or Bearer Authorization header). Binds `socket.authenticatedUserId`.
 */
function createSocketAuthMiddleware({ verifyToken = verifyFirebaseIdToken } = {}) {
  return async function socketAuthMiddleware(socket, next) {
    const authToken =
      socket.handshake?.auth?.token ||
      (socket.handshake?.headers?.authorization?.startsWith('Bearer ')
        ? socket.handshake.headers.authorization.slice(7).trim()
        : null);

    if (!authToken) {
      if (process.env.ALLOW_UNAUTHENTICATED_SOCKETS === 'true') {
        return next();
      }
      return next(new Error('Unauthorized: Authentication token required'));
    }

    try {
      const decoded = await verifyToken(authToken);
      socket.authenticatedUserId = decoded.sub;
      return next();
    } catch (err) {
      console.warn(`[socketAuth] Rejected connection ${socket.id}: ${err.message}`);
      return next(new Error('Unauthorized: Invalid authentication token'));
    }
  };
}

module.exports = {
  verifyFirebaseIdToken,
  createSocketAuthMiddleware,
};
