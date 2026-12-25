const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const bcrypt = require('bcryptjs');
const signature = require('cookie-signature');
const multer = require('multer');
const Database = require('better-sqlite3');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3015);
const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/+$/, '');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DOWNLOADS_DIR = path.resolve(process.env.DOWNLOADS_DIR || path.join(DATA_DIR, '..', 'downloads'));
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'intubemediaofficial@gmail.com';
const SESSION_SECRET = process.env.SESSION_SECRET || 'development-only-change-me';
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_HOST = process.env.TURN_HOST || '127.0.0.1';
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const SHARED_DIR = path.resolve(__dirname, '..', 'shared');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'kvdesk.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, name TEXT NOT NULL,
    platform TEXT NOT NULL, os TEXT, version TEXT, ip TEXT, created_at TEXT NOT NULL,
    last_seen TEXT NOT NULL, blocked INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL, viewer_id TEXT, viewer_name TEXT,
    viewer_ip TEXT, mode TEXT NOT NULL, started_at TEXT NOT NULL, accepted_at TEXT,
    ended_at TEXT, end_reason TEXT
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS admins (email TEXT PRIMARY KEY, pw_hash TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS admin_sessions (
    id TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TEXT NOT NULL
  );
`);
if (!db.pragma('table_info(devices)').some((column) => column.name === 'alias')) {
  db.exec('ALTER TABLE devices ADD COLUMN alias TEXT');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS devices_alias_unique ON devices(lower(alias)) WHERE alias IS NOT NULL');
const settingDefaults = {
  app_name: 'Bainsla Remote', win_version: '1.0.0', win_file: '', apk_version: '', apk_file: '',
  mac_version: '', mac_arm64_file: '', mac_x64_file: '', announcement: ''
};
const insertSetting = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
for (const [key, value] of Object.entries(settingDefaults)) insertSetting.run(key, value);
if (process.env.ADMIN_PASSWORD) {
  const existing = db.prepare('SELECT email FROM admins LIMIT 1').get();
  if (!existing) {
    db.prepare('INSERT INTO admins(email, pw_hash) VALUES (?, ?)').run(
      ADMIN_EMAIL.toLowerCase(), bcrypt.hashSync(process.env.ADMIN_PASSWORD, 12)
    );
  }
}

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'");
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  if (BASE_PATH && (req.path === BASE_PATH || req.path.startsWith(`${BASE_PATH}/`))) {
    req.url = req.url.slice(BASE_PATH.length) || '/';
  } else if (BASE_PATH && req.path !== '/health') {
    return next();
  }
  next();
});
app.get('/health', (_req, res) => res.json({ ok: true }));
app.use('/download', express.static(DOWNLOADS_DIR, {
  fallthrough: false,
  index: false,
  setHeaders: (res, filePath) => {
    if (path.extname(filePath).toLowerCase() === '.dmg') {
      res.setHeader('Content-Type', 'application/x-apple-diskimage');
    }
  }
}));
app.use('/update', express.static(path.join(DOWNLOADS_DIR, 'update'), {
  fallthrough: false,
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.yml')) res.setHeader('Cache-Control', 'no-cache');
  }
}));
app.use('/shared', express.static(SHARED_DIR, { fallthrough: false }));
app.use(express.static(WEB_DIR, { index: false, fallthrough: true }));

const online = new Map();
const sessions = new Map();
const malformedCandidateWarnings = new Set();
const failedAttempts = new Map();
const nowIso = () => new Date().toISOString();
const rateBuckets = new Map();
const overLimit = (key, limit, windowMs) => {
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count > limit;
};
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) if (bucket.resetAt <= now) rateBuckets.delete(key);
  for (const [key, attempt] of failedAttempts) if (attempt.resetAt <= now && attempt.until <= now) failedAttempts.delete(key);
}, 10 * 60 * 1000).unref();
const requestIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const secureFlag = (req) => (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(nowIso());
db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'server_restart' WHERE ended_at IS NULL").run(nowIso());
const adminSessionGet = db.prepare('SELECT id, email, expires_at FROM admin_sessions WHERE id = ?');
const adminSessionDelete = db.prepare('DELETE FROM admin_sessions WHERE id = ?');
const prefixed = (route) => `${BASE_PATH}${route}` || '/';
const publicSettings = () => Object.fromEntries(
  db.prepare('SELECT key, value FROM settings').all().map(({ key, value }) => [key, value])
);
const socketIp = (socket) => (socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '')
  .toString().split(',')[0].trim();
const newId = () => {
  let id;
  do { id = String(100000000 + crypto.randomInt(900000000)); }
  while (db.prepare('SELECT id FROM devices WHERE id = ?').get(id));
  return id;
};
const makeIceServers = (identity) => {
  const urls = [
    `stun:${TURN_HOST}:3478`,
    `turn:${TURN_HOST}:3478?transport=udp`,
    `turn:${TURN_HOST}:3478?transport=tcp`
  ];
  if (!TURN_SECRET) return [{ urls: urls[0] }];
  const quotaId = crypto.createHash('sha256').update(String(identity)).digest('hex').slice(0, 16);
  const username = `${Math.floor(Date.now() / 1000) + 86400}:${quotaId}`;
  const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
  return [{ urls, username, credential }];
};
const adminSession = (req) => {
  const raw = req.headers.cookie || '';
  const match = raw.match(/(?:^|;\s*)kvdesk_admin=([^;]+)/);
  if (!match) return null;
  const value = decodeURIComponent(match[1]);
  const id = signature.unsign(value, SESSION_SECRET);
  if (!id) return null;
  const session = adminSessionGet.get(id);
  if (!session || new Date(session.expires_at).getTime() <= Date.now()) {
    adminSessionDelete.run(id);
    return null;
  }
  return { id, email: session.email, expiresAt: session.expires_at };
};
const requireAdmin = (req, res, next) => {
  const session = adminSession(req);
  if (!session) return res.status(401).json({ error: 'unauthorized' });
  req.admin = session;
  next();
};
const settingsGet = db.prepare('SELECT value FROM settings WHERE key = ?');
const settingsSet = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const updateSessionEnd = db.prepare('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL');

app.get('/api/ice', (req, res) => res.json({ iceServers: makeIceServers(`ip:${requestIp(req)}`) }));
app.get('/api/status', (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean);
  const result = {};
  for (const target of ids) {
    const device = db.prepare('SELECT id FROM devices WHERE id = ? OR lower(alias) = lower(?)').get(target, target);
    result[target] = Boolean(device && online.has(device.id));
  }
  res.json(result);
});
app.get('/api/settings/public', (_req, res) => {
  const {
    app_name, win_version, win_file, apk_version, apk_file,
    mac_version, mac_arm64_file, mac_x64_file, announcement
  } = publicSettings();
  res.json({ app_name, win_version, win_file, apk_version, apk_file, mac_version, mac_arm64_file, mac_x64_file, announcement,
    win_url: win_file ? prefixed(`/download/${encodeURIComponent(win_file)}`) : '',
    apk_url: apk_file ? prefixed(`/download/${encodeURIComponent(apk_file)}`) : '',
    mac_arm64_url: mac_arm64_file ? prefixed(`/download/${encodeURIComponent(mac_arm64_file)}`) : '',
    mac_x64_url: mac_x64_file ? prefixed(`/download/${encodeURIComponent(mac_x64_file)}`) : '' });
});
app.post('/api/admin/login', (req, res) => {
  const email = String(req.body?.email || '').toLowerCase();
  const password = String(req.body?.password || '');
  const ipKey = `login-ip|${requestIp(req)}`;
  const emailKey = `login-email|${email}`;
  const locked = (key, limit) => (rateBuckets.get(key)?.count || 0) >= limit && rateBuckets.get(key).resetAt > Date.now();
  if (locked(ipKey, 10) || locked(emailKey, 30)) return res.status(429).json({ error: 'too_many_attempts' });
  const admin = db.prepare('SELECT email, pw_hash FROM admins WHERE email = ?').get(email);
  if (!admin || !bcrypt.compareSync(password, admin.pw_hash)) {
    overLimit(ipKey, 10, 15 * 60 * 1000);
    overLimit(emailKey, 30, 15 * 60 * 1000);
    return res.status(401).json({ error: 'invalid_credentials' });
  }
  rateBuckets.delete(ipKey);
  const id = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  db.prepare('INSERT INTO admin_sessions(id, email, expires_at) VALUES (?, ?, ?)').run(id, admin.email, expiresAt);
  res.setHeader('Set-Cookie', `kvdesk_admin=${encodeURIComponent(signature.sign(id, SESSION_SECRET))}; Path=${BASE_PATH || '/'}; HttpOnly; SameSite=Lax; Max-Age=2592000${secureFlag(req)}`);
  res.json({ ok: true, email: admin.email });
});
app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const cookie = (req.headers.cookie || '').match(/(?:^|;\s*)kvdesk_admin=([^;]+)/);
  const id = cookie && signature.unsign(decodeURIComponent(cookie[1]), SESSION_SECRET);
  if (id) adminSessionDelete.run(id);
  res.setHeader('Set-Cookie', `kvdesk_admin=; Path=${BASE_PATH || '/'}; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag(req)}`);
  res.json({ ok: true });
});
app.get('/api/admin/me', requireAdmin, (req, res) => res.json({ email: req.admin.email }));
app.get('/api/admin/dashboard', requireAdmin, (_req, res) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  res.json({
    online: online.size,
    devices: db.prepare('SELECT COUNT(*) AS count FROM devices').get().count,
    sessionsToday: db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE started_at >= ?').get(today.toISOString()).count,
    activeSessions: db.prepare('SELECT s.*, d.name AS device_name FROM sessions s LEFT JOIN devices d ON d.id = s.device_id WHERE s.ended_at IS NULL ORDER BY s.started_at DESC').all()
  });
});
app.get('/api/admin/devices', requireAdmin, (req, res) => {
  const search = `%${String(req.query.search || '').trim()}%`;
  const rows = db.prepare(`SELECT * FROM devices WHERE id LIKE ? OR name LIKE ? OR alias LIKE ? ORDER BY last_seen DESC`).all(search, search, search);
  res.json(rows.map(({ secret_hash: _secretHash, ...device }) => ({ ...device, online: online.has(device.id) })));
});
app.post('/api/admin/devices/:id/rename', requireAdmin, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 120);
  const alias = String(req.body?.alias || '').trim().toLowerCase() || null;
  if (!name) return res.status(400).json({ error: 'name_required' });
  if (alias && !/^[a-z0-9-]{3,32}$/.test(alias)) return res.status(400).json({ error: 'invalid_alias' });
  try {
    const result = db.prepare('UPDATE devices SET name = ?, alias = ? WHERE id = ?').run(name, alias, req.params.id);
    if (!result.changes) return res.status(404).json({ error: 'not_found' });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'alias_taken' });
    throw error;
  }
  online.get(req.params.id)?.emit('agent:renamed', { name, alias });
  res.json({ ok: true });
});
app.post('/api/admin/devices/:id/block', requireAdmin, (req, res) => {
  const device = db.prepare('SELECT id FROM devices WHERE id = ?').get(req.params.id);
  if (!device) return res.status(404).json({ error: 'not_found' });
  db.prepare('UPDATE devices SET blocked = 1 WHERE id = ?').run(device.id);
  online.get(device.id)?.emit('agent:blocked');
  for (const session of sessions.values()) {
    if (session.deviceId === device.id) endSession(session, 'blocked');
  }
  res.json({ ok: true });
});
app.post('/api/admin/devices/:id/unblock', requireAdmin, (req, res) => {
  db.prepare('UPDATE devices SET blocked = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});
app.delete('/api/admin/devices/:id', requireAdmin, (req, res) => {
  for (const session of sessions.values()) if (session.deviceId === req.params.id) endSession(session, 'deleted');
  const result = db.prepare('DELETE FROM devices WHERE id = ?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});
const sessionList = 'SELECT s.*, d.name AS device_name FROM sessions s LEFT JOIN devices d ON d.id = s.device_id';
app.get('/api/admin/sessions', requireAdmin, (req, res) => {
  const deviceId = String(req.query.deviceId || '');
  const rows = deviceId
    ? db.prepare(`${sessionList} WHERE s.device_id = ? OR s.viewer_id = ? OR lower(d.name) LIKE lower(?) ORDER BY s.started_at DESC LIMIT 300`).all(deviceId, deviceId, `%${deviceId}%`)
    : db.prepare(`${sessionList} ORDER BY s.started_at DESC LIMIT 300`).all();
  res.json(rows);
});
app.post('/api/admin/sessions/:id/kill', requireAdmin, (req, res) => {
  const session = sessions.get(req.params.id);
  if (session) endSession(session, 'admin_kill');
  else updateSessionEnd.run(nowIso(), 'admin_kill', req.params.id);
  res.json({ ok: true });
});
app.get('/api/admin/settings', requireAdmin, (_req, res) => res.json(publicSettings()));
app.post('/api/admin/settings', requireAdmin, (req, res) => {
  for (const key of ['app_name', 'win_version', 'apk_version', 'mac_version', 'announcement']) {
    if (req.body?.[key] !== undefined) settingsSet.run(key, String(req.body[key]));
  }
  res.json({ ok: true });
});
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, DOWNLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = req.params.kind.startsWith('mac-')
      ? '.dmg'
      : path.extname(file.originalname).slice(0, 16).replace(/[^.a-zA-Z0-9]/g, '');
    const name = `${req.params.kind}-${Date.now()}${ext}`;
    req.uploadedName = name;
    cb(null, name);
  }
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowed = { win: '.exe', apk: '.apk', 'mac-arm64': '.dmg', 'mac-x64': '.dmg' }[req.params.kind];
    cb(null, path.extname(file.originalname).toLowerCase() === allowed);
  }
});
app.post('/api/admin/settings/upload/:kind', requireAdmin, (req, res, next) => {
  if (!['win', 'apk', 'mac-arm64', 'mac-x64'].includes(req.params.kind)) {
    return res.status(400).json({ error: 'invalid_kind' });
  }
  next();
}, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file_required' });
  const key = {
    win: 'win_file',
    apk: 'apk_file',
    'mac-arm64': 'mac_arm64_file',
    'mac-x64': 'mac_x64_file'
  }[req.params.kind];
  settingsSet.run(key, req.file.filename);
  res.json({ ok: true, file: req.file.filename });
});
const resetCodes = new Map();
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
async function sendAdminMail(to, subject, html) {
  if (!process.env.BREVO_API_KEY) throw new Error('mail_not_configured');
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: 'Bainsla Remote', email: process.env.MAIL_FROM || ADMIN_EMAIL },
      to: [{ email: to }], subject, htmlContent: html
    })
  });
  if (!response.ok) throw new Error(`mail_failed_${response.status}`);
}
app.post('/api/admin/forgot', (req, res, next) => sendResetCode(req, res).catch(next));
async function sendResetCode(req, res) {
  const email = String(req.body?.email || '').toLowerCase().trim();
  const admin = db.prepare('SELECT email FROM admins WHERE email = ?').get(email);
  if (!admin) return res.json({ ok: true });
  const now = Date.now();
  const previous = resetCodes.get(email);
  if (previous && now - previous.sentAt < 60 * 1000) return res.status(429).json({ error: 'wait' });
  const hourStart = previous && now - previous.hourStart < 3600 * 1000 ? previous.hourStart : now;
  const sentThisHour = hourStart === now ? 1 : previous.sentThisHour + 1;
  if (sentThisHour > 5) return res.status(429).json({ error: 'too_many' });
  const code = String(crypto.randomInt(100000, 1000000));
  resetCodes.set(email, { hash: sha256(code), expiresAt: now + 10 * 60 * 1000, sentAt: now, hourStart, sentThisHour, tries: 0 });
  try {
    await sendAdminMail(email, 'Bainsla Remote admin password reset code',
      `<div style="font-family:Arial,sans-serif;font-size:15px;color:#172033"><p>Your Bainsla Remote admin password reset code is:</p><p style="font-size:30px;font-weight:700;letter-spacing:6px">${code}</p><p>It expires in 10 minutes. If you did not ask for this, ignore this email; your password stays the same.</p></div>`);
    res.json({ ok: true });
  } catch (error) {
    resetCodes.delete(email);
    console.error('admin reset mail', error.message);
    res.status(502).json({ error: 'mail_failed' });
  }
}
app.post('/api/admin/reset', (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim();
  const code = String(req.body?.code || '').trim();
  const password = String(req.body?.password || '');
  if (password.length < 8) return res.status(400).json({ error: 'password_too_short' });
  const entry = resetCodes.get(email);
  if (!entry || !entry.hash || entry.expiresAt <= Date.now()) return res.status(400).json({ error: 'invalid_code' });
  entry.tries += 1;
  if (!crypto.timingSafeEqual(Buffer.from(sha256(code)), Buffer.from(entry.hash))) {
    if (entry.tries >= 5) entry.hash = '';
    return res.status(400).json({ error: 'invalid_code' });
  }
  resetCodes.delete(email);
  db.prepare('UPDATE admins SET pw_hash = ? WHERE email = ?').run(bcrypt.hashSync(password, 12), email);
  db.prepare('DELETE FROM admin_sessions WHERE email = ?').run(email);
  res.json({ ok: true });
});
app.post('/api/admin/password', requireAdmin, (req, res) => {
  const oldPassword = String(req.body?.oldPassword || '');
  const password = String(req.body?.password || '');
  if (password.length < 8) return res.status(400).json({ error: 'password_too_short' });
  if (overLimit(`password-change|${req.admin.email}`, 10, 15 * 60 * 1000)) return res.status(429).json({ error: 'too_many_attempts' });
  const admin = db.prepare('SELECT pw_hash FROM admins WHERE email = ?').get(req.admin.email);
  if (!bcrypt.compareSync(oldPassword, admin.pw_hash)) return res.status(400).json({ error: 'invalid_password' });
  db.prepare('UPDATE admins SET pw_hash = ? WHERE email = ?').run(bcrypt.hashSync(password, 12), req.admin.email);
  db.prepare('DELETE FROM admin_sessions WHERE email = ? AND id != ?').run(req.admin.email, req.admin.id || '');
  res.json({ ok: true });
});
app.get(['/admin', '/admin/'], (_req, res) => res.sendFile(path.join(WEB_DIR, 'admin', 'index.html')));
app.get(['/v', '/v/'], (_req, res) => res.sendFile(path.join(WEB_DIR, 'v', 'index.html')));
app.get('/share', (_req, res) => res.redirect(302, prefixed('/')));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/download/') || req.path.startsWith('/update/') || req.path.startsWith('/shared/')) return next();
  res.sendFile(path.join(WEB_DIR, 'index.html'), (err) => err && next(err));
});
app.use((err, _req, res, _next) => {
  if (err.status === 404) return res.status(404).json({ error: 'not_found' });
  if (err.code === 'ECONNABORTED' || err.code === 'ECONNRESET' || res.headersSent) return res.end();
  console.error(err);
  res.status(err.status || 500).json({ error: 'internal_error' });
});

const server = http.createServer(app);
const io = new Server(server, { path: `${BASE_PATH}/socket.io` || '/socket.io', cors: { origin: true, credentials: true } });
const socketsForSession = (session) => [session.hostSocket, session.viewerSocket].filter(Boolean);
function endSession(session, reason) {
  if (!session || session.ended) return;
  session.ended = true;
  malformedCandidateWarnings.delete(session.id);
  updateSessionEnd.run(nowIso(), reason || 'ended', session.id);
  for (const socket of socketsForSession(session)) socket.emit('session:kill', { sessionId: session.id, reason });
  session.hostSocket?.leave(session.id);
  session.viewerSocket?.leave(session.id);
  sessions.delete(session.id);
}
const PASSWORD_LIMITS = [
  { key: (ip, deviceId) => `${ip}|${deviceId}`, max: 5, windowMs: 10 * 60 * 1000, lockMs: 10 * 60 * 1000 },
  { key: (_ip, deviceId) => `*|${deviceId}`, max: 20, windowMs: 60 * 60 * 1000, lockMs: 30 * 60 * 1000 }
];
const passwordLocked = (ip, deviceId) => PASSWORD_LIMITS.some((limit) => {
  const attempt = failedAttempts.get(limit.key(ip, deviceId));
  return attempt?.until > Date.now() && attempt.count >= limit.max;
});
function chargePasswordCheck(ip, deviceId) {
  const timestamp = Date.now();
  for (const limit of PASSWORD_LIMITS) {
    const key = limit.key(ip, deviceId);
    const attempt = failedAttempts.get(key) || { count: 0, resetAt: 0, until: 0 };
    const lockExpired = attempt.until > 0 && attempt.until <= timestamp;
    if (lockExpired || (attempt.resetAt <= timestamp && !(attempt.until > timestamp))) {
      attempt.count = 0;
      attempt.until = 0;
      attempt.resetAt = timestamp + limit.windowMs;
    }
    attempt.count += 1;
    if (attempt.count >= limit.max) attempt.until = timestamp + limit.lockMs;
    failedAttempts.set(key, attempt);
  }
}
function refundPasswordCheck(session) {
  for (const limit of PASSWORD_LIMITS) {
    const attempt = failedAttempts.get(limit.key(session.viewerIp, session.deviceId));
    if (!(attempt?.count > 0)) continue;
    attempt.count -= 1;
    if (attempt.count < limit.max) attempt.until = 0;
  }
}
function finishRejected(session, reason) {
  session.viewerSocket?.emit('session:rejected', { sessionId: session.id, reason });
  session.hostSocket?.emit('session:closed', { sessionId: session.id, reason });
  updateSessionEnd.run(nowIso(), reason, session.id);
  sessions.delete(session.id);
  if (session.password && reason !== 'bad_password') refundPasswordCheck(session);
}
io.on('connection', (socket) => {
  // Payloads come from anonymous clients; a throw here would take the whole server down.
  const on = (event, handler) => socket.on(event, (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!payload || typeof payload !== 'object') return reply({ ok: false, error: 'bad_request' });
    try {
      handler(payload, reply);
    } catch (error) {
      console.warn(`[socket] ${event} failed: ${error.message}`);
      reply({ ok: false, error: 'bad_request' });
    }
  });
  const releaseOnline = () => {
    if (online.get(socket.data.deviceId) === socket) online.delete(socket.data.deviceId);
  };
  on('agent:hello', (payload, ack) => {
    const id = String(payload.id || '');
    const device = id && db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    const role = payload.role === 'service' ? 'service' : 'agent';
    if (device?.blocked) return ack({ ok: false, error: 'blocked' });
    if (id && !device) return ack({ ok: false, error: 'not_found' });
    if (device && payload.secret && crypto.createHash('sha256').update(String(payload.secret)).digest('hex') === device.secret_hash) {
      const previous = online.get(id);
      if (role === 'service' && previous && previous.data.role !== 'service') {
        return ack({ ok: false, reason: 'agent_active' });
      }
      releaseOnline();
      socket.data.deviceId = id;
      socket.data.role = role;
      online.set(id, socket);
      if (previous && previous !== socket) {
        if (role === 'agent' && previous.data.role === 'service') {
          for (const session of sessions.values()) {
            if (session.deviceId !== id || session.hostSocket !== previous || session.accepted || session.ended) continue;
            previous.leave(session.id);
            session.hostSocket = socket;
            socket.join(session.id);
            socket.emit('session:request', session.requestPayload);
          }
        }
        previous.emit('agent:replaced');
        previous.disconnect(true);
      }
      const updated = { name: String(payload.name || device.name).slice(0, 120), platform: String(payload.platform || device.platform).slice(0, 40),
        os: String(payload.os || device.os || '').slice(0, 120), version: String(payload.version || device.version || '').slice(0, 40), ip: socketIp(socket) };
      db.prepare('UPDATE devices SET name = ?, platform = ?, os = ?, version = ?, ip = ?, last_seen = ? WHERE id = ?')
        .run(updated.name, updated.platform, updated.os, updated.version, updated.ip, nowIso(), id);
      return ack({ ok: true, id, iceServers: makeIceServers(`device:${id}`) });
    }
    if (id) return ack({ ok: false, error: 'invalid_secret' });
    if (overLimit(`register|${socketIp(socket)}`, 30, 60 * 60 * 1000)) return ack({ ok: false, error: 'rate_limited' });
    const allocatedId = newId();
    const secret = crypto.randomBytes(32).toString('hex');
    const timestamp = nowIso();
    db.prepare(`INSERT INTO devices(id, secret_hash, name, platform, os, version, ip, created_at, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      allocatedId, crypto.createHash('sha256').update(secret).digest('hex'),
      String(payload.name || 'Bainsla Remote device').slice(0, 120), String(payload.platform || 'linux').slice(0, 40),
      String(payload.os || '').slice(0, 120), String(payload.version || '').slice(0, 40), socketIp(socket), timestamp, timestamp
    );
    releaseOnline();
    socket.data.deviceId = allocatedId;
    socket.data.role = role;
    online.set(allocatedId, socket);
    ack({ ok: true, id: allocatedId, secret, iceServers: makeIceServers(`device:${allocatedId}`) });
  });
  on('agent:update', (payload) => {
    if (!socket.data.deviceId) return;
    const name = String(payload.name || '').trim().slice(0, 120);
    if (name) db.prepare('UPDATE devices SET name = ?, last_seen = ? WHERE id = ?').run(name, nowIso(), socket.data.deviceId);
  });
  on('viewer:connect', (payload, ack) => {
    const targetId = String(payload.targetId || '');
    const target = db.prepare('SELECT * FROM devices WHERE id = ? OR lower(alias) = lower(?)').get(targetId, targetId);
    if (!target) return ack({ ok: false, error: 'not_found' });
    if (target.blocked) return ack({ ok: false, error: 'blocked' });
    const ip = socketIp(socket);
    if (overLimit(`connect|${ip}`, 30, 60 * 1000)) return ack({ ok: false, error: 'rate_limited' });
    if (payload.password && passwordLocked(ip, target.id)) return ack({ ok: false, error: 'rate_limited' });
    const host = online.get(target.id);
    if (!host?.connected) return ack({ ok: false, error: 'offline' });
    if (payload.password) chargePasswordCheck(ip, target.id);
    const id = crypto.randomUUID();
    const viewerId = String(payload.viewerId || '').slice(0, 64);
    const record = {
      id, deviceId: target.id, viewerId: viewerId || null, viewerName: String(payload.viewerName || 'Viewer').slice(0, 120),
      viewerIp: ip, hostSocket: host, viewerSocket: socket, mode: 'attended', accepted: false, ended: false,
      password: payload.password,
      requestPayload: {
        sessionId: id, viewerName: String(payload.viewerName || 'Viewer').slice(0, 120),
        viewerId, password: payload.password || ''
      }
    };
    sessions.set(id, record);
    socket.join(id);
    host.join(id);
    db.prepare(`INSERT INTO sessions(id, device_id, viewer_id, viewer_name, viewer_ip, mode, started_at)
      VALUES (?, ?, ?, ?, ?, 'attended', ?)`).run(id, target.id, viewerId || null, record.viewerName, ip, nowIso());
    host.emit('session:request', record.requestPayload);
    ack({ ok: true, sessionId: id });
  });
  on('session:answer', (payload) => {
    const session = sessions.get(String(payload.sessionId));
    if (!session || session.hostSocket !== socket) return;
    if (!payload.accept) return finishRejected(session, String(payload.reason || 'rejected').slice(0, 60));
    session.accepted = true;
    session.mode = payload.mode === 'unattended' ? 'unattended' : 'attended';
    db.prepare('UPDATE sessions SET mode = ?, accepted_at = ? WHERE id = ?')
      .run(session.mode, nowIso(), session.id);
    if (session.password) {
      refundPasswordCheck(session);
      failedAttempts.delete(`${session.viewerIp}|${session.deviceId}`);
    }
    const hostInfo = db.prepare('SELECT name, platform FROM devices WHERE id = ?').get(session.deviceId);
    const accepted = {
      sessionId: session.id, permissions: payload.permissions || { control: true, clipboard: true, files: true },
      iceServers: makeIceServers(`session:${session.id}`),
      hostInfo: { name: hostInfo?.name || 'Bainsla Remote', platform: hostInfo?.platform || 'unknown' }
    };
    session.viewerSocket.emit('session:accepted', accepted);
    session.hostSocket.emit('session:accepted', accepted);
  });
  on('signal', (payload) => {
    const session = sessions.get(String(payload.sessionId));
    if (!session || !session.accepted) return;
    const peer = session.hostSocket === socket ? session.viewerSocket : session.viewerSocket === socket ? session.hostSocket : null;
    if (!peer) return;
    if (!payload.data?.sdp && typeof payload.data?.candidate?.candidate !== 'string') {
      if (!malformedCandidateWarnings.has(session.id)) {
        malformedCandidateWarnings.add(session.id);
        console.warn(`[signal] dropped candidate without candidate string for session ${session.id}`);
      }
      return;
    }
    peer.emit('signal', { sessionId: session.id, data: payload.data });
  });
  on('session:end', (payload) => {
    const session = sessions.get(String(payload.sessionId));
    if (session && socketsForSession(session).includes(socket)) endSession(session, String(payload.reason || 'ended').slice(0, 60));
  });
  socket.on('disconnect', () => {
    const id = socket.data.deviceId;
    if (id && online.get(id) === socket) online.delete(id);
    for (const session of [...sessions.values()]) {
      if (socketsForSession(session).includes(socket)) endSession(session, 'disconnect');
    }
    if (id) db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(nowIso(), id);
  });
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Bainsla Remote listening on :${PORT}${BASE_PATH || '/'}`);
});
