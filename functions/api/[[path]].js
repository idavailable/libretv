// /api/auth/*  账号注册 / 登录 / 登出 / 当前用户
// /api/history 观看记录同步（需登录）
// 运行在 Cloudflare Pages Functions，使用 D1 绑定 DB。

import { checkRateLimit, resetRateLimit } from '../_shared/rate-limit.js';

const SESSION_COOKIE = 'ltv_user';
const SESSION_TTL_SECONDS = 90 * 24 * 60 * 60;
const PBKDF2_ITERATIONS = 10000;
const MAX_HISTORY_ITEMS = 100;

function json(data, status = 200, headers = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...headers
        }
    });
}

function bytesToHex(bytes) {
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return out;
}

function randomHex(size = 16) {
    const bytes = new Uint8Array(size);
    crypto.getRandomValues(bytes);
    return bytesToHex(bytes);
}

function getCookie(request, name) {
    const header = request.headers.get('Cookie') || '';
    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        if (part.slice(0, index).trim() === name) {
            try {
                return decodeURIComponent(part.slice(index + 1).trim());
            } catch {
                return null;
            }
        }
    }
    return null;
}

function sessionCookie(value, maxAge = SESSION_TTL_SECONDS) {
    return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRecoveryCode() {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    let raw = '';
    for (const byte of bytes) raw += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length];
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeRecoveryCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function sha256Hex(value) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return bytesToHex(new Uint8Array(digest));
}

function isPreviewDeployment(request, env) {
    // Pages 运行时提供当前分支：非 main（含 trae/agent-* 分支）即预览环境
    if (env.CF_PAGES_BRANCH) return env.CF_PAGES_BRANCH !== 'main';
    // 兜底：没有分支信息时按预览域名判断（生产部署别名也可以访问，故仅作兜底）
    return /^[a-z0-9-]+\.libretv-4gl\.pages\.dev$/i.test(new URL(request.url).hostname);
}

async function verifyTurnstile(request, env, token) {
    if (!env.TURNSTILE_SECRET_KEY) return true; // 未配置则跳过，兼容自托管
    // 预览环境域名不在 Turnstile 白名单，跳过校验
    if (isPreviewDeployment(request, env)) return true;
    if (!token) return false;
    try {
        const body = new URLSearchParams({
            secret: env.TURNSTILE_SECRET_KEY,
            response: String(token),
            remoteip: request.headers.get('CF-Connecting-IP') || ''
        });
        const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            body
        });
        const data = await response.json();
        return data.success === true;
    } catch {
        return false;
    }
}

async function hashPassword(password, saltHex, iterations) {
    const key = await crypto.subtle.importKey(
        'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: 'SHA-256' },
        key,
        256
    );
    return bytesToHex(new Uint8Array(bits));
}

async function sessionKey(env) {
    const secret = 'libretv-session:' + (env.AUTH_SECRET || env.PASSWORD || '');
    return crypto.subtle.importKey(
        'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']
    );
}

async function createSession(userId, sessionVersion, env) {
    const expires = Date.now() + SESSION_TTL_SECONDS * 1000;
    const payload = `${userId}.${sessionVersion}.${expires}`;
    const key = await sessionKey(env);
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
    return `${payload}.${bytesToHex(new Uint8Array(signature))}`;
}

async function readSession(request, env) {
    const token = getCookie(request, SESSION_COOKIE);
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 4) return null;
    const [userId, version, expires, signature] = parts;
    const expiresAt = parseInt(expires, 10);
    if (!userId || !Number.isFinite(expiresAt) || expiresAt < Date.now()) return null;
    if (!(env.AUTH_SECRET || env.PASSWORD)) return null;

    const key = await sessionKey(env);
    const expected = await crypto.subtle.sign(
        'HMAC', key, new TextEncoder().encode(`${userId}.${version}.${expires}`)
    );
    const expectedHex = bytesToHex(new Uint8Array(expected));
    if (expectedHex.length !== signature.length) return null;
    let diff = 0;
    for (let i = 0; i < expectedHex.length; i++) {
        diff |= expectedHex.charCodeAt(i) ^ signature.charCodeAt(i);
    }
    return diff === 0 ? { userId, version: parseInt(version, 10) || 1 } : null;
}

