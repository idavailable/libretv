import { verifySiteSession } from './_shared/session.js';

// Cloudflare Pages 会把仓库根目录的源码也当作静态资源，
// 这里显式拦截源码/部署配置，避免 server.mjs、package.json 等被直接下载。
const PRIVATE_PATHS = /^\/(?:server\.mjs|package(?:-lock)?\.json|Dockerfile|docker-compose\.yml|netlify\.toml|vercel\.json|render\.yaml|nodemon\.json|middleware\.js|CONTRIBUTING\.md|README\.md|LICENSE|_headers|_redirects|\.env(?:\.example)?|api|functions|netlify|\.github|\.git|css\/tailwind\.input\.css|js\/sha256\.js)(?:\/|$)/i;

export async function onRequest(context) {
  const { request, env, next } = context;

  const pathname = new URL(request.url).pathname;
  // /api/auth、/api/history、/api/site-auth 是 Pages Functions 接口，不能被源码拦截规则误伤
  const isApiRoute = pathname.startsWith('/api/auth') ||
    pathname.startsWith('/api/history') ||
    pathname.startsWith('/api/log') ||
    pathname.startsWith('/api/site-auth');
  if (!isApiRoute && PRIVATE_PATHS.test(pathname)) {
    return new Response('Not Found', { status: 404 });
  }

  const response = await next();
  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('text/html')) {
    let html = await response.text();

    // 站点鉴权改为服务端会话：页面只告诉前端“当前 Cookie 是否已登录”，
    // 不再注入密码哈希（旧方案等于把可离线爆破的校验值交给任何访问者）。
    const passwordProtected = !!env.PASSWORD;
    const authenticated = passwordProtected ? await verifySiteSession(request, env) : true;

    html = html
      .replace('window.__ENV__.AUTH_MODE = "{{AUTH_MODE}}";', 'window.__ENV__.AUTH_MODE = "cookie";')
      .replace('window.__ENV__.PASSWORD_PROTECTED = "{{PASSWORD_PROTECTED}}";',
        `window.__ENV__.PASSWORD_PROTECTED = "${passwordProtected ? 'true' : 'false'}";`)
      .replace('window.__ENV__.AUTH_VERIFIED = "{{AUTH_VERIFIED}}";',
        `window.__ENV__.AUTH_VERIFIED = "${authenticated ? 'true' : 'false'}";`)
      .replace('window.__ENV__.SITE_AUTH_ENDPOINT = "{{SITE_AUTH_ENDPOINT}}";',
        'window.__ENV__.SITE_AUTH_ENDPOINT = "/api/site-auth";')
      .replace('window.__ENV__.TURNSTILE_SITE_KEY = "{{TURNSTILE_SITE_KEY}}";',
        `window.__ENV__.TURNSTILE_SITE_KEY = ${JSON.stringify(env.TURNSTILE_SITE_KEY || '')};`)
      .replace('window.__ENV__.PASSWORD = "{{PASSWORD}}";', 'window.__ENV__.PASSWORD = "";');

    return new Response(html, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  return response;
}
