// 轻量前端日志上报：捕获未处理异常并写入自建 /api/log（D1 或本地文件）。
// 每次页面加载最多上报 10 条，避免异常风暴打爆接口。
(function () {
    const MAX_REPORTS = 10;
    let sent = 0;

    function report(level, message, extra) {
        if (sent >= MAX_REPORTS) return;
        sent += 1;
        try {
            fetch('/api/log', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                keepalive: true,
                body: JSON.stringify({
                    level,
                    message: String(message || '').slice(0, 500),
                    page: location.pathname + location.search,
                    stack: extra && extra.stack ? String(extra.stack).slice(0, 1500) : ''
                })
            }).catch(function () {});
        } catch (e) {
            // 上报失败不再递归上报
        }
    }

    window.addEventListener('error', function (event) {
        report('error', event.message || 'script error', {
            stack: event.error && event.error.stack
        });
    });

    window.addEventListener('unhandledrejection', function (event) {
        const reason = event.reason;
        report('error', (reason && reason.message) ? reason.message : String(reason), {
            stack: reason && reason.stack
        });
    });
})();
