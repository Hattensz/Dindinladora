'use strict';
/*
 * Dindinladora no Render
 * - Frontend: public/index.html (o HTML original adaptado)
 * - Banco: PostgreSQL (SQL de verdade, tabelas normalizadas)
 * - Senhas: NUNCA em texto puro. Só hash bcrypt na coluna password_hash.
 *   Não existe rota que liste usuários/logins, e nenhuma resposta da API
 *   devolve password_hash ou recovery_hash.
 * - Sessão: token aleatório no cookie HttpOnly; no banco fica só o SHA-256 dele.
 */
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const IS_PROD = process.env.NODE_ENV === 'production';

if (!DATABASE_URL) {
  console.error('Falta DATABASE_URL. No Render ela vem do Postgres pelo render.yaml; localmente copie .env.example para .env e ajuste.');
  // Não derruba em dev para a tela de login abrir e mostrar o erro da API.
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  // Render Postgres interno não exige SSL; URL externa geralmente exige.
  ssl: DATABASE_URL && /sslmode=require/.test(DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
  max: 5,
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE TABLE IF NOT EXISTS accounts (
  user_id       BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id            TEXT NOT NULL,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  opening_cents BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS transactions (
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id           TEXT NOT NULL,
  type         TEXT NOT NULL CHECK (type IN ('in','out','xf')),
  cents        BIGINT NOT NULL CHECK (cents > 0),
  date         DATE NOT NULL,
  category     TEXT NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  account_id   TEXT,
  to_account_id TEXT,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS transactions_user_date_idx ON transactions(user_id, date DESC);
CREATE TABLE IF NOT EXISTS recurring (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('in','out')),
  cents      BIGINT NOT NULL CHECK (cents > 0),
  category   TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  account_id TEXT,
  every_days INTEGER NOT NULL CHECK (every_days BETWEEN 1 AND 365),
  next_date  DATE NOT NULL,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS user_settings (
  user_id   BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  demo_off  BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS user_progress (
  user_id    BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  xp         INTEGER NOT NULL DEFAULT 0,
  level      INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS achievements_unlocked (
  user_id        BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  achievement_id TEXT NOT NULL,
  unlocked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, achievement_id)
);
`;

async function initDb() {
  if (!DATABASE_URL) return false;
  await pool.query(SCHEMA);
  return true;
}

/* ---------------- gamificação (calculada no servidor) ---------------- */
const ACHIEVEMENTS = [
  { id: 'primeiro-lancamento', title: 'Primeiro passo', desc: 'Registrar o primeiro lançamento', xp: 20 },
  { id: 'dez-lancamentos', title: 'Pegando o ritmo', desc: 'Registrar 10 lançamentos', xp: 40 },
  { id: 'cinquenta-lancamentos', title: 'Planilha viva', desc: 'Registrar 50 lançamentos', xp: 90 },
  { id: 'cem-lancamentos', title: 'Mestre das moedas', desc: 'Registrar 100 lançamentos', xp: 160 },
  { id: 'tres-dias', title: 'Voltei!', desc: 'Lançar em 3 dias diferentes', xp: 30 },
  { id: 'sete-dias-seguidos', title: 'Semana perfeita', desc: 'Lançar em 7 dias seguidos', xp: 120 },
  { id: 'primeiro-local', title: 'Cada moeda no seu lugar', desc: 'Criar o primeiro local (conta, cofre ou carteira)', xp: 20 },
  { id: 'tres-locais', title: 'Mapa do tesouro', desc: 'Ter 3 locais cadastrados', xp: 50 },
  { id: 'primeira-recorrente', title: 'No automático', desc: 'Criar a primeira recorrente', xp: 30 },
  { id: 'cinco-categorias', title: 'Tudo etiquetado', desc: 'Usar 5 categorias diferentes', xp: 40 },
  { id: 'guardou-no-cofre', title: 'Cofrinho feliz', desc: 'Transferir dinheiro para um cofre', xp: 60 },
  { id: 'mes-positivo', title: 'Sobrou!', desc: 'Fechar um mês com entradas maiores que as saídas', xp: 100 },
];
const LEVELS = [
  { level: 1, xp: 0, title: 'Moedinha curiosa' },
  { level: 2, xp: 50, title: 'Guardadora iniciante' },
  { level: 3, xp: 130, title: 'Organizadora de moedas' },
  { level: 4, xp: 260, title: 'Caçadora de sobras' },
  { level: 5, xp: 450, title: 'Rainha do cofrinho' },
  { level: 6, xp: 700, title: 'Mestre da Dindinladora' },
];

function computeProgress(state) {
  const tx = state.tx || [];
  const acc = state.acc || [];
  const rec = state.rec || [];
  const real = tx.filter((t) => t.t === 'in' || t.t === 'out');
  const days = [...new Set(tx.map((t) => t.d))].sort();
  let bestStreak = days.length ? 1 : 0;
  let streak = bestStreak;
  for (let i = 1; i < days.length; i++) {
    const diff = (Date.parse(days[i]) - Date.parse(days[i - 1])) / 86400000;
    streak = diff === 1 ? streak + 1 : 1;
    bestStreak = Math.max(bestStreak, streak);
  }
  const cats = new Set(real.map((t) => t.cat));
  const cofreIds = new Set(acc.filter((a) => a.kind === 'cofre').map((a) => a.id));
  const byMonth = {};
  real.forEach((t) => {
    const m = t.d.slice(0, 7);
    byMonth[m] = byMonth[m] || { inn: 0, out: 0 };
    if (t.t === 'in') byMonth[m].inn += t.c; else byMonth[m].out += t.c;
  });
  const done = {
    'primeiro-lancamento': tx.length >= 1,
    'dez-lancamentos': tx.length >= 10,
    'cinquenta-lancamentos': tx.length >= 50,
    'cem-lancamentos': tx.length >= 100,
    'tres-dias': days.length >= 3,
    'sete-dias-seguidos': bestStreak >= 7,
    'primeiro-local': acc.length >= 1,
    'tres-locais': acc.length >= 3,
    'primeira-recorrente': rec.length >= 1,
    'cinco-categorias': cats.size >= 5,
    'guardou-no-cofre': tx.some((t) => t.t === 'xf' && cofreIds.has(t.b)),
    'mes-positivo': Object.values(byMonth).some((m) => m.inn > m.out && m.out > 0),
  };
  const achievements = ACHIEVEMENTS.map((a) => ({ ...a, unlocked: !!done[a.id] }));
  const xp = achievements.filter((a) => a.unlocked).reduce((s, a) => s + a.xp, 0)
    + Math.min(tx.length, 100) * 2; // 2 XP por lançamento, teto de 200 (sem farm infinito)
  let current = LEVELS[0];
  let next = null;
  for (let i = 0; i < LEVELS.length; i++) {
    if (xp >= LEVELS[i].xp) { current = LEVELS[i]; next = LEVELS[i + 1] || null; }
  }
  // Missões da semana (segunda a domingo, fuso do servidor em UTC: aproximação aceitável)
  const now = new Date();
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const weekStart = monday.toISOString().slice(0, 10);
  const weekTx = tx.filter((t) => t.d >= weekStart);
  const weekDays = new Set(weekTx.map((t) => t.d)).size;
  const missions = [
    { id: 'semana-3-dias', title: 'Lançar em 3 dias desta semana', current: Math.min(weekDays, 3), goal: 3 },
    { id: 'semana-5-lancamentos', title: 'Registrar 5 lançamentos nesta semana', current: Math.min(weekTx.length, 5), goal: 5 },
    { id: 'semana-entrada', title: 'Registrar uma entrada nesta semana', current: weekTx.some((t) => t.t === 'in') ? 1 : 0, goal: 1 },
  ].map((m) => ({ ...m, done: m.current >= m.goal }));
  return {
    xp, level: current.level, levelTitle: current.title,
    nextLevelXp: next ? next.xp : null, nextLevelTitle: next ? next.title : null,
    streak: bestStreak, achievements, missions,
  };
}

/* ---------------- helpers de auth ---------------- */
const COOKIE = 'dindin_session';
const SESSION_DAYS = 30;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const normEmail = (e) => String(e || '').trim().toLowerCase();

function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function setSessionCookie(res, token) {
  const parts = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    'Path=/', 'HttpOnly', 'SameSite=Lax',
    `Max-Age=${SESSION_DAYS * 86400}`,
  ];
  if (IS_PROD) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${IS_PROD ? '; Secure' : ''}`);
}
async function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + ($3 || \' days\')::interval)',
    [sha256(token), userId, String(SESSION_DAYS)]
  );
  setSessionCookie(res, token);
}
function makeRecoveryCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = () => alphabet[crypto.randomInt(alphabet.length)];
  const block = () => Array.from({ length: 4 }, pick).join('');
  return `${block()}-${block()}-${block()}`;
}
const cleanRecovery = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Limite simples de tentativas (memória; suficiente para um serviço só)
const attempts = new Map();
function rateLimited(key, max = 10, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  attempts.set(key, list);
  return list.length > max;
}

async function requireAuth(req, res, next) {
  try {
    const token = parseCookies(req)[COOKIE];
    if (!token) return res.status(401).json({ error: 'Entre para continuar.' });
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.email FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [sha256(token)]
    );
    if (!rows.length) return res.status(401).json({ error: 'Sua sessão expirou. Entre de novo.' });
    req.user = rows[0];
    next();
  } catch (e) { next(e); }
}
// Mutações exigem header próprio: um site de terceiros não consegue mandá-lo sem CORS.
function requireAppHeader(req, res, next) {
  if (req.get('x-dindinladora') !== '1') return res.status(403).json({ error: 'Requisição inválida.' });
  next();
}