async function requireUser(request, env) {
    const session = await readSession(request, env);
    if (!session) return { user: null };
    const user = await env.DB
        .prepare('SELECT id, username, session_version FROM users WHERE id = ?')
        .bind(session.userId)
        .first();
    // 改密码 / 注销后 session_version 递增，旧设备上的 Cookie 立即失效
    if (!user || (user.session_version || 1) !== session.version) return { user: null };
    return { user };
}

function clientKey(request) {
    return 'account:' + (request.headers.get('CF-Connecting-IP') || 'unknown');
}

async function checkLoginRate(request, env) {
    return checkRateLimit(env.DB, clientKey(request));
}

async function resetLoginRate(request, env) {
    await resetRateLimit(env.DB, clientKey(request));
}

function normalizeHistoryItem(item, userId) {
    const showKey = String(item.showIdentifier || item.url || item.title || '').slice(0, 300);
    if (!showKey) return null;
    return {
        userId,
        showKey,
        title: String(item.title || '').slice(0, 300),
        sourceName: String(item.sourceName || '').slice(0, 100),
        sourceCode: String(item.sourceCode || '').slice(0, 100),
        vodId: String(item.vod_id || '').slice(0, 100),
        url: String(item.url || '').slice(0, 2000),
        episodeIndex: Number.isFinite(Number(item.episodeIndex)) ? Number(item.episodeIndex) : 0,
        position: Number.isFinite(Number(item.playbackPosition)) ? Number(item.playbackPosition) : 0,
        duration: Number.isFinite(Number(item.duration)) ? Number(item.duration) : 0,
        episodes: JSON.stringify(Array.isArray(item.episodes) ? item.episodes.slice(0, 500) : []),
        updatedAt: Number.isFinite(Number(item.timestamp)) ? Number(item.timestamp) : Date.now()
    };
}

function rowToHistoryItem(row) {
    let episodes = [];
    try {
        episodes = JSON.parse(row.episodes_json || '[]');
    } catch {
        episodes = [];
    }
    return {
        showIdentifier: row.show_key,
        title: row.title,
        sourceName: row.source_name || '',
        sourceCode: row.source_code || '',
        vod_id: row.vod_id || '',
        url: row.url || '',
        episodeIndex: row.episode_index || 0,
        playbackPosition: row.position || 0,
        duration: row.duration || 0,
        episodes,
        timestamp: row.updated_at
    };
}

