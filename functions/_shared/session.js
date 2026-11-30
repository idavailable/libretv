// Cloudflare Pages/Workers 共用的会话签名工具。
// 会话值 = "<过期时间戳>.<HMAC-SHA256 签名>"，签名密钥来自环境变量 PASSWORD，
// 客户端拿不到 PASSWORD，因此无法伪造 Cookie，也不再把可离线爆破的哈希暴露到页面里。

const encoder = new TextEncoder();

export const SITE_COOKIE = 'ltv_site';

export function parseCookies(header) {
    const result = {};
    if (!header) return result;
    header.split(';').forEach(part => {
        const index = part.indexOf('=');
        if (index < 0) return;
        const key = part.slice(0, index).trim();
        if (!key) return;
        try {
            result[key] = decodeURIComponent(part.slice(index + 1).trim());
        } catch {
            // 忽略格式错误的 Cookie
        }
    });
    return result;
}

function toHex(buffer) {
    return Array.from(new Uint8Array(buffer))
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');
}

async function hmacHex(secret, value) {
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
    return toHex(signature);
}

export async function createSiteToken(env, ttlMs) {
    const expires = Date.now() + ttlMs;
    return `${expires}.${await hmacHex(env.PASSWORD, String(expires))}`;
}

export async function verifySiteSession(request, env) {
    if (!env.PASSWORD) return false;
    const token = parseCookies(request.headers.get('cookie'))[SITE_COOKIE];
    if (!token) return false;

    const [expires, signature] = token.split('.');
    if (!expires || !signature) return false;

    const expiresAt = parseInt(expires, 10);
    if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;

    const expected = await hmacHex(env.PASSWORD, expires);
    if (signature.length !== expected.length) return false;

    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
        diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
    }
    return diff === 0;
}

export function buildSiteCookie(value, maxAgeSeconds) {
    // Secure + HttpOnly + SameSite=Lax：前端脚本读不到，跨站子资源也不会携带
    return `${SITE_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export async function sha256Hex(value) {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
    return toHex(digest);
}