/* ---------------- validação do estado vindo do frontend ---------------- */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
function validateState(body) {
  if (!body || !Array.isArray(body.tx) || !Array.isArray(body.acc) || !Array.isArray(body.rec)) return null;
  if (body.tx.length > 20000 || body.acc.length > 200 || body.rec.length > 500) return null;
  const tx = [];
  for (const t of body.tx) {
    if (!t || typeof t.id !== 'string' || !['in', 'out', 'xf'].includes(t.t)
      || !Number.isInteger(t.c) || t.c <= 0 || t.c > 100000000000
      || !DATE_RE.test(t.d || '') || typeof t.cat !== 'string') return null;
    tx.push({
      id: str(t.id, 64), t: t.t, c: t.c, d: t.d, cat: str(t.cat, 60),
      n: str(t.n, 200), a: typeof t.a === 'string' ? str(t.a, 64) : null,
      b: typeof t.b === 'string' ? str(t.b, 64) : null,
    });
  }
  const acc = [];
  for (const a of body.acc) {
    if (!a || typeof a.id !== 'string' || typeof a.name !== 'string' || !a.name
      || typeof a.kind !== 'string' || !Number.isInteger(a.o || 0)) return null;
    acc.push({ id: str(a.id, 64), name: str(a.name, 80), kind: str(a.kind, 30), o: a.o || 0 });
  }
  const rec = [];
  for (const r of body.rec) {
    if (!r || typeof r.id !== 'string' || !['in', 'out'].includes(r.t)
      || !Number.isInteger(r.c) || r.c <= 0 || !Number.isInteger(r.every)
      || r.every < 1 || r.every > 365 || !DATE_RE.test(r.next || '')
      || typeof r.cat !== 'string' || typeof r.on !== 'boolean') return null;
    rec.push({
      id: str(r.id, 64), t: r.t, c: r.c, cat: str(r.cat, 60), n: str(r.n, 200),
      a: typeof r.a === 'string' ? str(r.a, 64) : null,
      every: r.every, next: r.next, on: r.on,
    });
  }
  return { tx, acc, rec, cfg: { demoOff: !!(body.cfg && body.cfg.demoOff) } };
}