async function handleRegister(request, env) {
    if (!env.AUTH_SECRET && !env.PASSWORD) {
        return json({ ok: false, error: '服务端未配置 AUTH_SECRET' }, 500);
    }
    if (!(await checkLoginRate(request, env))) return json({ ok: false, error: '尝试次数过多，请稍后再试' }, 429);
    let body;
    try {
        body = await request.json();
    } catch {
        return json({ ok: false, error: '请求格式错误' }, 400);
    }
    // 设置了 REGISTER_CODE 即开启邀请制；未设置时保持开放注册
    if (env.REGISTER_CODE && String(body?.code || '') !== String(env.REGISTER_CODE)) {
        return json({ ok: false, error: '邀请码错误' }, 403);
    }
    const username = String(body?.username || '').trim().toLowerCase();
    const password = String(body?.password || '');
    if (!/^[a-z0-9_]{3,32}$/.test(username)) {
        return json({ ok: false, error: '用户名需为 3-32 位字母、数字或下划线' }, 400);
    }
    if (password.length < 6 || password.length > 72) {
        return json({ ok: false, error: '密码长度需为 6-72 位' }, 400);
    }

    if (!(await verifyTurnstile(request, env, body?.turnstileToken))) {
        return json({ ok: false, error: '人机验证失败，请刷新后重试' }, 403);
    }

    const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
    // 不直接暴露“用户名已存在”，降低账号枚举
    if (existing) return json({ ok: false, error: '注册失败，请更换用户名重试' }, 409);

    const iterations = Number(env.PBKDF2_ITERATIONS) || PBKDF2_ITERATIONS;
    const salt = randomHex(16);
    const passwordHash = await hashPassword(password, salt, iterations);
    const id = crypto.randomUUID();
    const recoveryCode = generateRecoveryCode();
    const recoveryHash = await sha256Hex(normalizeRecoveryCode(recoveryCode));
    try {
        await env.DB.prepare(
            'INSERT INTO users (id, username, salt, password_hash, iterations, recovery_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).bind(id, username, salt, passwordHash, iterations, recoveryHash, Date.now()).run();
    } catch {
        return json({ ok: false, error: '注册失败，请更换用户名重试' }, 409);
    }

    await resetLoginRate(request, env);
    const token = await createSession(id, 1, env);
    // recoveryCode 只在本次响应返回一次，用于忘记密码时找回
    return json({ ok: true, user: { id, username }, recoveryCode }, 200, { 'Set-Cookie': sessionCookie(token) });
}

async function handleLogin(request, env) {
    if (!env.AUTH_SECRET && !env.PASSWORD) {
        return json({ ok: false, error: '服务端未配置 AUTH_SECRET' }, 500);
    }
    if (!(await checkLoginRate(request, env))) return json({ ok: false, error: '尝试次数过多，请稍后再试' }, 429);
    let body;
    try {
        body = await request.json();
    } catch {
        return json({ ok: false, error: '请求格式错误' }, 400);
    }
    const username = String(body?.username || '').trim().toLowerCase();
    const password = String(body?.password || '');
    if (!username || !password) return json({ ok: false, error: '请输入用户名和密码' }, 400);

    const user = await env.DB.prepare(
        'SELECT id, username, salt, password_hash, iterations, session_version FROM users WHERE username = ?'
    ).bind(username).first();
    if (!user) return json({ ok: false, error: '用户名或密码错误' }, 401);

    const hash = await hashPassword(password, user.salt, user.iterations || PBKDF2_ITERATIONS);
    if (hash !== user.password_hash) return json({ ok: false, error: '用户名或密码错误' }, 401);

    await resetLoginRate(request, env);
    const token = await createSession(user.id, user.session_version || 1, env);
    return json({ ok: true, user: { id: user.id, username: user.username } }, 200, {
        'Set-Cookie': sessionCookie(token)
    });
}

async function handleChangePassword(request, env, user) {
    let body;
    try {
        body = await request.json();
    } catch {
        return json({ ok: false, error: '请求格式错误' }, 400);
    }
    const currentPassword = String(body?.currentPassword || '');
    const newPassword = String(body?.newPassword || '');
    if (newPassword.length < 6 || newPassword.length > 72) {
        return json({ ok: false, error: '新密码长度需为 6-72 位' }, 400);
    }

    const row = await env.DB.prepare(
        'SELECT salt, password_hash, iterations FROM users WHERE id = ?'
    ).bind(user.id).first();
    if (!row) return json({ ok: false, error: '账号不存在' }, 404);

    const currentHash = await hashPassword(currentPassword, row.salt, row.iterations || PBKDF2_ITERATIONS);
    if (currentHash !== row.password_hash) {
        return json({ ok: false, error: '当前密码错误' }, 401);
    }

    const iterations = Number(env.PBKDF2_ITERATIONS) || PBKDF2_ITERATIONS;
    const salt = randomHex(16);
    const passwordHash = await hashPassword(newPassword, salt, iterations);
    const nextVersion = (user.session_version || 1) + 1;
    await env.DB.prepare(
        'UPDATE users SET salt = ?, password_hash = ?, iterations = ?, session_version = ? WHERE id = ?'
    ).bind(salt, passwordHash, iterations, nextVersion, user.id).run();

    // 其他设备上的旧会话立即失效；当前设备换发新 Cookie，避免被自己踢下线
    const token = await createSession(user.id, nextVersion, env);
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token) });
}

async function handleDeleteAccount(env, user) {
    await env.DB.batch([
        env.DB.prepare('DELETE FROM watch_history WHERE user_id = ?').bind(user.id),
        env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id)
    ]);
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
}

