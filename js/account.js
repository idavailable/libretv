// 观看记录账号与云同步（Cloudflare Pages Functions + D1）
(function () {
    const state = { user: null, syncing: false, timer: null, lastPushAt: 0 };

    function api(path, options = {}) {
        // 12 秒超时：国内直连 Cloudflare 时请求可能长时间 stall，
        // 没有超时会导致登录按钮永远转圈且没有任何提示
        return fetch(path, {
            credentials: 'same-origin',
            cache: 'no-store',
            signal: AbortSignal.timeout(12000),
            ...options
        });
    }

    // 每个账号记住上次同步到的时间点，刷新页面后也能继续增量上传
    function pushStateKey() {
        return state.user ? `libretv_lastPushAt_${state.user.id}` : '';
    }

    function loadPushState() {
        try {
            state.lastPushAt = Number(localStorage.getItem(pushStateKey())) || 0;
        } catch {
            state.lastPushAt = 0;
        }
    }

    function savePushState(timestamp) {
        try {
            const key = pushStateKey();
            if (key) localStorage.setItem(key, String(timestamp));
        } catch {
            // 忽略存储失败
        }
    }

    function getLocalHistory() {
        try {
            return JSON.parse(localStorage.getItem('viewingHistory') || '[]');
        } catch {
            return [];
        }
    }

    function showMessage(message, type) {
        if (typeof showToast === 'function') showToast(message, type || 'info');
        else console.log(message);
    }

    function updateUI() {
        const status = document.getElementById('accountStatus');
        const loggedOut = document.getElementById('accountLoggedOut');
        const loggedIn = document.getElementById('accountLoggedIn');
        const name = document.getElementById('accountName');
        if (!status) return;

        if (state.user) {
            status.textContent = '已登录：' + state.user.username;
            if (loggedOut) loggedOut.classList.add('hidden');
            if (loggedIn) loggedIn.classList.remove('hidden');
            if (name) name.textContent = state.user.username;
        } else {
            status.textContent = '未登录（记录仅保存在本机）';
            if (loggedOut) loggedOut.classList.remove('hidden');
            if (loggedIn) loggedIn.classList.add('hidden');
            if (name) name.textContent = '';
        }
    }

    function mergeHistory(local, remote) {
        const map = new Map();
        const put = (item) => {
            const key = item.showIdentifier || item.url || item.title;
            if (!key) return;
            const existing = map.get(key);
            if (!existing || (Number(item.timestamp) || 0) >= (Number(existing.timestamp) || 0)) {
                map.set(key, item);
            }
        };
        local.forEach(put);
        remote.forEach(put);
        return Array.from(map.values())
            .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
            .slice(0, 50);
    }

    async function syncFromServer() {
        if (!state.user) return;
        try {
            const response = await api('/api/history');
            if (!response.ok) return;
            const data = await response.json();
            const merged = mergeHistory(getLocalHistory(), data.items || []);
            localStorage.setItem('viewingHistory', JSON.stringify(merged));
            if (typeof loadViewingHistory === 'function') loadViewingHistory();
        } catch (error) {
            console.warn('同步观看记录失败:', error);
        }
    }

    async function pushHistory() {
        if (!state.user || state.syncing) return;
        state.syncing = true;
        try {
            // 只上传上次同步之后变化的条目，避免每次播放都整表覆盖 50 条
            const items = getLocalHistory()
                .filter(item => (Number(item.timestamp) || 0) > state.lastPushAt)
                .slice(0, 50);
            if (items.length === 0) return;

            const maxTimestamp = items.reduce(
                (max, item) => Math.max(max, Number(item.timestamp) || 0),
                state.lastPushAt
            );
            const response = await api('/api/history', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items })
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                if (response.status === 401) {
                    state.user = null;
                    updateUI();
                }
                console.warn('上传观看记录失败:', data.error || response.status);
            } else {
                state.lastPushAt = maxTimestamp;
                savePushState(maxTimestamp);
            }
        } catch (error) {
            console.warn('上传观看记录失败:', error);
        } finally {
            state.syncing = false;
        }
    }

    // 本地历史变化后延迟批量上传，避免播放时频繁写 D1。
    // 结构性变化（新增/删除）用 1.5s，播放进度用 30s 节流。
    function scheduleHistorySync(delayMs = 1500) {
        if (!state.user) return;
        clearTimeout(state.timer);
        state.timer = setTimeout(pushHistory, delayMs);
    }

    async function deleteRemote(showIdentifier) {
        if (!state.user || !showIdentifier) return;
        try {
            await api('/api/history/' + encodeURIComponent(showIdentifier), { method: 'DELETE' });
        } catch (error) {
            console.warn('删除云端记录失败:', error);
        }
    }

    async function clearRemote() {
        if (!state.user) return;
        try {
            await api('/api/history', { method: 'DELETE' });
        } catch (error) {
            console.warn('清空云端记录失败:', error);
        }
    }

    function readForm() {
        const username = (document.getElementById('accountUsername')?.value || '').trim();
        const password = document.getElementById('accountPassword')?.value || '';
        return { username, password };
    }

    function clearForm() {
        const password = document.getElementById('accountPassword');
        if (password) password.value = '';
    }

    let turnstileId = null;
    let turnstileLoadFailed = false;

    function hideTurnstileWidget() {
        const container = document.getElementById('turnstileWidget');
        if (container) container.classList.add('hidden');
    }

    function renderTurnstile() {
        const siteKey = (window.__ENV__ && window.__ENV__.TURNSTILE_SITE_KEY) || '';
        const container = document.getElementById('turnstileWidget');
        // Pages 预览域名不在 Turnstile 白名单里，跳过渲染（服务端同样跳过校验）
        const isPreviewHost = /^[a-z0-9-]+\.libretv-4gl\.pages\.dev$/i.test(location.hostname);
        if (!siteKey || !container || isPreviewHost) return;
        container.classList.remove('hidden');

        const render = () => {
            if (!window.turnstile || turnstileId !== null) return;
            try {
                turnstileId = window.turnstile.render(container, {
                    sitekey: siteKey,
                    theme: 'dark',
                    // challenges.cloudflare.com 在国内直连经常不可达，
                    // 验证失败时隐藏组件避免用户误以为登录被它挡住（登录不依赖人机验证）
                    'error-callback': function () {
                        turnstileLoadFailed = true;
                        hideTurnstileWidget();
                    },
                    'expired-callback': function () { resetTurnstile(); }
                });
            } catch {
                // 重复渲染时忽略
            }
        };

        if (window.turnstile) {
            render();
            return;
        }
        if (document.getElementById('cf-turnstile-script')) return;
        const script = document.createElement('script');
        script.id = 'cf-turnstile-script';
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.onload = render;
        // 脚本加载失败（国内常见）时隐藏组件并标记，注册按钮给出明确指引
        script.onerror = function () {
            turnstileLoadFailed = true;
            hideTurnstileWidget();
        };
        document.head.appendChild(script);
    }

    function turnstileToken() {
        if (!turnstileId || !window.turnstile) return '';
        try {
            return window.turnstile.getResponse(turnstileId) || '';
        } catch {
            return '';
        }
    }

    function resetTurnstile() {
        try {
            if (turnstileId && window.turnstile) window.turnstile.reset(turnstileId);
        } catch {
            // 忽略
        }
    }

    async function submit(path, successMessage, requireCaptcha = false) {
        const { username, password } = readForm();
        if (!username || !password) {
            showMessage('请输入用户名和密码', 'warning');
            return;
        }

        const siteKey = (window.__ENV__ && window.__ENV__.TURNSTILE_SITE_KEY) || '';
        const captchaToken = requireCaptcha && siteKey ? turnstileToken() : '';
        if (requireCaptcha && siteKey && !captchaToken) {
            if (turnstileLoadFailed) {
                showMessage('人机验证组件加载失败（国内直连常见）。注册请开代理重试，或由站长删除 TURNSTILE 环境变量关闭验证', 'error');
            } else {
                showMessage('请先完成人机验证', 'warning');
            }
            return;
        }

        try {
            const payload = { username, password };
            if (captchaToken) payload.turnstileToken = captchaToken;
            const response = await api(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.ok) {
                if (requireCaptcha) resetTurnstile();
                showMessage(data.error || '操作失败', 'error');
                return;
            }
            // 注册成功后 token 已被消费，重置以便再次注册时有新 token
            if (requireCaptcha) resetTurnstile();
            state.user = data.user;
            clearForm();
            updateUI();
            showMessage(successMessage, 'success');
            if (data.recoveryCode) showRecoveryCode(data.recoveryCode);
            // 先合并云端记录，再按本机记录过的同步点上传变化的条目
            loadPushState();
            await syncFromServer();
            await pushHistory();

            // 从试看/播放页跳来登录的，登录成功后回到原页面续播
            const next = new URLSearchParams(location.search).get('next');
            if (next && next.startsWith('/')) {
                location.href = next;
                return;
            }
        } catch (error) {
            console.error('账号操作失败:', error);
            if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
                showMessage('连接超时：国内直连 Cloudflare 常不稳定，请开代理后重试', 'error');
            } else {
                showMessage('网络错误，请稍后重试', 'error');
            }
        }
    }

    async function login() {
        return submit('/api/auth/login', '登录成功，正在同步观看记录');
    }

    async function register() {
        return submit('/api/auth/register', '注册成功，已自动登录', true);
    }

    async function logout() {
        try {
            await api('/api/auth/logout', { method: 'POST' });
        } catch {
            // 忽略网络错误
        }
        state.user = null;
        updateUI();
        showMessage('已退出账号（本机记录保留）', 'info');
    }

    async function syncNow() {
        if (!state.user) {
            showMessage('请先登录账号', 'warning');
            return;
        }
        await syncFromServer();
        await pushHistory();
        showMessage('观看记录已同步', 'success');
    }

    // 本地 Node 部署没有账号接口：隐藏整个账号区，避免用户看到必然失败的登录框
    function hideAccountSection() {
        window.__ACCOUNT_SUPPORTED__ = false;
        const section = document.getElementById('accountSection');
        if (section) section.style.display = 'none';
    }

    async function loadMe() {
        try {
            const response = await api('/api/auth/me');
            const contentType = response.headers.get('content-type') || '';
            if (!contentType.includes('application/json')) {
                hideAccountSection();
                return;
            }
            window.__ACCOUNT_SUPPORTED__ = true;
            if (!response.ok) {
                state.user = null;
                updateUI();
                return;
            }
            const data = await response.json();
            state.user = data.user || null;
        } catch {
            // 网络失败时保持未登录状态，不隐藏入口
            state.user = null;
        }
        updateUI();
        if (state.user) {
            loadPushState();
            await syncFromServer();
            await pushHistory();
        }
    }

    // 供播放页等待“是否已登录”的判定，避免账号状态未加载就放行
    let resolveReady;
    const ready = new Promise(resolve => { resolveReady = resolve; });

    // 账号操作面板：替代 prompt()，移动端可用
    let actionMode = null;

    const ACTIONS = {
        password: {
            title: '修改密码',
            placeholders: ['当前密码', '新密码（6-72 位）', ''],
            types: ['password', 'password', 'text']
        },
        reset: {
            title: '用恢复码重置密码',
            placeholders: ['用户名', '恢复码（XXXX-XXXX-XXXX）', '新密码（6-72 位）'],
            types: ['text', 'text', 'password']
        },
        recovery: {
            title: '生成新恢复码',
            placeholders: ['当前密码', '', ''],
            types: ['password', 'text', 'text']
        }
    };

    function actionFields() {
        return ['A', 'B', 'C'].map(suffix => document.getElementById('accountAction' + suffix));
    }

    function openAction(mode) {
        const config = ACTIONS[mode];
        if (!config) return;
        actionMode = mode;
        document.getElementById('accountActionTitle').textContent = config.title;
        actionFields().forEach((input, index) => {
            const placeholder = config.placeholders[index];
            input.value = '';
            input.type = config.types[index];
            input.placeholder = placeholder;
            input.classList.toggle('hidden', !placeholder);
        });
        document.getElementById('accountActionPanel').classList.remove('hidden');
        actionFields()[0].focus();
    }

    function cancelAction() {
        actionMode = null;
        document.getElementById('accountActionPanel').classList.add('hidden');
        actionFields().forEach(input => { input.value = ''; });
    }

    function showRecoveryCode(code) {
        window.alert('请立即保存恢复码，忘记密码时唯一凭据（只显示这一次）：\n\n' + code);
    }

    async function submitAction() {
        if (!actionMode) return;
        const [a, b, c] = actionFields().map(input => input.value.trim());
        try {
            if (actionMode === 'password') {
                if (!a || !b) return showMessage('请填写当前密码和新密码', 'warning');
                const response = await api('/api/auth/password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ currentPassword: a, newPassword: b })
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || !data.ok) return showMessage(data.error || '修改密码失败', 'error');
                cancelAction();
                showMessage('密码已修改，其他设备需重新登录', 'success');
                return;
            }

            if (actionMode === 'reset') {
                if (!a || !b || !c) return showMessage('请填写用户名、恢复码和新密码', 'warning');
                const response = await api('/api/auth/reset', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: a, recoveryCode: b, newPassword: c })
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || !data.ok) return showMessage(data.error || '重置失败', 'error');
                state.user = data.user;
                loadPushState();
                updateUI();
                cancelAction();
                showMessage('密码已重置并自动登录', 'success');
                if (data.recoveryCode) showRecoveryCode(data.recoveryCode);
                return;
            }

            if (actionMode === 'recovery') {
                if (!a) return showMessage('请输入当前密码', 'warning');
                const response = await api('/api/auth/recovery', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ currentPassword: a })
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || !data.ok) return showMessage(data.error || '生成失败', 'error');
                cancelAction();
                showRecoveryCode(data.recoveryCode);
            }
        } catch {
            showMessage('网络错误，请稍后重试', 'error');
        }
    }

    const changePassword = () => openAction('password');
    const resetPassword = () => openAction('reset');
    const regenerateRecovery = () => openAction('recovery');

    async function deleteAccount() {
        if (!state.user) return;
        if (!window.confirm('确定注销账号？云端观看记录会被永久删除，本机记录保留。')) return;
        try {
            const response = await api('/api/auth/account', { method: 'DELETE' });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.ok) {
                showMessage(data.error || '注销失败', 'error');
                return;
            }
            state.user = null;
            updateUI();
            showMessage('账号已注销', 'success');
        } catch {
            showMessage('网络错误，请稍后重试', 'error');
        }
    }

    window.Account = {
        login,
        register,
        logout,
        syncNow,
        syncFromServer,
        scheduleHistorySync,
        pushHistory,
        deleteRemote,
        clearRemote,
        changePassword,
        deleteAccount,
        resetPassword,
        regenerateRecovery,
        submitAction,
        cancelAction,
        ready,
        get user() { return state.user; },
        get available() {
            if (window.__ACCOUNT_SUPPORTED__ === true) return true;
            // Pages 部署一定带账号后端（站点鉴权走 /api/site-auth）。
            // 账号接口失败或断网时也按“需要登录”处理，避免 fail-open 放行播放。
            return !!(window.__ENV__ && window.__ENV__.SITE_AUTH_ENDPOINT === '/api/site-auth');
        }
    };

    document.addEventListener('DOMContentLoaded', () => {
        updateUI();
        renderTurnstile();
        loadMe().finally(() => resolveReady());
    });
})();
