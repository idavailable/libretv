import path from 'path';
import express from 'express';
import axios from 'axios';
import cors from 'cors';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';
import zlib from 'zlib';
import dns from 'dns/promises';
import net from 'net';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const config = {
  port: process.env.PORT || 8080,
  password: process.env.PASSWORD || '',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  timeout: parseInt(process.env.REQUEST_TIMEOUT || '5000'),
  maxRetries: parseInt(process.env.MAX_RETRIES || '2'),
  cacheMaxAge: process.env.CACHE_MAX_AGE || '1d',
  userAgent: process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
  debug: process.env.DEBUG === 'true'
};

// 会话 Cookie 配置。默认不再接受 URL 上的 auth 哈希（旧方案等于把可离线爆破的
// 校验值交给客户端），只有显式开启 ALLOW_QUERY_AUTH=true 才兼容旧客户端。
const AUTH_COOKIE = 'ltv_auth';
const AUTH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ALLOW_QUERY_AUTH = process.env.ALLOW_QUERY_AUTH === 'true';
const MAX_REDIRECTS = 5;

// 自建日志目录（Docker 部署可挂载持久化）
const LOG_DIR = path.join(__dirname, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

const log = (...args) => {
  if (config.debug) {
    console.log('[DEBUG]', ...args);
  }
};

const app = express();

app.use(cors({
  origin: config.corsOrigin,
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  next();
});

// 轻量 gzip 压缩（Node 内置 zlib，无需额外依赖）。
// 只处理本地静态文本资源，视频/图片等已压缩或大体积的代理响应直接跳过，
// 避免把二进制内容整体缓冲进内存。JS 包总计约 1MB，压缩后体积可降 ~70%。
const COMPRESSIBLE_PATH = /\.(?:html?|css|js|mjs|json|svg|txt|xml|map)$/i;
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:javascript|json|xml|xhtml\+xml|rss\+xml)|image\/svg\+xml)/i;

app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (/^\/proxy(\/|$)/.test(req.path)) return next();
  if (req.path !== '/' && !COMPRESSIBLE_PATH.test(req.path)) return next();
  if (!/\bgzip\b/i.test(req.headers['accept-encoding'] || '')) return next();

  const chunks = [];
  let size = 0;
  const write = res.write;
  const end = res.end;

  const collect = (chunk, encoding) => {
    if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    chunks.push(buf);
    size += buf.length;
  };

  res.write = function (chunk, encoding, callback) {
    collect(chunk, encoding);
    if (typeof encoding === 'function') encoding();
    else if (typeof callback === 'function') callback();
    return true;
  };

  res.end = function (chunk, encoding, callback) {
    collect(chunk, encoding);
    if (typeof chunk === 'function') callback = chunk;
    if (typeof encoding === 'function') callback = encoding;

    const body = Buffer.concat(chunks, size);
    const status = res.statusCode;
    const contentType = String(res.getHeader('Content-Type') || '');
    const shouldCompress = status >= 200 && status < 300 && size >= 1024 &&
      !res.getHeader('Content-Encoding') && COMPRESSIBLE_TYPE.test(contentType);

    if (!shouldCompress) {
      if (size > 0) write.call(res, body);
      return end.call(res, callback);
    }

    zlib.gzip(body, (error, compressed) => {
      if (error) {
        if (size > 0) write.call(res, body);
        return end.call(res, callback);
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', compressed.length);
      write.call(res, compressed);
      end.call(res, callback);
    });
  };

  next();
});

// 密码哈希在启动时计算一次，供页面注入、会话签名和代理鉴权复用
const passwordHash = config.password
  ? crypto.createHash('sha256').update(config.password).digest('hex')
  : '';

// 页面模板缓存：启动时读取一次并注入运行时占位符。
// 之前的实现在每个请求里同步读盘 + 重新计算哈希，属于热路径上的无谓 IO。
// 注意：Node 部署不再把密码哈希写进 HTML，改为登录后下发 HttpOnly 会话 Cookie。
const AUTH_MODE = 'cookie';