async function loadState(userId) {
  const [acc, tx, rec, cfg] = await Promise.all([
    pool.query('SELECT id, name, kind, opening_cents AS o FROM accounts WHERE user_id=$1', [userId]),
    pool.query(`SELECT id, type AS t, cents AS c, to_char(date,'YYYY-MM-DD') AS d,
                       category AS cat, note AS n, account_id AS a, to_account_id AS b
                FROM transactions WHERE user_id=$1 ORDER BY date DESC, id DESC`, [userId]),
    pool.query(`SELECT id, type AS t, cents AS c, category AS cat, note AS n, account_id AS a,
                       every_days AS every, to_char(next_date,'YYYY-MM-DD') AS "next", active AS "on"
                FROM recurring WHERE user_id=$1`, [userId]),
    pool.query('SELECT demo_off FROM user_settings WHERE user_id=$1', [userId]),
  ]);
  const num = (rows) => rows.map((r) => ({ ...r, c: r.c !== undefined ? Number(r.c) : undefined, o: r.o !== undefined ? Number(r.o) : undefined }));
  return {
    tx: num(tx.rows).map((t) => (t.b ? t : { id: t.id, t: t.t, c: t.c, d: t.d, cat: t.cat, n: t.n, a: t.a })),
    acc: num(acc.rows),
    rec: num(rec.rows),
    cfg: { demoOff: !!(cfg.rows[0] && cfg.rows[0].demo_off) },
  };
}