async function handleResetPassword(request, env) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!(await checkRateLimit(env.DB, 'reset:' + ip, 5, 10 * 60 * 1000))) {
        return json({ ok: false, error: '尝试次数过多，请稍后再试' }, 429);
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return json({ ok: false, error: '请求格式错误' }, 400);
    }

    // 注册/登录都存小写，找回密码也要统一，否则输大写就找不到账号
    const username = String(body?.username || '').trim().toLowerCase();
    const recoveryCode = normalizeRecoveryCode(body?.recoveryCode);
    const newPassword = String(body?.newPassword || '');
    if (newPassword.length < 6 || newPassword.length > 72) {
        return json({ ok: false, error: '新密码长度需为 6-72 位' }, 400);
    }

    const user = await env.DB.prepare(
        'SELECT id, username, session_version, recovery_hash FROM users WHERE username = ?'
    ).bind(username).first();
    if (!user || !user.recovery_hash || (await sha256Hex(recoveryCode)) !== user.recovery_hash) {
        return json({ ok: false, error: '用户名或恢复码错误' }, 401);
    }

    const iterations = Number(env.PBKDF2_ITERATIONS) || PBKDF2_ITERATIONS;
    const salt = randomHex(16);
    const passwordHash = await hashPassword(newPassword, salt, iterations);
    const nextVersion = (user.session_version || 1) + 1;
    // 恢复码一次性使用，重置成功后换发新的
    const nextRecoveryCode = generateRecoveryCode();
    const nextRecoveryHash = await sha256Hex(normalizeRecoveryCode(nextRecoveryCode));

    await env.DB.prepare(
        'UPDATE users SET salt = ?, password_hash = ?, iterations = ?, session_version = ?, recovery_hash = ? WHERE id = ?'
    ).bind(salt, passwordHash, iterations, nextVersion, nextRecoveryHash, user.id).run();

    await resetRateLimit(env.DB, 'reset:' + ip);
    const token = await createSession(user.id, nextVersion, env);
    return json({
        ok: true,
        user: { id: user.id, username: user.username },
        recoveryCode: nextRecoveryCode
    }, 200, { 'Set-Cookie': sessionCookie(token) });
}

async function handleRegenerateRecovery(request, env, user) {
    let body;
    try {
        body = await request.json();
    } catch {
        return json({ ok: false, error: '请求格式错误' }, 400);
    }
    const currentPassword = String(body?.currentPassword || '');
    const row = await env.DB.prepare(
        'SELECT salt, password_hash, iterations FROM users WHERE id = ?'
    ).bind(user.id).first();
    if (!row) return json({ ok: false, error: '账号不存在' }, 404);
    const currentHash = await hashPassword(currentPassword, row.salt, row.iterations || PBKDF2_ITERATIONS);
    if (currentHash !== row.password_hash) {
        return json({ ok: false, error: '当前密码错误' }, 401);
    }

    const recoveryCode = generateRecoveryCode();
    const recoveryHash = await sha256Hex(normalizeRecoveryCode(recoveryCode));
    await env.DB.prepare('UPDATE users SET recovery_hash = ? WHERE id = ?')
        .bind(recoveryHash, user.id).run();
    return json({ ok: true, recoveryCode });
}

async function handleHistoryGet(request, env, user) {
    const result = await env.DB.prepare(
        'SELECT * FROM watch_history WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?'
    ).bind(user.id, MAX_HISTORY_ITEMS).all();
    return json({ ok: true, items: (result.results || []).map(rowToHistoryItem) });
}

async function handleHistoryPut(request, env, user) {
    let body;
    try {
        body = await request.json();
    } catch {
        return json({ ok: false, error: '请求格式错误' }, 400);
    }
    const items = Array.isArray(body?.items) ? body.items.slice(0, MAX_HISTORY_ITEMS) : [];
    const rows = items.map(item => normalizeHistoryItem(item, user.id)).filter(Boolean);
    if (rows.length === 0) return json({ ok: true, synced: 0 });

    const statement = `
        INSERT INTO watch_history
            (user_id, show_key, title, source_name, source_code, vod_id, url, episode_index, position, duration, episodes_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, show_key) DO UPDATE SET
            title = excluded.title,
            source_name = excluded.source_name,
            source_code = excluded.source_code,
            vod_id = excluded.vod_id,
            url = excluded.url,
            episode_index = excluded.episode_index,
            position = excluded.position,
            duration = excluded.duration,
            episodes_json = excluded.episodes_json,
            updated_at = excluded.updated_at
        WHERE excluded.updated_at >= watch_history.updated_at
    `;

    for (let i = 0; i < rows.length; i += 40) {
        const chunk = rows.slice(i, i + 40);
        await env.DB.batch(chunk.map(row => env.DB.prepare(statement).bind(
            row.userId, row.showKey, row.title, row.sourceName, row.sourceCode,
            row.vodId, row.url, row.episodeIndex, row.position, row.duration,
            row.episodes, row.updatedAt
        )));
    }
    return json({ ok: true, synced: rows.length });
}