function loadPageTemplate(fileName) {
  try {
    return fs.readFileSync(path.join(__dirname, fileName), 'utf8')
      .split('{{PASSWORD}}').join('')
      .split('{{AUTH_MODE}}').join(AUTH_MODE)
      .split('{{PASSWORD_PROTECTED}}').join(config.password ? 'true' : 'false')
      .split('{{SITE_AUTH_ENDPOINT}}').join('/api/auth')
      .split('{{TURNSTILE_SITE_KEY}}').join(process.env.TURNSTILE_SITE_KEY || '');
  } catch (error) {
    console.error(`读取页面模板失败 (${fileName}):`, error.message);
    return null;
  }
}

const pageCache = {
  index: loadPageTemplate('index.html'),
  player: loadPageTemplate('player.html')
};

function servePage(req, res, pageName) {
  const cached = pageCache[pageName];
  if (cached === null) {
    return res.status(500).send('读取静态页面失败');
  }
  // 每个请求只做一次廉价的字符串替换，把「当前 Cookie 是否已登录」告诉前端，
  // 避免前端首屏再发一次 status 请求造成鉴权竞态。
  const content = cached.split('{{AUTH_VERIFIED}}').join(verifyAuthCookie(req) ? 'true' : 'false');
  // HTML 走协商缓存（ETag），部署更新后可立即生效
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(content);
}

app.get(['/', '/index.html'], (req, res) => servePage(req, res, 'index'));
app.get('/player.html', (req, res) => servePage(req, res, 'player'));
app.get('/s=:keyword', (req, res) => servePage(req, res, 'index'));

// ---------- 会话鉴权（服务端校验密码 + HttpOnly Cookie） ----------

function parseCookies(header) {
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

function signAuthExpiry(expires) {
  return crypto.createHmac('sha256', passwordHash).update(String(expires)).digest('hex');
}

function verifyAuthCookie(req) {
  if (!passwordHash) return false;
  const token = parseCookies(req.headers.cookie)[AUTH_COOKIE];
  if (!token) return false;
  const [expires, signature] = token.split('.');
  if (!expires || !signature) return false;
  const expiresAt = parseInt(expires, 10);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;
  const expected = Buffer.from(signAuthExpiry(expires), 'hex');
  const received = Buffer.from(signature, 'hex');
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

// 登录接口限频：同一 IP 10 分钟内最多 10 次尝试
const authAttempts = new Map();
const AUTH_WINDOW_MS = 10 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = 10;

app.post('/api/auth', express.json({ limit: '2kb' }), (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let record = authAttempts.get(ip);
  if (!record || now > record.resetAt) {
    record = { count: 0, resetAt: now + AUTH_WINDOW_MS };
    authAttempts.set(ip, record);
  }
  if (record.count >= AUTH_MAX_ATTEMPTS) {
    return res.status(429).json({ ok: false, error: '尝试次数过多，请稍后再试' });
  }
  record.count += 1;

  if (!passwordHash) {
    return res.status(400).json({ ok: false, error: '服务端未设置密码' });
  }
  const provided = typeof req.body?.password === 'string' ? req.body.password : '';
  const providedHash = crypto.createHash('sha256').update(provided).digest();
  if (!crypto.timingSafeEqual(providedHash, Buffer.from(passwordHash, 'hex'))) {
    return res.status(401).json({ ok: false, error: '密码错误' });
  }

  record.count = 0;
  const expiresAt = now + AUTH_TTL_MS;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  res.cookie(AUTH_COOKIE, `${expiresAt}.${signAuthExpiry(expiresAt)}`, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure || forwardedProto === 'https',
    maxAge: AUTH_TTL_MS,
    path: '/'
  });
  res.json({ ok: true });
});

app.get('/api/auth/status', (req, res) => {
  res.json({
    cookieAuth: true,
    protected: !!config.password,
    authenticated: verifyAuthCookie(req)
  });
});

// 前端异常日志：追加写入 logs/app.log（单 IP 每分钟最多 30 条）
const logHits = new Map();
app.post('/api/log', express.json({ limit: '8kb' }), (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  let record = logHits.get(ip);
  if (!record || now > record.resetAt) {
    record = { count: 0, resetAt: now + 60 * 1000 };
    logHits.set(ip, record);
  }
  if (record.count >= 30) return res.status(429).json({ ok: false });
  record.count += 1;

  const message = String(req.body?.message || '').slice(0, 500);
  if (!message) return res.json({ ok: true });

  const line = JSON.stringify({
    at: new Date().toISOString(),
    level: String(req.body?.level || 'error').slice(0, 20),
    message,
    page: String(req.body?.page || '').slice(0, 300),
    stack: String(req.body?.stack || '').slice(0, 1500),
    ua: String(req.headers['user-agent'] || '').slice(0, 300),
    ip
  });
  fs.appendFile(path.join(LOG_DIR, 'app.log'), line + '\n', () => {});
  res.json({ ok: true });
});

// ---------- 目标地址校验（防 SSRF） ----------

const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'localhost.localdomain', 'ip6-localhost', 'metadata', 'metadata.google.internal'
]);
const envBlockedHostnames = (process.env.BLOCKED_HOSTS || 'localhost,127.0.0.1,0.0.0.0,::1')
  .split(',').map(item => item.trim().toLowerCase()).filter(Boolean);

