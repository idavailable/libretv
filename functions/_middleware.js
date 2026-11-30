import { sha256 } from '../js/sha256.js';

export async function onRequest(context) {
  const { request, env, next } = context;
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