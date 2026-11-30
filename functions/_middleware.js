import { sha256 } from '../js/sha256.js';

// Cloudflare Pages 会把仓库根目录的源码也当作静态资源，
// 这里显式拦截源码/部署配置，避免 server.mjs、package.json 等被直接下载。
const PRIVATE_PATHS = /^\/(?:server\.mjs|package(?:-lock)?\.json|Dockerfile|docker-compose\.yml|netlify\.toml|vercel\.json|render\.yaml|nodemon\.json|middleware\.js|CONTRIBUTING\.md|README\.md|LICENSE|_headers|_redirects|\.env(?:\.example)?|api|functions|netlify|\.github|\.git|css\/tailwind\.input\.css|js\/sha256\.js)(?:\/|$)/i;

export async function onRequest(context) {
  const { request, env, next } = context;

  const pathname = new URL(request.url).pathname;
  // /api/auth 与 /api/history 是 Pages Functions 接口，不能被源码拦截规则误伤
  const isApiRoute = pathname.startsWith('/api/auth') || pathname.startsWith('/api/history');
  if (!isApiRoute && PRIVATE_PATHS.test(pathname)) {
    return new Response('Not Found', { status: 404 });
  }

  const response = await next();
  const contentType = response.headers.get("content-type") || "";
  
  if (contentType.includes("text/html")) {
    let html = await response.text();
    
    // 处理普通密码
    const password = env.PASSWORD || "";
    let passwordHash = "";
    if (password) {
      passwordHash = await sha256(password);
    }
    html = html
      .replace('window.__ENV__.AUTH_MODE = "{{AUTH_MODE}}";', 'window.__ENV__.AUTH_MODE = "legacy";')
      .replace('window.__ENV__.PASSWORD_PROTECTED = "{{PASSWORD_PROTECTED}}";',
        `window.__ENV__.PASSWORD_PROTECTED = "${password ? 'true' : 'false'}";`)
      .replace('window.__ENV__.AUTH_VERIFIED = "{{AUTH_VERIFIED}}";', 'window.__ENV__.AUTH_VERIFIED = "false";')
      .replace('window.__ENV__.PASSWORD = "{{PASSWORD}}";',
        `window.__ENV__.PASSWORD = "${passwordHash}";`);
    
    return new Response(html, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  }
  
  return response;
}