function isBlockedIp(address) {
  if (!address) return true;
  const ip = address.toLowerCase();

  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::') return true;
    if (ip.startsWith('fe80') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
    return false;
  }

  if (!net.isIPv4(ip)) return true;
  const [a, b] = ip.split('.').map(Number);
  if ([a, b].some(num => !Number.isFinite(num))) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

// DNS 解析结果缓存，避免每个代理请求都查一次 DNS
const dnsCache = new Map();
const DNS_CACHE_TTL = 5 * 60 * 1000;

async function resolvesToPublicHost(hostname) {
  const cached = dnsCache.get(hostname);
  if (cached && Date.now() - cached.at < DNS_CACHE_TTL) return cached.ok;

  let ok = false;
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    ok = records.length > 0 && records.every(record => !isBlockedIp(record.address));
  } catch {
    ok = false;
  }
  if (dnsCache.size > 500) dnsCache.clear();
  dnsCache.set(hostname, { ok, at: Date.now() });
  return ok;
}

async function isValidTargetUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) return false;
  if (BLOCKED_HOSTNAMES.has(hostname)) return false;
  if (envBlockedHostnames.includes(hostname)) return false;
  if (hostname.endsWith('.local') || hostname.endsWith('.internal')) return false;

  if (net.isIP(hostname)) return !isBlockedIp(hostname);
  return await resolvesToPublicHost(hostname);
}

// 根据目标 URL 生成防盗链所需的 Referer
function buildReferer(targetUrl) {
  try {
    const { origin, hostname } = new URL(targetUrl);
    if (/(^|\.)doubanio\.com$|(^|\.)douban\.com$/.test(hostname)) {
      return 'https://movie.douban.com/';
    }
    return `${origin}/`;
  } catch {
    return undefined;
  }
}

// 手动跟随重定向，每一跳都重新做目标校验，避免 302 到内网地址
async function safeFetch(targetUrl, headers) {
  let currentUrl = targetUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await isValidTargetUrl(currentUrl))) {
      const error = new Error('目标地址不被允许');
      error.code = 'EBADTARGET';
      throw error;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeout);
    let response;
    try {
      response = await fetch(currentUrl, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { ...headers, Referer: buildReferer(currentUrl) }
      });
    } finally {
      clearTimeout(timer);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) return response;
      try {
        await response.arrayBuffer();
      } catch {
        // 丢弃重定向响应体
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return response;
  }

  const error = new Error('重定向次数过多');
  error.code = 'ETOOMANYREDIRECTS';
  throw error;
}

// ---------- 代理 ----------

