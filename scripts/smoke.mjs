// 线上/本地冒烟测试：
//   BASE_URL=https://libretv-4gl.pages.dev SITE_PASSWORD=xxx npm run test:smoke
// 覆盖：首页、源码拦截、代理鉴权、站点登录、账号接口未登录保护。

const base = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const sitePassword = process.env.SITE_PASSWORD || '';
let failed = 0;

function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
    if (!ok) failed += 1;
}

async function main() {
    const home = await fetch(base + '/');
    const html = await home.text();
    check('GET / 返回 200', home.status === 200, String(home.status));
    check('首页包含 LibreTV', html.includes('LibreTV'));
    check('页面不泄漏密码哈希', !/PASSWORD = "[a-f0-9]{64}"/.test(html));

    for (const path of ['/server.mjs', '/package.json', '/api/']) {
        const response = await fetch(base + path);
        check(`敏感路径 ${path} 返回 404`, response.status === 404, String(response.status));
    }

    const proxyNoAuth = await fetch(base + '/proxy/' + encodeURIComponent('https://example.com/'));
    check('代理未登录返回 401', proxyNoAuth.status === 401, String(proxyNoAuth.status));

    const historyNoAuth = await fetch(base + '/api/history');
    check('观看记录未登录返回 401', historyNoAuth.status === 401, String(historyNoAuth.status));

    if (sitePassword) {
        const login = await fetch(base + '/api/site-auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: sitePassword })
        });
        check('站点密码登录成功', login.status === 200, String(login.status));

        const setCookie = login.headers.get('set-cookie') || '';
        const cookie = setCookie.split(';')[0];
        if (cookie) {
            const status = await fetch(base + '/api/site-auth/status', { headers: { Cookie: cookie } });
            const data = await status.json().catch(() => ({}));
            check('会话状态已登录', data.authenticated === true);

            const proxy = await fetch(base + '/proxy/' + encodeURIComponent('https://example.com/'), {
                headers: { Cookie: cookie }
            });
            check('代理已登录可访问', proxy.status === 200, String(proxy.status));
        } else {
            check('登录响应包含会话 Cookie', false);
        }
    }

    console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch(error => {
    console.error('冒烟测试异常:', error);
    process.exit(1);
});
