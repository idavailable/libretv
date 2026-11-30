// 登录/注册限流：优先写 D1（跨 isolate 生效），D1 不可用时退回进程内内存。
// 使用 login_attempts(ip TEXT PRIMARY KEY, count INTEGER, reset_at INTEGER)。

export const RATE_WINDOW_MS = 10 * 60 * 1000;
export const RATE_MAX_ATTEMPTS = 10;

const memory = new Map();

function memoryCheck(key, max, windowMs) {
    const now = Date.now();
    let record = memory.get(key);
    if (!record || now > record.resetAt) {
        record = { count: 0, resetAt: now + windowMs };
        memory.set(key, record);
    }
    if (record.count >= max) return false;
    record.count += 1;
    return true;
}

export async function checkRateLimit(db, key, max = RATE_MAX_ATTEMPTS, windowMs = RATE_WINDOW_MS) {
    if (!db) return memoryCheck(key, max, windowMs);
    const now = Date.now();
    try {
        const row = await db
            .prepare('SELECT count, reset_at FROM login_attempts WHERE ip = ?')
            .bind(key)
            .first();
        if (!row || now > row.reset_at) {
            await db
                .prepare('INSERT INTO login_attempts (ip, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(ip) DO UPDATE SET count = 1, reset_at = excluded.reset_at')
                .bind(key, now + windowMs)
                .run();
            return true;
        }
        if (row.count >= max) return false;
        await db
            .prepare('UPDATE login_attempts SET count = count + 1 WHERE ip = ?')
            .bind(key)
            .run();
        return true;
    } catch (error) {
        console.warn('D1 限流不可用，退回内存限流:', error.message);
        return memoryCheck(key, max, windowMs);
    }
}

export async function resetRateLimit(db, key) {
    memory.delete(key);
    if (!db) return;
    try {
        await db.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(key).run();
    } catch {
        // 忽略清理失败
    }
}