// 验证代理请求的鉴权：优先校验 HttpOnly 会话 Cookie；
// 仅在 ALLOW_QUERY_AUTH=true 时兼容旧的 ?auth=<sha256>&t=<ts> 方案。
function validateProxyAuth(req) {
  // 未设置访问密码时（注册制部署），代理对本站页面开放，拦截跨站引用
  if (!config.password) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== host) return false;
      } catch {
        return false;
      }
    }
    if (req.headers.referer) {
      try {
        if (new URL(req.headers.referer).host !== host) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
  if (verifyAuthCookie(req)) return true;

  if (!ALLOW_QUERY_AUTH) {
    console.warn('代理请求鉴权失败：未携带有效会话');
    return false;
  }

  const authHash = req.query.auth;
  const timestamp = req.query.t;
  if (!passwordHash || !authHash || authHash !== passwordHash) {
    console.warn('代理请求鉴权失败：密码哈希不匹配');
    return false;
  }
  if (timestamp) {
    const maxAge = 10 * 60 * 1000;
    if (Date.now() - parseInt(timestamp, 10) > maxAge) {
      console.warn('代理请求鉴权失败：时间戳过期');
      return false;
    }
  }
  return true;
}

// 注意：必须用通配符捕获，因为前端编码后的目标 URL 里含 %2F（斜杠）。
// 若用 '/proxy/:encodedUrl' 单段路由，Express 解码出斜杠后会导致路由不匹配 → 400。
const handleProxy = async (req, res) => {
  try {
    if (!validateProxyAuth(req)) {
      return res.status(401).json({
        success: false,
        error: '代理访问未授权：请先完成密码验证'
      });
    }

    // 从原始请求 URL 中截取 /proxy/ 之后的部分（不能依赖 req.path，
    // 因为挂载在 '/proxy' 上时 req.path 已不含该前缀）。
    // 注意：不能用 URL 解析，否则 %2F 会被提前解码；
    // 这里取 rawUrl 中 '?' 之前的部分手工裁剪。
    const rawUrl = req.originalUrl || req.url || '';
    const queryIndex = rawUrl.indexOf('?');
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const encodedUrl = rawPath.replace(/^\/proxy\/?/, '');

    let targetUrl;
    try {
      targetUrl = decodeURIComponent(encodedUrl);
    } catch {
      return res.status(400).send('无效的 URL 编码');
    }

    // 某些运行时会把 %2F 直接解成 /，此时 encodedUrl 已是明文 URL
    if (!/^https?:\/\//i.test(targetUrl) && /^https?:\/\//i.test(encodedUrl)) {
      targetUrl = encodedUrl;
    }

    log(`代理请求: ${targetUrl}`);

    // 使用原生 fetch（undici）而不是 axios：
    //  1) axios 会读取 HTTPS_PROXY/HTTP_PROXY 环境变量，在存在本地代理时会把
    //     请求发成明文 HTTP 到 443 端口，导致上游返回
    //     "The plain http request was sent to https port" (400)，图片全部取不到；
    //  2) fetch 返回 ArrayBuffer，天然二进制安全，不会破坏图片字节。
    const maxRetries = config.maxRetries;
    let retries = 0;

    const requestHeaders = {
      'User-Agent': config.userAgent,
      'Accept': '*/*'
    };

    const makeRequest = async () => {
      try {
        return await safeFetch(targetUrl, requestHeaders);
      } catch (error) {
        // 超时/非法目标/重定向过多都不值得重试
        const noRetry = error.name === 'AbortError' || error.code === 'EBADTARGET' || error.code === 'ETOOMANYREDIRECTS';
        if (!noRetry && retries < maxRetries) {
          retries++;
          log(`重试请求 (${retries}/${maxRetries}): ${targetUrl}`);
          return makeRequest();
        }
        throw error;
      }
    };

    const response = await makeRequest();

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error(`代理上游返回 ${response.status}: ${errBody.slice(0, 300)}`);
      return res.status(response.status).send(errBody || `上游返回 ${response.status}`);
    }

    // 转发响应头（过滤敏感头）
    const headers = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    const sensitiveHeaders = (
      process.env.FILTERED_HEADERS ||
      'content-security-policy,cookie,set-cookie,x-frame-options,access-control-allow-origin'
    ).split(',');

    sensitiveHeaders.forEach(header => delete headers[header]);

    // 关键：fetch 已经把响应体解压并完整读入内存，
    // 上游的 content-length / content-encoding / transfer-encoding 都不再适用。
    // 若继续转发 transfer-encoding: chunked 同时又带上 content-length，
    // 会产生非法 HTTP 响应，浏览器/客户端直接解析失败。
    // 这里全部删掉，让 Node 按实际字节自行决定帧格式。
    delete headers['content-length'];
    delete headers['content-encoding'];
    delete headers['transfer-encoding'];
    delete headers['Content-Length'];
    delete headers['Content-Encoding'];
    delete headers['Transfer-Encoding'];
    res.set(headers);

    // 允许跨域取图（前端 <img> / fetch 均可用）
    res.setHeader('Access-Control-Allow-Origin', '*');

    // 封面图等内容重复访问率高：覆盖上游常见的 no-cache，让浏览器缓存一天，
    // 显著减少重复代理请求（详情 JSON / m3u8 不在此列，保持上游策略）。
    if (/^image\//i.test(String(headers['content-type'] || ''))) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }

    // 以 Buffer 输出，保证二进制完整性；长度由 res.send 自动设置
    const buffer = Buffer.from(await response.arrayBuffer());
    res.status(200).send(buffer);
  } catch (error) {
    console.error('代理请求错误:', error.message);
    if (!res.headersSent) {
      const status = error.code === 'EBADTARGET' || error.code === 'ETOOMANYREDIRECTS' ? 400 : 500;
      res.status(status).send(`请求失败: ${error.message}`);
    }
  }
};

// 兼容两种路径：/proxy/<编码URL>，以及编码中的 %2F 被展开成多段的情况。
// Express 5 使用新版 path-to-regexp，需用 /*splat 具名通配而非裸 *。
// 另外用 regexp 中间件兜底，避免路径解析细节影响代理可用性。
app.use('/proxy', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  return handleProxy(req, res);
});

