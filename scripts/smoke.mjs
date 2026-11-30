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

    // 注册制部署不设访问密码，代理应允许匿名访问（试看时长由播放器控制）
    const proxyAnon = await fetch(base + '/proxy/' + encodeURIComponent('https://example.com/'));
    check('代理匿名可访问', proxyAnon.status === 200, String(proxyAnon.status));

    const historyNoAuth = await fetch(base + '/api/history');
    check('观看记录未登录返回 401', historyNoAuth.status === 401, String(historyNoAuth.status));

    // 站点访问密码可选：未启用时应报告 protected=false
    const siteStatus = await fetch(base + '/api/site-auth/status');
    const siteData = await siteStatus.json().catch(() => ({}));
    if (siteData.protected === false) {
        check('站点未启用访问密码（注册制）', siteData.authenticated === true);
    } else if (sitePassword) {
        const login = await fetch(base + '/api/site-auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: sitePassword })
        });
        check('站点密码登录成功', login.status === 200, String(login.status));

        const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
        const status = await fetch(base + '/api/site-auth/status', { headers: { Cookie: cookie } });
        const data = await status.json().catch(() => ({}));
        check('会话状态已登录', data.authenticated === true);
    }

    console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch(error => {
    console.error('冒烟测试异常:', error);
    process.exit(1);
});
