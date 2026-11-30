-- LibreTV 账号与观看记录（Cloudflare D1）
-- 执行：npx wrangler d1 execute libretv-db --remote --file db/schema.sql

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  salt          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  iterations    INTEGER NOT NULL DEFAULT 10000,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watch_history (
  user_id       TEXT NOT NULL,
  show_key      TEXT NOT NULL,
  title         TEXT,
  source_name   TEXT,
  source_code   TEXT,
  vod_id        TEXT,
  url           TEXT,
  episode_index INTEGER DEFAULT 0,
  position      REAL DEFAULT 0,
  duration      REAL DEFAULT 0,
  episodes_json TEXT,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, show_key)
);

CREATE INDEX IF NOT EXISTS idx_watch_user_time ON watch_history(user_id, updated_at DESC);

-- 登录/注册/站点密码的跨实例限流
CREATE TABLE IF NOT EXISTS login_attempts (
  ip        TEXT PRIMARY KEY,
  count     INTEGER NOT NULL DEFAULT 0,
  reset_at  INTEGER NOT NULL
);
