// 添加动画样式
(function() {
    const style = document.createElement('style');
    style.textContent = `
        @keyframes pulse {
            0%, 100% {
                opacity: 1;
            }
            50% {
                opacity: 0.6;
            }
        }
        .animate-pulse {
            animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
        }
    `;
    document.head.appendChild(style);
})();

// 获取版本信息
async function fetchVersion(url, errorMessage, options = {}) {
    const response = await fetch(url, options);
    if (!response.ok) {
        throw new Error(errorMessage);
    }
    return await response.text();
}

// 版本检查函数
async function checkForUpdates() {
    try {
        // 获取当前版本
        const currentVersion = await fetchVersion('/VERSION.txt', '获取当前版本失败', {
            cache: 'no-store'
        });
        
        // 获取最新版本（可选）：远程请求失败时不报错，
        // 优雅降级为仅显示本地版本——这是自部署分叉，上游更新通知意义不大，
        // 而国内网络访问 raw.githubusercontent.com / ghfast.top 大概率超时。
        //
        // 限频：每 24 小时最多检查一次。之前每次页面加载都会发起两个跨域请求，
        // 国内环境下每次都要等 2.5s 超时，纯属浪费。
        let latestVersion = null;
        const VERSION_URL = {
            PROXY: 'https://ghfast.top/raw.githubusercontent.com/idavailable/libretv/main/VERSION.txt',
            DIRECT: 'https://raw.githubusercontent.com/idavailable/libretv/main/VERSION.txt'
        };
        const FETCH_TIMEOUT = 2500;
        const CHECK_INTERVAL = 24 * 60 * 60 * 1000;
        const lastCheckedAt = parseInt(localStorage.getItem('versionCheckedAt') || '0', 10);
        const shouldCheckRemote = Date.now() - lastCheckedAt > CHECK_INTERVAL;

        if (shouldCheckRemote) {
            try {
                // 尝试使用代理URL获取最新版本
                const proxyPromise = fetchVersion(VERSION_URL.PROXY, '代理请求失败');
                const timeoutPromise = new Promise((_, reject) => 
                    setTimeout(() => reject(new Error('代理请求超时')), FETCH_TIMEOUT)
                );
                
                latestVersion = await Promise.race([proxyPromise, timeoutPromise]);
                console.log('通过代理服务器获取版本成功');
            } catch (error) {
                console.log('代理请求失败，尝试直接请求:', error.message);
                try {
                    // 代理失败后尝试直接获取
                    latestVersion = await fetchVersion(VERSION_URL.DIRECT, '获取最新版本失败');
                    console.log('直接请求获取版本成功');
                } catch (directError) {
                    // 关键改动：不再 throw，静默降级为仅本地版本
                    console.warn('远程版本获取失败，仅显示本地版本:', directError.message);
                    latestVersion = null;
                }
            }
            // 无论成功失败都记录检查时间，避免失败时每次刷新都重试
            localStorage.setItem('versionCheckedAt', String(Date.now()));
        }
        
        console.log('当前版本:', currentVersion);
        console.log('最新版本:', latestVersion);
        
        // 清理版本字符串（移除可能的空格或换行符）
        const cleanCurrentVersion = currentVersion.trim();
        // 远程拿不到时用本地版本兜底，hasUpdate 恒为 false
        const cleanLatestVersion = (latestVersion || cleanCurrentVersion).trim();
        
        // 返回版本信息
        return {
            current: cleanCurrentVersion,
            latest: cleanLatestVersion,
            hasUpdate: latestVersion ? parseInt(cleanLatestVersion) > parseInt(cleanCurrentVersion) : false,
            currentFormatted: formatVersion(cleanCurrentVersion),
            latestFormatted: formatVersion(cleanLatestVersion)
        };
    } catch (error) {
        console.error('版本检测出错:', error);
        throw error;
    }
}

// 格式化版本号为可读形式 (yyyyMMddhhmm -> yyyy-MM-dd hh:mm)
function formatVersion(versionString) {
    // 检测版本字符串是否有效
    if (!versionString) {
        return '未知版本';
    }
    
    // 清理版本字符串（移除可能的空格或换行符）
    const cleanedString = versionString.trim();
    
    // 格式化标准12位版本号
    if (cleanedString.length === 12) {
        const year = cleanedString.substring(0, 4);
        const month = cleanedString.substring(4, 6);
        const day = cleanedString.substring(6, 8);
        const hour = cleanedString.substring(8, 10);
        const minute = cleanedString.substring(10, 12);
        
        return `${year}-${month}-${day} ${hour}:${minute}`;
    }
    
    return cleanedString;
}

// 创建错误版本信息元素
function createErrorVersionElement(errorMessage) {
    const errorElement = document.createElement('p');
    errorElement.className = 'text-gray-500 text-sm mt-1 text-center md:text-left';
    errorElement.innerHTML = `版本: <span class="text-amber-500">检测失败</span>`;
    errorElement.title = errorMessage;
    return errorElement;
}

// 添加版本信息到页脚
function addVersionInfoToFooter() {
    checkForUpdates().then(result => {
        if (!result) {
            // 如果版本检测失败，显示错误信息
            const versionElement = createErrorVersionElement();
            // 在页脚显示错误元素
            displayVersionElement(versionElement);
            return;
        }
        
        // 创建版本信息元素
        const versionElement = document.createElement('p');
        versionElement.className = 'text-gray-500 text-sm mt-1 text-center md:text-left';
        
        // 添加当前版本信息
        versionElement.innerHTML = `版本: ${result.currentFormatted}`;
        
        // 如果有更新，添加更新提示
        if (result.hasUpdate) {
            versionElement.innerHTML += ` <span class="inline-flex items-center bg-red-600 text-white text-xs px-2 py-0.5 rounded-md ml-1 cursor-pointer animate-pulse font-medium">
                <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                发现新版
            </span>`;
            
            setTimeout(() => {
                const updateBtn = versionElement.querySelector('span');
                if (updateBtn) {
                    updateBtn.addEventListener('click', () => {
                        window.open('https://github.com/idavailable/libretv', '_blank');
                    });
                }
            }, 100);
        } else {
            // 如果没有更新，显示当前版本为最新版本
            versionElement.innerHTML = `版本: ${result.currentFormatted} <span class="text-green-500">(最新版本)</span>`;
        }
        
        // 显示版本元素
        displayVersionElement(versionElement);
    }).catch(error => {
        console.error('版本检测出错:', error);
        // 创建错误版本信息元素并显示
        const errorElement = createErrorVersionElement(`错误信息: ${error.message}`);
        displayVersionElement(errorElement);
    });
}

// 在页脚显示版本元素的辅助函数
function displayVersionElement(element) {
    // 获取页脚元素
    const footerElement = document.querySelector('.footer p.text-gray-500.text-sm');
    if (footerElement) {
        // 在原版权信息后插入版本信息
        footerElement.insertAdjacentElement('afterend', element);
    } else {
        // 如果找不到页脚元素，尝试在页脚区域最后添加
        const footer = document.querySelector('.footer .container');
        if (footer) {
            footer.querySelector('div').appendChild(element);
        }
    }
}

// 页面加载完成后添加版本信息
document.addEventListener('DOMContentLoaded', addVersionInfoToFooter);
