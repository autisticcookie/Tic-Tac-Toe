const { Pool } = require('pg');

const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL }) : null;
const enabled = !!pool;
const banned = new Set();

async function init() {
  if (!pool) return console.warn('DATABASE_URL not set: game history is disabled');
  await pool.query(`CREATE TABLE IF NOT EXISTS games (
    id SERIAL PRIMARY KEY,
    player_x TEXT NOT NULL,
    player_o TEXT NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('x','o','draw')),
    reason TEXT NOT NULL DEFAULT 'played',
    played_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query('CREATE TABLE IF NOT EXISTS bans (user_id TEXT PRIMARY KEY, banned_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  (await pool.query('SELECT user_id FROM bans')).rows.forEach(r => banned.add(r.user_id));
  await pool.query('CREATE TABLE IF NOT EXISTS friends (user_a TEXT NOT NULL, user_b TEXT NOT NULL, PRIMARY KEY (user_a, user_b), CHECK (user_a < user_b))');
  await pool.query('CREATE TABLE IF NOT EXISTS blocks (blocker TEXT NOT NULL, blocked TEXT NOT NULL, PRIMARY KEY (blocker, blocked))');
  await pool.query('CREATE TABLE IF NOT EXISTS users (user_id TEXT PRIMARY KEY, first_seen TIMESTAMPTZ NOT NULL DEFAULT now())');
  // Users who played before this table existed: use their oldest game as first_seen.
  await pool.query(`INSERT INTO users (user_id, first_seen)
    SELECT p, MIN(played_at) FROM (SELECT player_x AS p, played_at FROM games UNION ALL SELECT player_o, played_at FROM games) u
    GROUP BY p ON CONFLICT DO NOTHING`);
  // Win totals live on users because games are pruned to each player's last 3.
  const hadWins = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'wins'")).rowCount > 0;
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS wins INTEGER NOT NULL DEFAULT 0');
  if (!hadWins) {
    await pool.query(`UPDATE users u SET wins = w.n FROM (
      SELECT CASE WHEN result = 'x' THEN player_x ELSE player_o END AS p, COUNT(*) AS n
      FROM games WHERE result IN ('x','o') GROUP BY 1) w WHERE u.user_id = w.p`);
  }
  await pool.query('CREATE INDEX IF NOT EXISTS games_x ON games (player_x, played_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS games_o ON games (player_o, played_at DESC)');
}

async function record(x, o, result, reason = 'played') {
  if (!pool) return;
  try {
    await touch(x); await touch(o);
    if (result !== 'draw') await pool.query('UPDATE users SET wins = wins + 1 WHERE user_id = $1', [result === 'x' ? x : o]);
    await pool.query('INSERT INTO games (player_x, player_o, result, reason) VALUES ($1,$2,$3,$4)', [x, o, result, reason]);
    await prune();
  }
  catch (e) { console.error('record failed', e.message); }
}

// Keep only each player's newest KEEP games; a game is deleted once it is outside both players' newest KEEP.
const KEEP = 3;
async function prune() {
  await pool.query(`DELETE FROM games WHERE id NOT IN (
    SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY p ORDER BY played_at DESC, id DESC) rn
      FROM (SELECT id, player_x AS p, played_at FROM games UNION ALL SELECT id, player_o, played_at FROM games) u
    ) r WHERE rn <= $1)`, [KEEP]);
}

async function history(userId, limit = KEEP) {
  const { rows } = await pool.query(
    'SELECT * FROM games WHERE player_x = $1 OR player_o = $1 ORDER BY played_at DESC, id DESC LIMIT $2', [userId, limit]);
  return rows.map(r => {
    const asX = r.player_x === userId;
    const outcome = r.result === 'draw' ? 'Draw' : (r.result === 'x') === asX ? 'Won' : 'Lost';
    return { opponent: asX ? r.player_o : r.player_x, outcome, reason: r.reason, at: r.played_at };
  });
}

async function ban(userId) {
  await pool.query('INSERT INTO bans (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  banned.add(userId);
}
async function unban(userId) {
  const r = await pool.query('DELETE FROM bans WHERE user_id = $1', [userId]);
  banned.delete(userId);
  return r.rowCount > 0;
}
const isBanned = userId => banned.has(userId);

async function eraseHistory(userId) {
  const r = await pool.query('DELETE FROM games WHERE player_x = $1 OR player_o = $1', [userId]);
  return r.rowCount;
}

const seen = new Set(); // users already known to exist, to skip repeat writes
async function touch(userId) {
  if (!pool || seen.has(userId)) return;
  await pool.query('INSERT INTO users (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  seen.add(userId);
}
async function firstSeen(userId) {
  const { rows } = await pool.query('SELECT first_seen FROM users WHERE user_id = $1', [userId]);
  return rows[0]?.first_seen ?? null;
}
async function unblock(blocker, blocked) {
  return (await pool.query('DELETE FROM blocks WHERE blocker = $1 AND blocked = $2', [blocker, blocked])).rowCount > 0;
}

async function topWins(limit = 10) {
  const { rows } = await pool.query('SELECT user_id, wins FROM users WHERE wins > 0 AND user_id <> ALL($2) ORDER BY wins DESC, first_seen ASC LIMIT $1', [limit, [...banned]]);
  return rows.map(r => ({ id: r.user_id, count: r.wins }));
}
async function topFriends(limit = 10) {
  const { rows } = await pool.query(`SELECT u, COUNT(*)::int AS n FROM (
    SELECT user_a AS u FROM friends UNION ALL SELECT user_b FROM friends) f
    WHERE u <> ALL($2) GROUP BY u ORDER BY n DESC, u LIMIT $1`, [limit, [...banned]]);
  return rows.map(r => ({ id: r.u, count: r.n }));
}

const pair = (a, b) => (a < b ? [a, b] : [b, a]);

async function addFriend(a, b) { await pool.query('INSERT INTO friends (user_a, user_b) VALUES ($1,$2) ON CONFLICT DO NOTHING', pair(a, b)); }
async function removeFriend(a, b) {
  return (await pool.query('DELETE FROM friends WHERE user_a = $1 AND user_b = $2', pair(a, b))).rowCount > 0;
}
async function areFriends(a, b) {
  return (await pool.query('SELECT 1 FROM friends WHERE user_a = $1 AND user_b = $2', pair(a, b))).rowCount > 0;
}
async function friendsOf(u) {
  const { rows } = await pool.query('SELECT CASE WHEN user_a = $1 THEN user_b ELSE user_a END AS friend FROM friends WHERE user_a = $1 OR user_b = $1', [u]);
  return rows.map(r => r.friend);
}
// Blocking also removes any friendship between the two.
async function block(blocker, blocked) {
  await pool.query('INSERT INTO blocks (blocker, blocked) VALUES ($1,$2) ON CONFLICT DO NOTHING', [blocker, blocked]);
  return removeFriend(blocker, blocked);
}
async function blockedEither(a, b) {
  return (await pool.query('SELECT 1 FROM blocks WHERE (blocker = $1 AND blocked = $2) OR (blocker = $2 AND blocked = $1)', [a, b])).rowCount > 0;
}
async function hasBlocked(blocker, blocked) {
  return (await pool.query('SELECT 1 FROM blocks WHERE blocker = $1 AND blocked = $2', [blocker, blocked])).rowCount > 0;
}

module.exports = { topWins, topFriends, touch, firstSeen, unblock, addFriend, removeFriend, areFriends, friendsOf, block, blockedEither, hasBlocked, ban, unban, isBanned, eraseHistory, init, record, history, enabled, KEEP };
