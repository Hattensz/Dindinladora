-- Esquema do banco da Dindinladora (PostgreSQL).
-- O server.js cria estas tabelas sozinho ao ligar; este arquivo é só referência.
-- Repare: users guarda password_hash e recovery_hash (bcrypt), nunca a senha.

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