// 阻断源码/部署配置等非公开文件被 express.static 直接下载
const PRIVATE_PATHS = /^\/(?:server\.mjs|package(?:-lock)?\.json|Dockerfile|docker-compose\.yml|netlify\.toml|vercel\.json|render\.yaml|nodemon\.json|middleware\.js|CONTRIBUTING\.md|README\.md|LICENSE|_headers|_redirects|\.env(?:\.example)?|api|functions|netlify|\.github|\.git)(?:\/|$)/i;

app.use((req, res, next) => {
  if (PRIVATE_PATHS.test(req.path)) return res.status(404).send('页面未找到');
  next();
});

// 本地开发服务器：js/html 用协商缓存（etag 304），避免改代码后浏览器仍跑旧文件；
// 第三方库和图片内容不变，可长期缓存，减少重复下载；
// 部署平台的缓存策略由 Vercel/CF/Netlify 各自控制，与此无关。
app.use(express.static(path.join(__dirname), {
  maxAge: 0,
  etag: true,
  setHeaders: (res, filePath) => {
    if (/[\\/](?:libs|image)[\\/]/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (/\.(js|css|html)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.use((err, req, res, next) => {
  console.error('服务器错误:', err);
  if (!res.headersSent) {
    res.status(500).send('服务器内部错误');
  }
});

app.use((req, res) => {
  res.status(404).send('页面未找到');
});

// 启动服务器
app.listen(config.port, () => {
  console.log(`服务器运行在 http://localhost:${config.port}`);
  if (config.password !== '') {
    console.log('用户登录密码已设置（使用服务端会话校验）');
  } else {
    console.log('警告: 未设置 PASSWORD 环境变量，用户将被要求设置密码');
  }
  if (config.debug) {
    console.log('调试模式已启用');
    console.log('配置:', { ...config, password: config.password ? '******' : '' });
  }
});
