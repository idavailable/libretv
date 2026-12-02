// ==========================================
// 源探测与自动换源模块（参照 kanju 线路模型）
// - probe 缓存：{sourceKey} → {speed, episodes, note, at}，TTL 内直接复用
// - 失败冷却：播放失败/测速失败的源在冷却期内被排除出自动换源候选
// - 自动换源：播放失败时按「同片名匹配 → 测速 → 最快优先」自动切到下一条线路
// ==========================================

const SOURCE_PROBE_TTL = 30 * 60 * 1000;        // 测速结果缓存 30 分钟
const SOURCE_FAIL_COOLDOWN = 10 * 60 * 1000;    // 失败源冷却 10 分钟
const SOURCE_FAIL_COOLDOWN_KEY = 'sourceFailCooldown_v1';

// player 页没有加载 app.js，这里补一个自定义源信息读取（首页已有同名函数时不覆盖）
if (typeof window.getCustomApiInfo !== 'function') {
    window.getCustomApiInfo = function (customApiIndex) {
        const customAPIs = JSON.parse(localStorage.getItem('customAPIs') || '[]');
        const index = Number(customApiIndex);
        if (isNaN(index) || index < 0 || index >= customAPIs.length) return null;
        return customAPIs[index];
    };
}

const sourceProbeCache = SimpleTTLCache('sourceProbe', SOURCE_PROBE_TTL, 50);

// ---------- 失败冷却 ----------
function getFailCooldownMap() {
    try {
        const map = JSON.parse(localStorage.getItem(SOURCE_FAIL_COOLDOWN_KEY) || '{}');
        // 清理过期条目
        const now = Date.now();
        let changed = false;
        for (const k of Object.keys(map)) {
            if (!map[k] || now - map[k] > SOURCE_FAIL_COOLDOWN) {
                delete map[k];
                changed = true;
            }
        }
        if (changed) localStorage.setItem(SOURCE_FAIL_COOLDOWN_KEY, JSON.stringify(map));
        return map;
    } catch (e) {
        return {};
    }
}

// 标记某条源播放/探测失败，进入冷却期
function markSourceFailed(sourceKey) {
    try {
        const map = getFailCooldownMap();
        map[sourceKey] = Date.now();
        localStorage.setItem(SOURCE_FAIL_COOLDOWN_KEY, JSON.stringify(map));
    } catch (e) { }
}

function isSourceCoolingDown(sourceKey) {
    return !!getFailCooldownMap()[sourceKey];
}

// 失效缓存：换源成功播放后清掉该源的失败记录
function clearSourceFail(sourceKey) {
    try {
        const map = getFailCooldownMap();
        delete map[sourceKey];
        localStorage.setItem(SOURCE_FAIL_COOLDOWN_KEY, JSON.stringify(map));
    } catch (e) { }
}

// ---------- 源测速（带缓存） ----------
// 构建 /api/detail 请求参数（与 player.js / app.js 的逻辑一致）
function buildDetailApiParams(sourceKey) {
    if (sourceKey.startsWith('custom_')) {
        const customApi = getCustomApiInfo(sourceKey.replace('custom_', ''));
        if (!customApi) return null;
        if (customApi.detail) {
            return '&customApi=' + encodeURIComponent(customApi.url) +
                '&customDetail=' + encodeURIComponent(customApi.detail) + '&source=custom';
        }
        return '&customApi=' + encodeURIComponent(customApi.url) + '&source=custom';
    }
    return '&source=' + sourceKey;
}

// 探测单条源：请求详情拿第一集 m3u8，再 HEAD 测延迟。
// 命中缓存直接返回；返回 {speed, episodes, note, error}
async function probeSource(sourceKey, vodId) {
    const cacheKey = `${sourceKey}::${vodId}`;
    const cached = sourceProbeCache.get(cacheKey);
    if (cached && cached.value && !cached.value.error) return cached.value;

    const startTime = performance.now();
    try {
        const apiParams = buildDetailApiParams(sourceKey);
        if (!apiParams) return { speed: -1, error: 'API配置无效' };

        const timestamp = Date.now();
        const response = await fetch(`/api/detail?id=${encodeURIComponent(vodId)}${apiParams}&_t=${timestamp}`, {
            method: 'GET',
            cache: 'no-cache',
            signal: AbortSignal.timeout(10000)
        });

        if (!response.ok) return { speed: -1, error: '获取失败' };

        const data = await response.json();
        if (!data.episodes || data.episodes.length === 0) {
            return { speed: -1, error: '无播放源' };
        }

        const firstEpisodeUrl = data.episodes[0];
        if (!firstEpisodeUrl) return { speed: -1, error: '链接无效' };

        try {
            await fetch(firstEpisodeUrl, {
                method: 'HEAD',
                mode: 'no-cors',
                cache: 'no-cache',
                signal: AbortSignal.timeout(5000)
            });
        } catch (e) {
            // 视频直链探测失败时仅用 API 响应时间兜底（与原测速逻辑一致）
        }

        const speed = Math.round(performance.now() - startTime);
        const result = { speed, episodes: data.episodes.length, error: null };
        sourceProbeCache.set(cacheKey, result);
        return result;
    } catch (error) {
        return {
            speed: -1,
            error: error && error.name === 'AbortError' ? '超时' : '测试失败'
        };
    }
}

// ---------- 自动换源 ----------
// 在所有已选源中搜索同片名视频，探测后返回最快的非排除候选。
// 返回 {sourceKey, vodId, speed} 或 null。
async function findBestAlternativeSource(title, excludeKeys = []) {
    const excludeSet = new Set(excludeKeys.map(String));
    const candidates = (typeof selectedAPIs !== 'undefined' ? selectedAPIs : [])
        .filter(key => !excludeSet.has(String(key)) && !isSourceCoolingDown(key));

    if (candidates.length === 0) return null;

    // 并发搜索同片名资源（与换源面板一致：优先完全同名）
    const matches = {};
    await Promise.all(candidates.map(async (key) => {
        try {
            const queryResult = await searchByAPIAndKeyWord(key, title);
            if (!queryResult || queryResult.length === 0) return;
            let result = queryResult[0];
            queryResult.forEach((res) => {
                if (res.vod_name === title) result = res;
            });
            matches[key] = result;
        } catch (e) { /* 单源失败不影响整体 */ }
    }));

    const validKeys = Object.keys(matches);
    if (validKeys.length === 0) return null;

    // 并发探测所有候选，按延迟排序取最快
    const probes = {};
    await Promise.all(validKeys.map(async (key) => {
        probes[key] = await probeSource(key, matches[key].vod_id);
    }));

    let best = null;
    for (const key of validKeys) {
        const probe = probes[key];
        if (!probe || probe.speed === -1 || probe.error) continue;
        if (!best || probe.speed < best.speed) {
            best = { sourceKey: key, vodId: matches[key].vod_id, speed: probe.speed };
        }
    }
    return best;
}

// 自动换源循环保护：同一标题最多自动切换 2 次（sessionStorage，刷新页面会话内有效）
function getAutoSwitchAttempts(title) {
    try {
        return parseInt(sessionStorage.getItem('autoSwitch_' + title) || '0', 10);
    } catch (e) { return 0; }
}

function incrAutoSwitchAttempts(title) {
    try {
        const n = getAutoSwitchAttempts(title) + 1;
        sessionStorage.setItem('autoSwitch_' + title, String(n));
        return n;
    } catch (e) { return 0; }
}