async function handleLogPost(request, env) {
    // 只接受本站页面发起的日志上报，降低被脚本刷写的概率
    if (request.headers.get('sec-fetch-site') === 'cross-site') {
        return json({ ok: false, error: 'forbidden' }, 403);
    }
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!(await checkRateLimit(env.DB, 'log:' + ip, 30, 60 * 1000))) {
        return json({ ok: false, error: '请求过于频繁' }, 429);
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return json({ ok: false, error: '请求格式错误' }, 400);
    }

    const message = String(body?.message || '').slice(0, 500);
    if (!message) return json({ ok: true });

    await env.DB.prepare(
        'INSERT INTO app_logs (level, message, stack, page, ua, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(
        String(body?.level || 'error').slice(0, 20),
        message,
        String(body?.stack || '').slice(0, 1500),
        String(body?.page || '').slice(0, 300),
        String(request.headers.get('user-agent') || '').slice(0, 300),
        ip,
        Date.now()
    ).run();

    // 采样清理：日志保留 30 天，限流表清理过期行，避免无限增长
    if (Math.random() < 0.2) {
        const expiry = Date.now() - 30 * 24 * 60 * 60 * 1000;
        try {
            await env.DB.batch([
                env.DB.prepare('DELETE FROM app_logs WHERE created_at < ?').bind(expiry),
                env.DB.prepare('DELETE FROM login_attempts WHERE reset_at < ?').bind(Date.now() - 24 * 60 * 60 * 1000)
            ]);
        } catch {
            // 清理失败不影响日志写入
        }
    }

    return json({ ok: true });
}

async function handleLogGet(env) {
    const result = await env.DB.prepare(
        'SELECT id, level, message, stack, page, ua, ip, created_at FROM app_logs ORDER BY id DESC LIMIT 200'
    ).all();
    return json({ ok: true, items: result.results || [] });
}

export async function onRequest(context) {
    const { request, env } = context;
    if (!env.DB) return json({ ok: false, error: 'D1 未绑定' }, 500);

    const route = (context.params.path || []).join('/');
    const method = request.method;

    if (route === 'auth/register' && method === 'POST') return handleRegister(request, env);
    if (route === 'auth/login' && method === 'POST') return handleLogin(request, env);
    if (route === 'auth/logout' && method === 'POST') {
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
    }
    if (route === 'auth/me' && method === 'GET') {
        const { user } = await requireUser(request, env);
        return json({ ok: true, user });
    }
    if (route === 'auth/password' && method === 'POST') {
        const { user } = await requireUser(request, env);
        if (!user) return json({ ok: false, error: '请先登录' }, 401);
        return handleChangePassword(request, env, user);
    }
    if (route === 'auth/account' && method === 'DELETE') {
        const { user } = await requireUser(request, env);
        if (!user) return json({ ok: false, error: '请先登录' }, 401);
        return handleDeleteAccount(env, user);
    }
    if (route === 'auth/reset' && method === 'POST') return handleResetPassword(request, env);
    if (route === 'auth/recovery' && method === 'POST') {
        const { user } = await requireUser(request, env);
        if (!user) return json({ ok: false, error: '请先登录' }, 401);
        return handleRegenerateRecovery(request, env, user);
    }
    if (route === 'log' && method === 'POST') return handleLogPost(request, env);
    if (route === 'log' && method === 'GET') {
        const { user } = await requireUser(request, env);
        if (!user || user.username !== (env.ADMIN_USERNAME || 'admin')) {
            return json({ ok: false, error: '无权限' }, 403);
        }
        return handleLogGet(env);
    }

    if (route === 'history' || route.startsWith('history/')) {
        const { user } = await requireUser(request, env);
        if (!user) return json({ ok: false, error: '请先登录' }, 401);

        if (route === 'history' && method === 'GET') return handleHistoryGet(request, env, user);
        if (route === 'history' && method === 'PUT') return handleHistoryPut(request, env, user);
        if (route === 'history' && method === 'DELETE') {
            await env.DB.prepare('DELETE FROM watch_history WHERE user_id = ?').bind(user.id).run();
            return json({ ok: true });
        }
        if (route.startsWith('history/') && method === 'DELETE') {
            const showKey = decodeURIComponent(route.slice('history/'.length));
            await env.DB.prepare('DELETE FROM watch_history WHERE user_id = ? AND show_key = ?')
                .bind(user.id, showKey).run();
            return json({ ok: true });
        }
    }

    return json({ ok: false, error: '未找到接口' }, 404);
}
