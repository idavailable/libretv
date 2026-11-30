import path from 'path';
import express from 'express';
import axios from 'axios';
import cors from 'cors';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';
import zlib from 'zlib';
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

// 密码哈希在启动时计算一次，供页面注入和代理鉴权复用
const passwordHash = config.password
  ? crypto.createHash('sha256').update(config.password).digest('hex')
  : '';

// 页面模板缓存：启动时读取一次并注入密码哈希。
// 之前的实现在每个请求里同步读盘 + 重新计算哈希，属于热路径上的无谓 IO。
function loadPageTemplate(fileName) {
  try {
    return fs.readFileSync(path.join(__dirname, fileName), 'utf8').split('{{PASSWORD}}').join(passwordHash);
  } catch (error) {
    console.error(`读取页面模板失败 (${fileName}):`, error.message);
    return null;
  }
}

const pageCache = {
  index: loadPageTemplate('index.html'),
  player: loadPageTemplate('player.html')
};

function servePage(res, pageName) {
  const content = pageCache[pageName];
  if (content === null) {
    return res.status(500).send('读取静态页面失败');
  }
  // HTML 走协商缓存（ETag），部署更新后可立即生效
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(content);
}

app.get(['/', '/index.html'], (req, res) => servePage(res, 'index'));
app.get('/player.html', (req, res) => servePage(res, 'player'));
app.get('/s=:keyword', (req, res) => servePage(res, 'index'));

function isValidUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    const allowedProtocols = ['http:', 'https:'];
    
    // 从环境变量获取阻止的主机名列表
    const blockedHostnames = (process.env.BLOCKED_HOSTS || 'localhost,127.0.0.1,0.0.0.0,::1').split(',');
    
    // 从环境变量获取阻止的 IP 前缀
    const blockedPrefixes = (process.env.BLOCKED_IP_PREFIXES || '192.168.,10.,172.').split(',');
    
    if (!allowedProtocols.includes(parsed.protocol)) return false;
    if (blockedHostnames.includes(parsed.hostname)) return false;
    
    for (const prefix of blockedPrefixes) {
      if (parsed.hostname.startsWith(prefix)) return false;
    }
    
    return true;
  } catch {
    return false;
  }
}

// 验证代理请求的鉴权
function validateProxyAuth(req) {
  const authHash = req.query.auth;
  const timestamp = req.query.t;
  
  // 获取服务器端密码哈希
  const serverPassword = config.password;
  if (!serverPassword) {
    console.error('服务器未设置 PASSWORD 环境变量，代理访问被拒绝');
    return false;
  }
  
  // 复用启动时已计算的哈希，避免每个请求重复计算
  const serverPasswordHash = passwordHash;
  
  if (!authHash || authHash !== serverPasswordHash) {
    // 不要把期望的哈希写进日志，否则日志泄漏等同于泄漏密码校验值
    console.warn('代理请求鉴权失败：密码哈希不匹配');
    return false;
  }
  
  // 验证时间戳（10分钟有效期）
  if (timestamp) {
    const now = Date.now();
    const maxAge = 10 * 60 * 1000; // 10分钟
    if (now - parseInt(timestamp) > maxAge) {
      console.warn('代理请求鉴权失败：时间戳过期');
      return false;
    }
  }
  
  return true;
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

// 注意：必须用通配符捕获，因为前端编码后的目标 URL 里含 %2F（斜杠）。
// 若用 '/proxy/:encodedUrl' 单段路由，Express 解码出斜杠后会导致路由不匹配 → 400。
const handleProxy = async (req, res) => {
  try {
    // 验证鉴权
    if (!validateProxyAuth(req)) {
      return res.status(401).json({
        success: false,
        error: '代理访问未授权：请检查密码配置或鉴权参数'
      });
    }

    // 从原始请求 URL 中截取 /proxy/ 之后的部分（不能依赖 req.path，
    // 因为挂载在 '/proxy' 上时 req.path 已不含该前缀）。
    // 注意：不能用 URL 解析，否则 %2F 会被提前解码；
    // 这里取 rawUrl 中 '?' 之前的部分手工裁剪。
    const rawUrl = req.originalUrl || req.url || '';
    const queryIndex = rawUrl.indexOf('?');
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    let encodedUrl = rawPath.replace(/^\/proxy\/?/, '');

    let targetUrl;
    try {
      targetUrl = decodeURIComponent(encodedUrl);
    } catch {
      return res.status(400).send('无效的 URL 编码');
    }

    // 某些运行时会把 %2F 直接解成 /，此时 encodedUrl 已是明文 URL
    if (!isValidUrl(targetUrl) && /^https?:\/\//i.test(encodedUrl)) {
      targetUrl = encodedUrl;
    }

    // 安全验证
    if (!isValidUrl(targetUrl)) {
      console.warn(`代理拒绝无效 URL: ${targetUrl}`);
      return res.status(400).send('无效的 URL');
    }

    log(`代理请求: ${targetUrl}`);

    // 使用原生 fetch（undici）而不是 axios：
    //  1) axios 会读取 HTTPS_PROXY/HTTP_PROXY 环境变量，在存在本地代理时会把
    //     请求发成明文 HTTP 到 443 端口，导致上游返回
    //     "The plain http request was sent to https port" (400)，图片全部取不到；
    //  2) fetch 返回 ArrayBuffer，天然二进制安全，不会破坏图片字节。
    const maxRetries = config.maxRetries;
    let retries = 0;

    const makeRequest = async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), config.timeout);
        try {
          return await fetch(targetUrl, {
            redirect: 'follow',
            signal: controller.signal,
            headers: {
              'User-Agent': config.userAgent,
              'Accept': '*/*',
              // 防盗链：必须带目标站点自己的 Referer（豆瓣等站点会校验）
              'Referer': buildReferer(targetUrl)
            }
          });
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        // 超时（AbortError）说明上游已经响应过慢，立即重试只会让用户多等一个超时周期
        if (error.name !== 'AbortError' && retries < maxRetries) {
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
      res.status(500).send(`请求失败: ${error.message}`);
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
  res.status(500).send('服务器内部错误');
});

app.use((req, res) => {
  res.status(404).send('页面未找到');
});

// 启动服务器
app.listen(config.port, () => {
  console.log(`服务器运行在 http://localhost:${config.port}`);
  if (config.password !== '') {
    console.log('用户登录密码已设置');
  } else {
    console.log('警告: 未设置 PASSWORD 环境变量，用户将被要求设置密码');
  }
  if (config.debug) {
    console.log('调试模式已启用');
    console.log('配置:', { ...config, password: config.password ? '******' : '' });
  }
});