async function saveStateAndProgress(userId, state) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM transactions WHERE user_id=$1', [userId]);
    await client.query('DELETE FROM accounts WHERE user_id=$1', [userId]);
    await client.query('DELETE FROM recurring WHERE user_id=$1', [userId]);
    for (const a of state.acc) {
      await client.query(
        'INSERT INTO accounts (user_id,id,name,kind,opening_cents) VALUES ($1,$2,$3,$4,$5)',
        [userId, a.id, a.name, a.kind, a.o]
      );
    }
    for (const t of state.tx) {
      await client.query(
        `INSERT INTO transactions (user_id,id,type,cents,date,category,note,account_id,to_account_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [userId, t.id, t.t, t.c, t.d, t.cat, t.n, t.a, t.b]
      );
    }
    for (const r of state.rec) {
      await client.query(
        `INSERT INTO recurring (user_id,id,type,cents,category,note,account_id,every_days,next_date,active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [userId, r.id, r.t, r.c, r.cat, r.n, r.a, r.every, r.next, r.on]
      );
    }
    await client.query(
      `INSERT INTO user_settings (user_id, demo_off) VALUES ($1,$2)
       ON CONFLICT (user_id) DO UPDATE SET demo_off = EXCLUDED.demo_off`,
      [userId, state.cfg.demoOff]
    );
    const progress = computeProgress(state);
    const before = await client.query(
      'SELECT achievement_id FROM achievements_unlocked WHERE user_id=$1', [userId]
    );
    const known = new Set(before.rows.map((r) => r.achievement_id));
    const newly = progress.achievements.filter((a) => a.unlocked && !known.has(a.id));
    for (const a of progress.achievements.filter((x) => x.unlocked)) {
      await client.query(
        `INSERT INTO achievements_unlocked (user_id, achievement_id) VALUES ($1,$2)
         ON CONFLICT DO NOTHING`,
        [userId, a.id]
      );
    }
    await client.query(
      `INSERT INTO user_progress (user_id, xp, level) VALUES ($1,$2,$3)
       ON CONFLICT (user_id) DO UPDATE SET xp = EXCLUDED.xp, level = EXCLUDED.level, updated_at = now()`,
      [userId, progress.xp, progress.level]
    );
    await client.query('COMMIT');
    return { progress, newlyUnlocked: newly.map((a) => ({ id: a.id, title: a.title, xp: a.xp })) };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ---------------- app ---------------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'");
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.post('/api/auth/register', requireAppHeader, async (req, res, next) => {
  try {
    const name = str(req.body && req.body.name, 80).trim();
    const email = normEmail(req.body && req.body.email);
    const password = String((req.body && req.body.password) || '');
    if (!name) return res.status(400).json({ error: 'Diga seu nome.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
    if (password.length < 8) return res.status(400).json({ error: 'A senha precisa de pelo menos 8 caracteres.' });
    if (rateLimited('reg:' + req.ip, 20)) return res.status(429).json({ error: 'Muitas tentativas. Espere um pouco.' });
    const recoveryCode = makeRecoveryCode();
    const [passwordHash, recoveryHash] = await Promise.all([
      bcrypt.hash(password, 12),
      bcrypt.hash(cleanRecovery(recoveryCode), 12),
    ]);
    let user;
    try {
      const { rows } = await pool.query(
        'INSERT INTO users (name,email,password_hash,recovery_hash) VALUES ($1,$2,$3,$4) RETURNING id,name,email',
        [name, email, passwordHash, recoveryHash]
      );
      user = rows[0];
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'Já existe uma conta com esse e-mail. Tente entrar.' });
      throw e;
    }
    await createSession(res, user.id);
    // O código de recuperação aparece UMA vez, só para a dona da conta guardar.
    res.status(201).json({ user: { name: user.name, email: user.email }, recoveryCode });
  } catch (e) { next(e); }
});

app.post('/api/auth/login', requireAppHeader, async (req, res, next) => {
  try {
    const email = normEmail(req.body && req.body.email);
    const password = String((req.body && req.body.password) || '');
    if (rateLimited('login:' + req.ip + ':' + email)) {
      return res.status(429).json({ error: 'Muitas tentativas. Espere 15 minutos e tente de novo.' });
    }
    const { rows } = await pool.query(
      'SELECT id,name,email,password_hash FROM users WHERE email=$1', [email]
    );
    const user = rows[0];
    // Compara mesmo sem usuário, para não revelar se o e-mail existe.
    const ok = await bcrypt.compare(password, user ? user.password_hash : '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinv');
    if (!user || !ok) return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
    await createSession(res, user.id);
    res.json({ user: { name: user.name, email: user.email } });
  } catch (e) { next(e); }
});

app.post('/api/auth/reset', requireAppHeader, async (req, res, next) => {
  try {
    const email = normEmail(req.body && req.body.email);
    const code = cleanRecovery(req.body && req.body.recoveryCode);
    const password = String((req.body && req.body.password) || '');
    if (password.length < 8) return res.status(400).json({ error: 'A nova senha precisa de pelo menos 8 caracteres.' });
    if (rateLimited('reset:' + req.ip + ':' + email)) {
      return res.status(429).json({ error: 'Muitas tentativas. Espere 15 minutos e tente de novo.' });
    }
    const { rows } = await pool.query(
      'SELECT id,name,email,recovery_hash FROM users WHERE email=$1', [email]
    );
    const user = rows[0];
    const ok = user && code && await bcrypt.compare(code, user.recovery_hash);
    if (!ok) return res.status(401).json({ error: 'E-mail ou código de recuperação incorretos.' });
    const recoveryCode = makeRecoveryCode();
    const [passwordHash, recoveryHash] = await Promise.all([
      bcrypt.hash(password, 12),
      bcrypt.hash(cleanRecovery(recoveryCode), 12),
    ]);
    await pool.query('UPDATE users SET password_hash=$1, recovery_hash=$2 WHERE id=$3',
      [passwordHash, recoveryHash, user.id]);
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
    await createSession(res, user.id);
    res.json({ user: { name: user.name, email: user.email }, recoveryCode });
  } catch (e) { next(e); }
});

app.post('/api/auth/logout', requireAppHeader, async (req, res, next) => {
  try {
    const token = parseCookies(req)[COOKIE];
    if (token) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(token)]);
    clearSessionCookie(res);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.get('/api/me', requireAuth, async (req, res, next) => {
  try {
    const state = await loadState(req.user.id);
    res.json({
      user: { name: req.user.name, email: req.user.email },
      state,
      progress: computeProgress(state),
    });
  } catch (e) { next(e); }
});

app.put('/api/state', requireAppHeader, requireAuth, async (req, res, next) => {
  try {
    const state = validateState(req.body);
    if (!state) return res.status(400).json({ error: 'Dados inválidos, nada foi salvo.' });
    const { progress, newlyUnlocked } = await saveStateAndProgress(req.user.id, state);
    res.json({ ok: true, progress, newlyUnlocked });
  } catch (e) { next(e); }
});

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: '1h' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err.message);
  if (!DATABASE_URL) {
    return res.status(503).json({ error: 'Banco de dados não configurado (falta DATABASE_URL).' });
  }
  res.status(500).json({ error: 'Algo deu errado no servidor. Tente de novo.' });
});

if (require.main === module) {
  initDb()
    .then(() => app.listen(PORT, '0.0.0.0', () => console.log(`Dindinladora na porta ${PORT}`)))
    .catch((e) => { console.error('Erro ao preparar o banco:', e.message); process.exit(1); });
}

module.exports = { app, initDb, computeProgress, validateState, pool };
