// 站点访问密码的服务端校验：登录成功后下发 HttpOnly 会话 Cookie，
// 页面里不再注入任何密码哈希。

import { verifySiteSession, createSiteToken, buildSiteCookie, sha256Hex } from '../../_shared/session.js';

const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 10;

// 单实例内存限流（Workers isolate 级别），用于挡住简单的暴力尝试
const attempts = new Map();

function json(body, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json;charset=utf-8',
            'Cache-Control': 'no-store',
            ...extraHeaders
        }
    });
}

export async function onRequest(context) {
    const { request, env } = context;
    const route = (context.params.path || []).join('/');

    if (!env.PASSWORD) {
        return json({ cookieAuth: true, protected: false, authenticated: true });
    }

    if (route === 'status' && request.method === 'GET') {
        return json({
            cookieAuth: true,
            protected: true,
            authenticated: await verifySiteSession(request, env)
        });
    }

    if (route === 'logout' && request.method === 'POST') {
        return json({ ok: true }, 200, { 'Set-Cookie': buildSiteCookie('', 0) });
    }

    if (route === '' && request.method === 'POST') {
        const ip = request.headers.get('cf-connecting-ip') || 'unknown';
        const now = Date.now();
        let record = attempts.get(ip);
        if (!record || now > record.resetAt) {
            record = { count: 0, resetAt: now + WINDOW_MS };
            attempts.set(ip, record);
        }
        if (record.count >= MAX_ATTEMPTS) {
            return json({ ok: false, error: '尝试次数过多，请稍后再试' }, 429);
        }
        record.count += 1;

        let body;
        try {
            body = await request.json();
        } catch {
            return json({ ok: false, error: '请求格式错误' }, 400);
        }

        const provided = await sha256Hex(String(body?.password || ''));
        const expected = await sha256Hex(env.PASSWORD);
        if (provided !== expected) {
            return json({ ok: false, error: '密码错误' }, 401);
        }

        record.count = 0;
        const token = await createSiteToken(env, SESSION_TTL_MS);
        return json({ ok: true }, 200, {
            'Set-Cookie': buildSiteCookie(token, Math.floor(SESSION_TTL_MS / 1000))
        });
    }

    return json({ ok: false, error: 'Not Found' }, 404);
}
