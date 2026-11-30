// LibreTV Service Worker
// 缓存策略：
//   - /libs/、/image/：内容基本不变，缓存优先（离线可用、访问最快）
//   - /js/、/css/：网络优先，失败时回退缓存（避免部署后一直跑旧脚本）
//   - HTML / /proxy / /api：不缓存，保证密码状态和代理鉴权始终最新
const CACHE_NAME = 'libretv-static-v2';
const CACHE_PREFIX = 'libretv-static-';

self.addEventListener('install', event => {
    self.skipWaiting();
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
                    .map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

function isLongTermAsset(pathname) {
    return pathname.startsWith('/libs/') || pathname.startsWith('/image/');
}

function isCodeAsset(pathname) {
    return pathname.startsWith('/js/') || pathname.startsWith('/css/');
}

self.addEventListener('fetch', event => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    // 代理、接口、搜索页、HTML 均走网络，避免缓存鉴权结果或旧页面
    if (url.pathname.startsWith('/proxy/') ||
        url.pathname.startsWith('/api/') ||
        url.pathname.startsWith('/s=') ||
        request.mode === 'navigate' ||
        url.pathname === '/' ||
        url.pathname.endsWith('.html')) {
        return;
    }

    if (isLongTermAsset(url.pathname)) {
        // 缓存优先，后台静默更新
        event.respondWith(
            caches.open(CACHE_NAME).then(async cache => {
                const cached = await cache.match(request);
                const network = fetch(request)
                    .then(response => {
                        if (response && response.ok) cache.put(request, response.clone());
                        return response;
                    })
                    .catch(() => null);
                return cached || (await network) || Response.error();
            })
        );
        return;
    }

    if (isCodeAsset(url.pathname)) {
        // 网络优先，离线时回退缓存
        event.respondWith(
            fetch(request)
                .then(response => {
                    if (response && response.ok) {
                        caches.open(CACHE_NAME).then(cache => cache.put(request, response.clone()));
                    }
                    return response;
                })
                .catch(() => caches.match(request))
        );
    }
});
