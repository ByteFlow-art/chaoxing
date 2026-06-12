// 学习通挂机稳定版 - 顺序卡片式全自动 Autopilot 控制器

let isAutoPilotActive = false;
let mySettings = {
  aiProvider: 'gemini',
  aiApiKey: '',
  aiApiUrl: '',
  aiModelName: 'gemini-1.5-flash',
  autoQuiz: true,
  mediaSpeed: '1.5'
};

const isMainFrame = (window === window.top);

// --- 字体解密变量 ---
let fontHashParams = null;
let currentFontData = null;
let fontLoaded = false;

// --- 本地解析与挂机状态 ---
let quizSolved = false;
let isFilling = false;
let discussionSolved = false;
let isTransitioning = false;

// --- 顺序控制与安全缓存变量 (仅在含有卡片的 iframe 中使用) ---
let currentCardIndex = 0;
let lastProcessedIndex = -1;
let completedTasks = {}; // 缓存已完成子任务的 URL
let preCheckCompleted = false;

// --- 状态汇总数据（仅主框架有效） ---
let activeFrames = {}; // url -> { type, unfinishedJobs, finished, lastReportTime }
let cardsCompleted = false;
let docCompleted = false;
let pageLoadTime = Date.now();
let catalogWaitingStartTime = null;

let globalVideoState = { detected: false, status: '未检测到', progress: 0 };
let globalDocState = { detected: false, status: '未检测到', progress: 0 };

// --- 注入防检测至 Main World 并劫持音视频倍速 ---
function injectScriptToPageContext() {
  try {
    const code = `
      (function() {
        const getTargetSpeed = () => {
          const val = document.documentElement.getAttribute('cx-media-speed');
          return val ? parseFloat(val) : 1.5;
        };

        try {
          Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
          Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
        } catch(e) {}
        
        const blockEvent = e => {
          e.stopImmediatePropagation();
          e.stopPropagation();
        };
        window.addEventListener('blur', blockEvent, true);
        window.addEventListener('visibilitychange', blockEvent, true);
        window.addEventListener('focusout', blockEvent, true);
        
        try {
          window.confirm = function() { return true; };
          window.alert = function() { return; };
        } catch(e) {}
        
        try {
          const originalPlay = HTMLMediaElement.prototype.play;
          HTMLMediaElement.prototype.play = function() {
            this.muted = true;
            return originalPlay.apply(this, arguments);
          };
        } catch(e) {}

        // 通过重构原型方法强制设定倍速，并以防检测形式实现 (隐式汇报 1.0x 实际运行高倍速)
        try {
          const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
          Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
            get: function() {
              return this._fakePlaybackRate || 1.0;
            },
            set: function(val) {
              const target = getTargetSpeed();
              this._fakePlaybackRate = val;
              try {
                descriptor.set.call(this, target);
              } catch(e) {}
            },
            configurable: true
          });
          
          Object.defineProperty(HTMLMediaElement.prototype, 'defaultPlaybackRate', {
            get: function() { return getTargetSpeed(); },
            set: function(val) {},
            configurable: true
          });
        } catch(e) {}
      })();
    `;
    const script = document.createElement('script');
    script.textContent = code;
    (document.head || document.documentElement).appendChild(script);
    script.remove();
  } catch (e) {
    console.error('[学习通插件] Main World injection failed', e);
  }
}
injectScriptToPageContext();

// --- 同步配置与状态 ---
if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
  chrome.storage.local.get(null, (result) => {
    mySettings = { ...mySettings, ...result };
    if (result.isAutoPilotActive !== undefined) {
      isAutoPilotActive = result.isAutoPilotActive;
    }
    
    // 初始化同步音视频倍速属性至 DOM
    document.documentElement.setAttribute('cx-media-speed', mySettings.mediaSpeed || '1.5');
    
    if (isMainFrame) {
      setTimeout(() => {
        if (isAutoPilotActive) {
          updateAutoPilotUI(true);
          logToScreen('[系统] 🚀 全自动挂机已恢复，扫描当前章节中...');
        }
      }, 3000);
    }
  });

  chrome.storage.onChanged.addListener((changes) => {
    for (let key in changes) {
      mySettings[key] = changes[key].newValue;
      if (key === 'isAutoPilotActive') {
        isAutoPilotActive = changes[key].newValue;
        if (isAutoPilotActive) {
          preCheckCompleted = false; // 重新开启时重置预检
          quizSolved = false;
          discussionSolved = false;
        }
        if (isMainFrame) {
          updateAutoPilotUI(isAutoPilotActive);
        }
      } else if (key === 'mediaSpeed') {
        document.documentElement.setAttribute('cx-media-speed', changes[key].newValue || '1.5');
      }
    }
  });
}

// --- 字体库加载与解密 ---
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
  fetch(chrome.runtime.getURL('table.json'))
    .then(res => res.json())
    .then(data => { 
      fontHashParams = data; 
      console.log("[学习通插件] 字体映射表加载成功");
    })
    .catch(e => console.error("[学习通插件] Load table.json error", e));
}

function parsePageFont() {
  const styles = document.getElementsByTagName('style');
  let fontBase64 = null;
  for (let style of styles) {
    const content = style.textContent;
    if (content.includes('font-cxsecret') && content.includes('base64,')) {
      const match = content.match(/base64,([\w\W]+?)'/);
      if (match && match[1]) {
        fontBase64 = match[1];
        break;
      }
    }
  }
  if (fontBase64) {
    try {
      const binary_string = window.atob(fontBase64);
      const len = binary_string.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binary_string.charCodeAt(i);
      }
      if (typeof Typr !== 'undefined') {
        currentFontData = Typr.parse(bytes)[0];
        fontLoaded = true;
      }
    } catch (e) {}
  }
}

function decryptText(text) {
  if (!text || !fontHashParams || !currentFontData || typeof Typr === 'undefined' || typeof md5 === 'undefined') return text;
  let result = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const code = char.charCodeAt(0);
    const glyphIndex = Typr.U.codeToGlyph(currentFontData, code);
    if (glyphIndex > 0) {
      const path = Typr.U.glyphToPath(currentFontData, glyphIndex);
      if (path) {
        const pathStr = JSON.stringify(path);
        const hash = md5(pathStr).slice(24);
        let match = fontHashParams[hash];
        if (match) {
          result += (typeof match === 'number') ? String.fromCharCode(match) : match;
          continue;
        }
      }
    }
    result += char;
  }
  return result;
}

// --- 日志与消息传递 ---
function logToScreen(msg) {
  if (!isMainFrame) {
    try { window.top.postMessage({ action: 'ai_log', message: msg }, '*'); } catch (e) {}
    return;
  }
  const container = document.getElementById('cxLogContainer');
  if (!container) return;
  
  // 限制终端展示日志在 80 条以内，自动剔除较早日志防止内存泄露和卡死
  while (container.childNodes.length >= 80) {
    container.removeChild(container.firstChild);
  }
  
  const entry = document.createElement('div');
  entry.className = 'cx-log-entry';
  const time = new Date().toLocaleTimeString('en-US', { hour12: false });
  entry.innerHTML = `<span class="cx-log-time">[${time}]</span> ${msg}`;
  container.appendChild(entry);
  container.scrollTop = container.scrollHeight;
}

function broadcastToAllFrames(message) {
  function send(win) {
    try { win.postMessage(message, '*'); } catch (e) {}
    try {
      for (let i = 0; i < win.frames.length; i++) {
        try { send(win.frames[i]); } catch (e) {}
      }
    } catch(e) {}
  }
  try { send(window.top); } catch(e) { send(window); }
}

function updateStatus(text, isOk) {
  if (!isMainFrame) return;
  const el = document.getElementById('studyHelperStatus');
  if (el) {
    el.innerText = text;
    el.className = 'cx-status-value ' + (isOk ? 'cx-status-ok' : 'cx-status-warn');
  }
}

// --- 拖拽面板与交互 (仅主框架) ---
function makeDraggable(el, handle) {
  let isDragging = false, isMoved = false, startX, startY, initialX, initialY;
  handle.addEventListener('mousedown', (e) => {
    isDragging = true; isMoved = false;
    startX = e.clientX; startY = e.clientY;
    const rect = el.getBoundingClientRect();
    initialX = rect.left; initialY = rect.top;
    el.style.right = 'auto'; el.style.bottom = 'auto';
    el.style.left = initialX + 'px'; el.style.top = initialY + 'px';
    el.style.transition = 'none';
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    if (Math.abs(e.clientX - startX) > 3 || Math.abs(e.clientY - startY) > 3) isMoved = true;
    el.style.left = (initialX + e.clientX - startX) + 'px';
    el.style.top = (initialY + e.clientY - startY) + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (isDragging) { isDragging = false; el.style.transition = 'all 0.3s'; }
  });
  handle.addEventListener('click', (e) => {
    if (isMoved) { e.stopPropagation(); e.preventDefault(); isMoved = false; }
  }, true);
}

function initPanel() {
  if (!isMainFrame) return;
  if (document.getElementById('cx-helper-root')) return;

  const trigger = document.createElement('div');
  trigger.id = 'cx-helper-trigger';
  trigger.innerText = 'AI终端';
  document.body.appendChild(trigger);

  const panel = document.createElement('div');
  panel.id = 'cx-helper-root';
  panel.innerHTML = `
    <div class="cx-header" id="cx-drag-handle" style="cursor: move;">
      <div class="cx-title-container">
        <div class="cx-logo-dot"></div>
        <h2 class="cx-title">学习通智能终端</h2>
      </div>
      <button class="cx-close-btn" id="cx-btn-close">_</button>
    </div>
    
    <div class="cx-tabs-header">
      <button class="cx-tab-btn active" data-tab="tab-control">控制中心</button>
      <button class="cx-tab-btn" data-tab="tab-settings">AI 配置</button>
    </div>

    <div class="cx-tab-content active" id="tab-control" style="flex:1; padding: 12px;">
      <div class="cx-status-box" style="margin-bottom:10px;">
        <div class="cx-status-row">
          <span>系统状态:</span> 
          <span class="cx-status-value cx-status-ok" id="studyHelperStatus">就绪</span>
        </div>
      </div>
      
      <div class="cx-log-container" id="cxLogContainer" style="height:150px; flex:none;">
        <div class="cx-log-entry"><span class="cx-log-time">[系统]</span> 智能全自动挂机终端就绪...</div>
      </div>
      
      <div class="cx-input-group" style="margin-top: 10px;">
        <label>全局音视频播放倍速：</label>
        <select class="cx-select" id="setting_mediaSpeed">
          <option value="1.0">1.0x (原速)</option>
          <option value="3.0">3.0x (极速)</option>
          <option value="6.0">6.0x (超速)</option>
          <option value="8.0">8.0x (暴力跳过)</option>
        </select>
      </div>

      <div class="cx-footer" style="flex-wrap: wrap; margin-top: 10px; background: transparent; padding: 0; border: none;">
        <button class="cx-btn" id="btnAutoPilot" style="flex: 1 1 100%; padding: 10px; font-size: 14px; font-weight: bold;">▶ 开启全自动运行</button>
      </div>
    </div>

    <div class="cx-tab-content" id="tab-settings" style="flex:1; padding: 12px; overflow-y:auto;">
      <div class="cx-input-group" style="margin-bottom: 10px;">
        <label>AI 提供商 (Provider)</label>
        <select class="cx-select" id="setting_aiProvider">
          <option value="openai">OpenAI (ChatGPT 家族)</option>
          <option value="anthropic">Anthropic (Claude 家族)</option>
          <option value="gemini">Google (Gemini 家族)</option>
          <option value="deepseek">DeepSeek (深度求索)</option>
          <option value="kimi">Kimi (月之暗面)</option>
          <option value="zhipu">智谱 (ChatGLM)</option>
          <option value="qwen">通义千问 (Qwen)</option>
          <option value="groq">Groq (极速运算)</option>
          <option value="ollama">Ollama (本地私有部署)</option>
          <option value="custom">Custom (完全自定义)</option>
        </select>
      </div>
      <div class="cx-input-group" style="margin-bottom: 10px;">
        <label>API Key (密钥)</label>
        <input type="password" class="cx-input" id="setting_aiApiKey" placeholder="输入您的 API Key" />
      </div>
      <div class="cx-input-group" style="margin-bottom: 10px;">
        <label>自定义接口地址 (可选)</label>
        <input type="text" class="cx-input" id="setting_aiApiUrl" placeholder="例如: https://api.deepseek.com" />
      </div>
      <div class="cx-input-group" style="margin-bottom: 10px;">
        <label>模型名称 (Model)</label>
        <input type="text" class="cx-input" id="setting_aiModelName" placeholder="例如: gemini-1.5-flash" />
      </div>
      <div class="cx-control-group" style="margin-top: 15px;">
        <div class="cx-control-item">
          <span class="cx-control-label">允许自动提交答卷</span>
          <label class="cx-switch">
            <input type="checkbox" id="setting_autoQuiz">
            <span class="cx-slider"></span>
          </label>
        </div>
      </div>
      
      <!-- AI 测试美化诊断框 -->
      <div class="cx-latency-box" style="margin-top: 15px; padding: 12px; background: rgba(15, 23, 42, 0.5); border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px;">
        <div style="display: flex; flex-direction: column; gap: 2px;">
          <span style="font-size: 11px; color: #94a3b8; font-weight: 500;">API 连接性诊断</span>
          <span id="latencyResult" style="font-size: 13px; font-weight: 600; color: #64748b;">未开始测试</span>
        </div>
        <button id="btnTestLatency" class="cx-btn" style="padding: 8px 14px; font-size: 12px; border-radius: 6px; flex: none; background: linear-gradient(135deg, #3b82f6, #1d4ed8); box-shadow: 0 4px 10px rgba(59, 130, 246, 0.2); font-weight: 600; border: none; color: white; cursor: pointer;">📶 开始诊断</button>
      </div>
    </div>
  `;
  
  document.body.appendChild(panel);

  const tabBtns = panel.querySelectorAll('.cx-tab-btn');
  const tabContents = panel.querySelectorAll('.cx-tab-content');
  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      tabBtns.forEach(b => b.classList.remove('active'));
      tabContents.forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.getAttribute('data-tab')).classList.add('active');
    });
  });

  function syncSettingsToUI() {
    document.getElementById('setting_aiProvider').value = mySettings.aiProvider || 'openai';
    document.getElementById('setting_aiApiKey').value = mySettings.aiApiKey || '';
    document.getElementById('setting_aiApiUrl').value = mySettings.aiApiUrl || '';
    document.getElementById('setting_aiModelName').value = mySettings.aiModelName || 'gpt-4o-mini';
    document.getElementById('setting_autoQuiz').checked = mySettings.autoQuiz !== false;
    document.getElementById('setting_mediaSpeed').value = mySettings.mediaSpeed || '1.5';
  }
  syncSettingsToUI();

  const aiProviderDefaults = {
    'openai': { url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    'anthropic': { url: 'https://api.anthropic.com/v1', model: 'claude-3-5-sonnet-20240620' },
    'gemini': { url: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-1.5-flash' },
    'deepseek': { url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    'kimi': { url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    'zhipu': { url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    'qwen': { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo' },
    'groq': { url: 'https://api.groq.com/openai/v1', model: 'llama3-8b-8192' },
    'ollama': { url: 'http://localhost:11434/v1', model: 'llama3' }
  };

  const providerSelect = document.getElementById('setting_aiProvider');
  providerSelect.addEventListener('change', (e) => {
    const p = e.target.value;
    mySettings.aiProvider = p;
    chrome.storage.local.set({ aiProvider: p });
    
    if (p === 'custom') return;
    const def = aiProviderDefaults[p];
    if (def) {
      document.getElementById('setting_aiApiUrl').value = def.url;
      document.getElementById('setting_aiModelName').value = def.model;
      mySettings.aiApiUrl = def.url;
      mySettings.aiModelName = def.model;
      chrome.storage.local.set({ aiApiUrl: def.url, aiModelName: def.model });
    }
  });

  ['setting_aiProvider', 'setting_aiApiKey', 'setting_aiApiUrl', 'setting_aiModelName', 'setting_mediaSpeed'].forEach(id => {
    document.getElementById(id).addEventListener('input', (e) => {
      const key = id.replace('setting_', '');
      mySettings[key] = e.target.value;
      chrome.storage.local.set({ [key]: e.target.value });
      if (key === 'mediaSpeed') {
        document.documentElement.setAttribute('cx-media-speed', e.target.value);
      }
    });
  });

  document.getElementById('setting_autoQuiz').addEventListener('change', (e) => {
    mySettings.autoQuiz = e.target.checked;
    chrome.storage.local.set({ autoQuiz: e.target.checked });
  });
  
  document.getElementById('btnTestLatency').addEventListener('click', () => {
    const resEl = document.getElementById('latencyResult');
    resEl.innerText = '正在发起网络预检...';
    resEl.style.color = '#f59e0b';
    chrome.runtime.sendMessage({
      action: 'testLatency',
      settings: mySettings
    }, (response) => {
      if (!response) {
        resEl.innerHTML = '<span style="color: #ef4444;">❌ 跨域或网络无回包</span>';
      } else if (!response.success) {
        resEl.innerHTML = '<span style="color: #ef4444;">❌ 密钥/配置错误</span>';
      } else {
        resEl.innerHTML = `<span style="color: #10b981;">📶 连通正常 (${response.latency}ms)</span>`;
      }
    });
  });

  trigger.addEventListener('click', () => {
    panel.classList.toggle('collapsed');
  });

  document.getElementById('cx-btn-close').addEventListener('click', () => {
    panel.classList.add('collapsed');
  });

  const btnAutoPilot = document.getElementById('btnAutoPilot');
  btnAutoPilot.addEventListener('click', () => {
    const newState = !isAutoPilotActive;
    chrome.storage.local.set({ isAutoPilotActive: newState }, () => {
      if (newState) {
        logToScreen('[系统] 🚀 自动挂机已启动');
      } else {
        logToScreen('[系统] 🛑 已暂停挂机');
      }
    });
  });

  makeDraggable(panel, document.getElementById('cx-drag-handle'));
}

function updateAutoPilotUI(active) {
  const btn = document.getElementById('btnAutoPilot');
  if (!btn) return;
  if (active) {
    btn.innerText = '⏸ 暂停自动运行';
    btn.className = 'cx-btn cx-btn-secondary';
    btn.style.background = '#ef4444';
    updateStatus('托管运行中', true);
  } else {
    btn.innerText = '▶ 开启全自动运行';
    btn.className = 'cx-btn';
    btn.style.background = '';
    updateStatus('暂停挂机', false);
  }
}

// --- Popup 消息处理 (仅限主框架) ---
if (isMainFrame) {
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'togglePanel') {
      const panel = document.getElementById('cx-helper-root');
      if (panel) {
        panel.classList.toggle('collapsed');
      }
      sendResponse({ success: true });
    } else if (request.action === 'getAppState') {
      sendResponse({
        success: true,
        data: {
          isPaused: !isAutoPilotActive,
          video: globalVideoState,
          doc: globalDocState,
          quiz: {
            detected: isFilling || quizSolved,
            status: isFilling ? '作答中' : (quizSolved ? '已完成' : '待检查'),
            current: quizSolved ? 1 : 0,
            total: 1
          },
          lock: isTransitioning ? '切换章节中' : '空闲'
        }
      });
    }
  });
}

// --- 自动答题与讨论逻辑 ---
function isQuizEditable() {
  const submitBtn = findSubmitButton();
  if (submitBtn) return true;
  if (document.querySelector('.score, .score_num, .correct, .answerCard, .CeShiJieGuo')) return false;
  return false;
}

function findSubmitButton() {
  const buttons = Array.from(document.querySelectorAll('a, button, input, .btn, [class*="btn"], .submit'));
  for (const btn of buttons) {
    const rect = btn.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || window.getComputedStyle(btn).display === 'none') continue;
    const text = (btn.innerText || btn.value || '').trim();
    if (text === '交卷' || text === '提交' || text === '完成' || text === '确定提交' || text === '保存并提交') return btn;
  }
  return null;
}

function findSaveButton() {
  const buttons = Array.from(document.querySelectorAll('a, button, input, .btn, [class*="btn"]'));
  for (const btn of buttons) {
    const rect = btn.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || window.getComputedStyle(btn).display === 'none') continue;
    const text = (btn.innerText || btn.value || '').trim();
    if (text === '暂时保存' || text === '暂存' || text === '保存') return btn;
  }
  return null;
}

function findNextPageButton() {
  const buttons = Array.from(document.querySelectorAll('a, button, input, .btn, [class*="btn"]'));
  for (const btn of buttons) {
    const rect = btn.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || window.getComputedStyle(btn).display === 'none') continue;
    const text = (btn.innerText || btn.value || '').trim();
    if (text === '下一题' || text === '下一页' || text === '下一页题') return btn;
  }
  return null;
}

function simulateClick(element) {
  if (!element) return;
  try {
    element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => {
      // 1. Dispatch pointer events for modern frameworks
      if (typeof PointerEvent !== 'undefined') {
        try {
          ['pointerdown', 'pointerup'].forEach(eventType => {
            const ev = new PointerEvent(eventType, {
              view: window,
              bubbles: true,
              cancelable: true,
              pointerId: 1,
              isPrimary: true
            });
            element.dispatchEvent(ev);
          });
        } catch (e) {}
      }
      
      // 2. Dispatch mouse events
      try {
        ['mousedown', 'mouseup'].forEach(eventType => {
          const ev = new MouseEvent(eventType, {
            view: window,
            bubbles: true,
            cancelable: true,
            buttons: 1
          });
          element.dispatchEvent(ev);
        });
      } catch (e) {}

      // 3. Native element.click() - this triggers onclick, event listeners and default actions
      if (typeof element.click === 'function') {
        element.click();
      } else {
        // Fallback: dispatch click event
        try {
          const ev = new MouseEvent('click', {
            view: window,
            bubbles: true,
            cancelable: true
          });
          element.dispatchEvent(ev);
        } catch (e) {}
      }
    }, 200);
  } catch(e) {
    console.error('[学习通插件] simulateClick error:', e);
    try { logToScreen(`[系统] ⚠️ 模拟点击元素失败: ${e.message}`); } catch(err) {}
  }
}

async function getBase64Image(url) {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
  } catch (e) {
    return url;
  }
}

async function forceScrollToBottom() {
  for (let i = 0; i < 3; i++) {
    window.scrollBy(0, document.body.scrollHeight / 3);
    await new Promise(r => setTimeout(r, 200));
  }
  window.scrollTo(0, 0);
  await new Promise(r => setTimeout(r, 200));
}

async function extractQuestionsFromDOM(startIndex = 0) {
  parsePageFont();
  await forceScrollToBottom();
  
  const questions = [];
  const elements = Array.from(document.querySelectorAll('.TiMu'));
  
  for (let index = 0; index < elements.length; index++) {
    const el = elements[index];
    let titleEl = el.querySelector('.Zy_TItle .clearfix');
    if (!titleEl) continue;
    
    let titleText = titleEl.innerText.replace(/^[\s\d\.]+/, '').trim();
    titleText = decryptText(titleText);
    
    for (let img of titleEl.querySelectorAll('img')) {
      if (img.src) {
        let b64 = await getBase64Image(img.src);
        titleText += "\n[图片: " + b64 + "]";
      }
    }
    
    let options = [];
    const optEls = el.querySelectorAll('li, .clearfix[id^="options"]');
    for (let opt of optEls) {
      let optText = decryptText(opt.innerText.trim());
      for (let img of opt.querySelectorAll('img')) {
        if (img.src) {
          let b64 = await getBase64Image(img.src);
          optText += "\n[图片: " + b64 + "]";
        }
      }
      options.push(optText);
    }
    
    let type = 'unknown';
    const titleTextFull = titleEl.innerText || '';
    if (titleTextFull.includes('单选')) type = '单选题';
    else if (titleTextFull.includes('多选')) type = '多选题';
    else if (titleTextFull.includes('判断')) type = '判断题';
    else if (titleTextFull.includes('填空')) type = '填空题';
    else if (titleTextFull.includes('简答')) type = '简答题';
    else if (titleTextFull.includes('论述')) type = '论述题';
    else if (titleTextFull.includes('名词解释')) type = '名词解释';
    else if (titleTextFull.includes('计算')) type = '计算题';
    else if (titleTextFull.includes('完形')) type = '完形填空';
    else if (titleTextFull.includes('写作')) type = '写作题';
    else if (titleTextFull.includes('阅读理解')) type = '阅读理解';
    else if (el.querySelector('input[type="radio"]')) type = '单选题';
    else if (el.querySelector('input[type="checkbox"]')) type = '多选题';
    else if (options.length === 2 && (options[0].includes('对') || options[0].includes('正确') || options[0].includes('错'))) type = '判断题';
    else if (el.querySelectorAll('textarea, input[type="text"]').length > 0) type = '填空题';
    
    questions.push({ id: startIndex + index, title: titleText, options, type });
  }
  return questions;
}

async function fillAnswersToDOM(answers) {
  if (!answers || !answers.length) return;
  const elements = Array.from(document.querySelectorAll('.TiMu'));
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    await new Promise(r => setTimeout(r, 100));
    
    let titleEl = el.querySelector('.Zy_TItle .clearfix');
    if (!titleEl) continue;
    
    let titleText = titleEl.innerText.replace(/^[\s\d\.]+/, '').trim();
    titleText = decryptText(titleText);
    
    const matched = answers.find(ans => {
      if (ans.title === titleText) return true;
      if (titleText.includes(ans.title) || ans.title.includes(titleText)) return true;
      return false;
    });

    if (matched && matched.answer !== undefined) {
      logToScreen(`[AI引擎] 智能填涂匹配: ${JSON.stringify(matched.answer)}`);
      
      // 1. 如果有单选/多选/判断选项，进行填涂
      const optElsArray = Array.from(el.querySelectorAll('li, .clearfix[id^="options"]'));
      if (optElsArray.length > 0) {
        let answerTexts = Array.isArray(matched.answer) ? matched.answer.map(String) : [String(matched.answer)];
        if (typeof matched.answer === 'string' && /^[A-Z]+$/.test(matched.answer) && matched.type !== '单选题') {
          answerTexts = matched.answer.split('');
        }
        
        for (let j = 0; j < optElsArray.length; j++) {
          const optEl = optElsArray[j];
          let optText = decryptText(optEl.innerText.trim());
          
          let isMatch = answerTexts.some(ans => {
            if (/^[A-Z]$/i.test(ans.trim())) {
              const firstChar = optText.charAt(0).toUpperCase();
              if (firstChar === ans.trim().toUpperCase()) return true;
            }
            const cleanOpt = optText.replace(/^[A-Z][\.\s、]*/i, '').trim();
            return cleanOpt.includes(ans) || ans.includes(cleanOpt);
          });
          
          if (!isMatch) {
            if ((matched.answer === '对' || matched.answer === '正确' || matched.answer === 'A') && (optText.includes('对') || optText.includes('正确'))) isMatch = true;
            if ((matched.answer === '错' || matched.answer === '错误' || matched.answer === 'B') && (optText.includes('错') || optText.includes('错误'))) isMatch = true;
          }

          if (isMatch) {
            const input = optEl.querySelector('input');
            if (input) {
              if (!input.checked) simulateClick(input);
            } else {
              const clickable = optEl.querySelector('a, label, .after') || optEl;
              simulateClick(clickable);
            }
          }
        }
      }
      
      // 2. 如果有输入框、文本框、富文本编辑器，进行填充（主观题/填空题等）
      const textInputs = Array.from(el.querySelectorAll('input[type="text"]'));
      const textareas = Array.from(el.querySelectorAll('textarea'));
      const iframes = Array.from(el.querySelectorAll('iframe')).filter(ifr => {
        try {
          return ifr.contentDocument && ifr.contentDocument.body && ifr.contentDocument.body.getAttribute('contenteditable') === 'true';
        } catch(e) {
          return false;
        }
      });
      
      let answerList = [];
      if (Array.isArray(matched.answer)) {
        answerList = matched.answer.map(String);
      } else {
        const rawAnswer = String(matched.answer);
        const totalInputs = textInputs.length + textareas.length + iframes.length;
        if (totalInputs > 1) {
          answerList = rawAnswer.split(/[|;；\n]+/).map(s => s.trim());
        } else {
          answerList = [rawAnswer];
        }
      }
      
      // 填充富文本 iframe (UEditor)
      iframes.forEach((ifr, idx) => {
        const val = answerList[idx] || answerList[0] || '';
        try {
          const doc = ifr.contentDocument || ifr.contentWindow.document;
          const body = doc.body;
          if (body) {
            body.innerHTML = '<p>' + val.replace(/\n/g, '</p><p>') + '</p>';
            body.dispatchEvent(new Event('input', { bubbles: true }));
            body.dispatchEvent(new Event('change', { bubbles: true }));
            body.dispatchEvent(new Event('blur', { bubbles: true }));
          }
        } catch (e) {}
        
        // 同时填入同题下的隐藏 textarea 兜底同步
        const parentContainer = ifr.closest('.TiMu') || el;
        parentContainer.querySelectorAll('textarea').forEach(ta => {
          ta.value = val;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.dispatchEvent(new Event('change', { bubbles: true }));
        });
      });
      
      // 如果没有 iframe 富文本，填充普通文本框和文本域
      if (iframes.length === 0) {
        if (textareas.length > 0) {
          textareas.forEach((ta, idx) => {
            const val = answerList[idx] || answerList[0] || '';
            ta.value = val;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
            ta.dispatchEvent(new Event('blur', { bubbles: true }));
          });
        }
        if (textInputs.length > 0) {
          textInputs.forEach((inp, idx) => {
            const val = answerList[idx] || answerList[0] || '';
            inp.value = val;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            inp.dispatchEvent(new Event('blur', { bubbles: true }));
          });
        }
      }
    }
  }
}

// --- 验证测验页面所有试题是否已填涂完成 ---
function verifyAllQuestionsFilled() {
  const elements = Array.from(document.querySelectorAll('.TiMu'));
  let allFilled = true;
  const unfilledIndices = [];
  
  elements.forEach((el, index) => {
    let type = 'unknown';
    const titleEl = el.querySelector('.Zy_TItle .clearfix');
    const titleTextFull = titleEl ? (titleEl.innerText || '') : '';
    
    if (titleTextFull.includes('单选')) type = '单选题';
    else if (titleTextFull.includes('多选')) type = '多选题';
    else if (titleTextFull.includes('判断')) type = '判断题';
    else if (el.querySelector('input[type="radio"]')) type = '单选题';
    else if (el.querySelector('input[type="checkbox"]')) type = '多选题';
    else {
      const options = el.querySelectorAll('li, .clearfix[id^="options"]');
      if (options.length === 2 && (options[0].innerText.includes('对') || options[0].innerText.includes('正确') || options[0].innerText.includes('错'))) {
        type = '判断题';
      }
    }
    
    if (type === '单选题' || type === '判断题') {
      const checked = el.querySelector('input:checked') || el.querySelector('.checked, .active, .selected');
      if (!checked) {
        allFilled = false;
        unfilledIndices.push(index + 1);
      }
    } else if (type === '多选题') {
      const checked = el.querySelector('input:checked') || el.querySelector('.checked, .active, .selected');
      if (!checked) {
        allFilled = false;
        unfilledIndices.push(index + 1);
      }
    } else {
      const inputs = el.querySelectorAll('textarea, input[type="text"]');
      const iframes = Array.from(el.querySelectorAll('iframe')).filter(ifr => {
        try {
          return ifr.contentDocument && ifr.contentDocument.body && ifr.contentDocument.body.getAttribute('contenteditable') === 'true';
        } catch(e) {
          return false;
        }
      });
      
      let filled = false;
      inputs.forEach(inp => { if (inp.value.trim().length > 0) filled = true; });
      iframes.forEach(ifr => {
        try {
          const text = (ifr.contentDocument.body.innerText || '').trim();
          if (text.length > 0) filled = true;
        } catch(e) {}
      });
      
      if ((inputs.length > 0 || iframes.length > 0) && !filled) {
        allFilled = false;
        unfilledIndices.push(index + 1);
      }
    }
  });
  
  return { allFilled, unfilledIndices };
}

async function runQuizAutomation() {
  if (quizSolved || isFilling) return;
  if (!isQuizEditable()) return;

  isFilling = true;
  logToScreen('[AI引擎] 🔍 检测到未作答测验，提取试题中...');
  
  try {
    const questions = await extractQuestionsFromDOM();
    if (questions.length === 0) {
      isFilling = false;
      logToScreen('[系统] ⚠️ 提取测验失败，请确认页面是否完全载入');
      return;
    }

    if (!mySettings.aiApiKey) {
      logToScreen('[系统] ⚠️ 未配置 AI 密钥，已自动跳过答题');
      isFilling = false;
      quizSolved = true;
      return;
    }

    logToScreen(`[AI引擎] 🧠 正在分析解答 ${questions.length} 道测验题...`);
    chrome.runtime.sendMessage({
      action: 'queryBatchAnswers',
      questions: questions,
      settings: mySettings
    }, async (response) => {
      if (response && response.success) {
        logToScreen('[AI引擎] ✅ 答案获取成功，正在自动填涂...');
        await fillAnswersToDOM(response.data);
        logToScreen('[AI引擎] 🎉 本页填涂完成');
        
        const nextPageBtn = findNextPageButton();
        if (nextPageBtn) {
          logToScreen('[AI引擎] ⏭ 前往下一页测验');
          simulateClick(nextPageBtn);
          setTimeout(() => {
            isFilling = false;
            quizSolved = false;
          }, 3000);
        } else {
          if (mySettings.autoQuiz !== false) {
            const checkResult = verifyAllQuestionsFilled();
            if (checkResult.allFilled) {
              logToScreen('[系统] 🎓 测验完成，自动提交中...');
              const submitBtn = findSubmitButton();
              if (submitBtn) {
                simulateClick(submitBtn);
                setTimeout(() => {
                  const confirms = Array.from(document.querySelectorAll('a, button, input, .btn, [class*="btn"]')).filter(el => {
                    const t = el.innerText.trim();
                    return t === '确定' || t === '提交';
                  });
                  if (confirms.length > 0) simulateClick(confirms[confirms.length - 1]);
                }, 1000);
              }
            } else {
              logToScreen(`[AI引擎] ⚠️ 自动提交挂起：第 ${checkResult.unfilledIndices.join(', ')} 题未填涂，请人工核查！`);
            }
          } else {
            logToScreen('[系统] 💾 测验完成，正在进行暂时保存...');
            const saveBtn = findSaveButton();
            if (saveBtn) {
              simulateClick(saveBtn);
            } else {
              logToScreen('[系统] ⚠️ 未找到暂时保存按钮，跳过保存');
            }
          }
          isFilling = false;
          quizSolved = true;
          
          // 填涂或暂存/提交完成后，标记本页测验完成并上报，以便主框架执行“下一节”操作
          window.quizCompletedReported = true;
          try {
            window.top.postMessage({ action: 'quiz_completed', url: window.location.href }, '*');
          } catch(e) {}
        }
      } else {
        logToScreen('[AI引擎] ❌ 答题失败: ' + (response ? response.error : '网络连接超时/异常，请检查配置！'));
        isFilling = false;
      }
    });
  } catch(e) {
    console.error('[学习通插件] Quiz automation error', e);
    isFilling = false;
  }
}

// --- 自动讨论区逻辑：适配 Rich Text (UEditor 等) 与 Contenteditable 编辑器 ---
function findDiscussionEditor() {
  const txt = document.querySelector('textarea, #replyContent, .reply_textarea, .reply-textarea, [placeholder*="发表一下你的看法"]');
  if (txt) return txt;
  
  const ce = document.querySelector('div[contenteditable="true"], .edui-body-container, .ueditor_body');
  if (ce) return ce;
  
  const ue = document.querySelector('iframe[id^="ueditor_"], iframe[class*="ueditor"]');
  if (ue) {
    try {
      const doc = ue.contentDocument || ue.contentWindow.document;
      const body = doc.querySelector('body[contenteditable="true"]');
      if (body) return body;
    } catch(e) {}
  }
  return null;
}

function setEditorValue(el, val) {
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    el.value = val;
  } else {
    el.innerHTML = `<p>${val}</p>`;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function findDiscussionSubmitButton() {
  const buttons = Array.from(document.querySelectorAll('a, button, input, .btn, [class*="btn"], .publishBtn, #publishBtn'));
  for (const btn of buttons) {
    const rect = btn.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || window.getComputedStyle(btn).display === 'none') continue;
    const text = (btn.innerText || btn.value || '').trim();
    if (text === '发表' || text === '回复' || text === '发表回复' || text === '提交' || text === '发送' || text.includes('发表言论')) return btn;
  }
  return document.querySelector('.publishBtn, #publishBtn, .btn-reply, .reply_sub, .reply_button, .btn_reply, .replyBtn');
}

function runDiscussionAutomation() {
  if (discussionSolved || !mySettings.aiApiKey) return;
  
  const editor = findDiscussionEditor();
  const submitBtn = findDiscussionSubmitButton();
  
  if (editor && submitBtn) {
    discussionSolved = true;
    if (editor.disabled || editor.getAttribute('contenteditable') === 'false') return;
    
    const topicEl = document.querySelector('.discuss-con, .discuss_title, .topic_title, #topicContent, h1, h2, h3, .topic_content');
    const topicText = topicEl ? topicEl.innerText.trim() : '学习体会';
    
    logToScreen('[AI引擎] 💬 发现讨论区，正在生成话题发言回复...');
    
    const prompt = `针对课程讨论话题：“${topicText}”，请撰写一篇 50 字左右的专业发言讨论，探讨其学习体会或学术观点。要求口吻自然切题，不要有任何多余叙述或 markdown，直接给出讨论回复内容。`;
    
    chrome.runtime.sendMessage({
      action: 'queryBatchAnswers',
      questions: [{ id: 'discussion', type: '讨论', title: prompt }],
      settings: mySettings
    }, (response) => {
      if (response && response.success && response.data?.[0]?.answer) {
        let answer = response.data[0].answer;
        if (typeof answer !== 'string') {
          answer = JSON.stringify(answer);
        }
        
        setEditorValue(editor, answer);
        logToScreen('[AI引擎] ✅ 回复生成完毕，正在发表提交...');
        setTimeout(() => {
          simulateClick(submitBtn);
        }, 1000);
      } else {
        logToScreen('[AI引擎] ❌ AI 讨论发言生成失败，请检查配置');
        discussionSolved = false;
      }
    });
  }
}

// --- 多页签页自动切换 ---
function findNextTab() {
  const tabContainers = document.querySelectorAll('.tab-title, .card_header, .card_tabs, .tabList, .card_header_tabs');
  for (const container of tabContainers) {
    const activeTab = container.querySelector('.active, .cardActive, .selected, .current');
    if (activeTab) {
      const tabs = Array.from(container.querySelectorAll('li, span, a, div.tab'));
      const activeIndex = tabs.indexOf(activeTab);
      if (activeIndex !== -1 && activeIndex < tabs.length - 1) {
        const next = tabs[activeIndex + 1];
        const rect = next.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return next;
        }
      }
    }
  }
  return null;
}

// --- 查找可滚动的文档容器节点 ---
function getDocScrollElement() {
  const viewerContainer = document.getElementById('viewerContainer');
  if (viewerContainer && viewerContainer.scrollHeight > viewerContainer.clientHeight) {
    return viewerContainer;
  }
  const pdfViewer = document.querySelector('.pdfViewer');
  if (pdfViewer) {
    const parent = pdfViewer.parentElement;
    if (parent && parent.scrollHeight > parent.clientHeight) {
      return parent;
    }
  }
  return document.scrollingElement || document.documentElement || document.body;
}

// --- 确认当前页面是否为文档/PDF/图片任务页面 ---
function detectDocPresence() {
  if (isMainFrame) return false;
  if (document.querySelector('.ans-attach-ct') !== null) return false;
  
  const hasDocElements = document.querySelector('.pdfViewer, .pdf-container, .pdf-viewer, #viewerContainer') !== null ||
                         (document.getElementById('img') !== null && document.getElementById('img').querySelector('img') !== null) ||
                         document.querySelector('.imgViewer') !== null;
                         
  const hasDocUrl = (window.location.href.includes('doc') || 
                     window.location.href.includes('pdf') || 
                     window.location.href.includes('read') || 
                     window.location.href.includes('viewer')) && 
                    !window.location.href.includes('studentstudy');
                    
  return !!(hasDocElements || hasDocUrl);
}

// --- 自动退出/关闭附件PPT或文档视图 ---
function tryCloseDocumentModal() {
  const closeSelectors = [
    '.layui-layer-close',
    '.layui-layer-close1',
    '.dialog-close',
    '.pop-close',
    '.icon-close',
    '.closeBtn'
  ];
  for (const sel of closeSelectors) {
    const btn = document.querySelector(sel);
    if (btn) {
      logToScreen(`[文档] 🔙 检测到文档阅读完毕，自动点击关闭按钮: "${sel}"，返回主页面...`);
      simulateClick(btn);
      return true;
    }
  }
  
  // 安全检测处于弹窗遮罩/容器中的按钮，避免触碰主页面全局返回键
  const modalContainers = document.querySelectorAll('.layui-layer, .dialog, .pop, .modal, .win, [class*="modal"], [class*="dialog"]');
  for (const modal of modalContainers) {
    const closeBtn = Array.from(modal.querySelectorAll('a, button, input, .btn')).find(el => {
      const t = (el.innerText || el.value || '').trim();
      return t === '关闭' || t === '确定' || el.getAttribute('title') === '关闭';
    });
    if (closeBtn) {
      logToScreen(`[文档] 🔙 检测到弹窗内有关闭按钮，自动点击返回主页面...`);
      simulateClick(closeBtn);
      return true;
    }
  }
  return false;
}

// --- 自动点击弹窗内的“下一节”强行跳转按钮 ---
let lastPopupClickTime = 0;
function handleUnfinishedConfirmDialog() {
  if (Date.now() - lastPopupClickTime < 10000) return false; // 10秒防抖锁
  
  // 查找可能的弹窗容器
  const popups = Array.from(document.querySelectorAll('.layui-layer, .dialog, .pop, .modal, .win, [class*="modal"], [class*="dialog"], [class*="layui-layer"]'));
  for (const popup of popups) {
    if (window.getComputedStyle(popup).display === 'none') continue;
    
    const text = popup.innerText || '';
    if (text.includes('去学习') || text.includes('未完成') || text.includes('任务点')) {
      // 在弹窗中寻找 text 包含“下一节”、“继续”、“强行”等含义的按钮
      const buttons = Array.from(popup.querySelectorAll('a, button, input, .btn, [class*="btn"]'));
      for (const btn of buttons) {
        const btnText = (btn.innerText || btn.value || '').trim();
        if (btnText === '下一节' || btnText === '继续' || btnText === '确定' || btnText.includes('下一节') || btnText.includes('强行')) {
          logToScreen(`[系统] 🚨 检测到未完成任务提示弹窗，自动点击“${btnText}”强行前往下一节`);
          lastPopupClickTime = Date.now();
          
          // 锁定跳转状态防止主循环并发请求
          isTransitioning = true;
          setTimeout(() => { isTransitioning = false; }, 15000);
          
          simulateClick(btn);
          return true;
        }
      }
    }
  }
  return false;
}

// --- 章节目录“颜色标识”校验 (一、看章节目录的“颜色标识”) ---
function checkChapterCatalogCompleted() {
  if (!isMainFrame) return null;
  
  // 查找当前激活的目录项
  const activeItem = document.querySelector('.posCatalog_active, .posCatalog_select, .catalog_active, .active_cell, .currents');
  if (!activeItem) return null;
  
  // 找到对应的整行或容器
  const container = activeItem.closest('.posCatalog_cell, li, tr, div') || activeItem;
  
  // 1. 查找橙色或黄色数字标识 (表示还有未完成任务点)
  const orangeBadge = container.querySelector('.orange, .orange_num, .num, [class*="orange"], [class*="yellow"]');
  if (orangeBadge) {
    const text = orangeBadge.innerText.trim();
    // 确保里面有数字且大于0
    const num = parseInt(text, 10);
    if (!isNaN(num) && num > 0) {
      return false; // 明确未完成
    }
  }
  
  // 2. 查找绿色圆点或对勾标识 (表示已顺利完成)
  const greenBadge = container.querySelector('.green, .green_dot, .icon_ok, .catalog_ok, [class*="green"]');
  if (greenBadge) {
    return true; // 明确已完成
  }
  
  // 3. 兜底检测：如果没有任何橙色数字，通常代表没有未完成任务
  const catalogPoints = container.querySelector('.catalog_points, .catalog_num');
  if (catalogPoints) {
    const text = catalogPoints.innerText.trim();
    if (/\d+/.test(text)) {
      const num = parseInt(text.match(/\d+/)[0], 10);
      if (num > 0) return false;
    }
  }
  
  return true; 
}

// --- 确认子框架内的任务点是否已标记完成 (二、查各任务点的“详情状态”) ---
function getChildFrameTaskStatusByText() {
  if (!window.location.href.includes('ananas')) {
    return 'unknown';
  }
  if (document.querySelector('.ans-attach-ct') !== null) {
    return 'unknown';
  }

  // 辅助判断元素是否可见
  const isVisible = (el) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  };

  // 1. 查找文本内容 (左上角提示)
  const elements = Array.from(document.querySelectorAll('span, div, p, h1, h2, h3, label, a, em, i, .ans-job-icon'));
  let hasUnfinishedText = false;
  let hasFinishedText = false;
  
  for (const el of elements) {
    if (!isVisible(el)) continue; // 必须是可见的元素，排除隐藏模版

    const t = (el.innerText || '').trim();
    const isOrangeColor = () => {
      const color = window.getComputedStyle(el).color;
      return color.includes('255, 153') || color.includes('orange') || color.includes('rgb(255, 155') || color.includes('rgb(254');
    };

    if (t === '任务点已完成' || t.includes('任务已完成') || t.includes('任务点已完成')) {
      hasFinishedText = true;
    } else if (t === '任务点' || (t.includes('任务点') && !t.includes('已完成')) || el.classList.contains('orange') || isOrangeColor()) {
      hasUnfinishedText = true;
    }
  }

  // 只要可见元素中存在任何明确的未完成文字（“任务点”）或橙色属性，强制视为未完成
  if (hasUnfinishedText) {
    return 'unfinished';
  }
  if (hasFinishedText) {
    return 'completed';
  }
  
  // 2. 检查课时状态图标 (在标题旁)
  const finishedIcon = document.querySelector('.ans-job-finished, .job-finished, .ans-job-icon-finished, .ans-job-finished-icon');
  if (finishedIcon && isVisible(finishedIcon)) {
    return 'completed';
  }

  return 'unknown';
}

// --- 检查任务点图标是否真正未完成 ---
function isUnfinishedJobIcon(el) {
  if (!el) return false;
  // 1. 如果自身或任何祖先包含 ans-job-finished，说明已完成
  if (el.classList.contains('ans-job-finished') || el.closest('.ans-job-finished')) {
    return false;
  }
  // 2. 检查 aria-label 属性，必须含有“已完成”以防名字中包含“完成”而被误判
  const ariaLabel = el.getAttribute('aria-label') || '';
  if (ariaLabel.includes('已完成') || ariaLabel.includes('任务已完成')) {
    return false;
  }
  // 3. 检查 title 属性
  const title = el.getAttribute('title') || '';
  if (title.includes('已完成') || title.includes('任务已完成')) {
    return false;
  }
  return true;
}

// --- 获取页面中真正未完成的任务点数量 ---
function getUnfinishedJobsCount() {
  const cards = document.querySelectorAll('.ans-attach-ct');
  let count = 0;
  if (cards.length > 0) {
    cards.forEach(card => {
      const iframe = card.querySelector('iframe');
      const src = iframe ? (iframe.src || '') : '';
      if (!src) return; // 没有 src，跳过
      
      const jobIcon = card.querySelector('.ans-job-icon');
      const hasFinishedClass = card.querySelector('.ans-job-finished') !== null;
      
      // 如果根本没有任务点图标，说明不是必须完成的任务点，跳过统计
      if (!jobIcon) {
        return;
      }
      
      if (!isUnfinishedJobIcon(jobIcon) || hasFinishedClass) {
        return; // 已完成
      }
      
      // 检查完成缓存
      if (completedTasks[src]) {
        return; // 已完成
      }
      
      count++;
    });
  } else {
    const jobIcons = document.querySelectorAll('.ans-job-icon');
    jobIcons.forEach(icon => {
      if (isUnfinishedJobIcon(icon) && !icon.closest('.ans-job-finished')) {
        count++;
      }
    });
  }
  return count;
}

// --- 是否有任何真正未完成的任务点 ---
function hasAnyUnfinishedJob() {
  return getUnfinishedJobsCount() > 0;
}

// --- 确认文档/PDF/图片是否真正加载渲染完毕 ---
function isDocLoaded() {
  const isPdfOrPptViewer = window.location.href.includes('/ananas/modules/doc/') || window.location.href.includes('pdfViewer');
  
  const viewer = document.getElementById('viewerContainer') || document.querySelector('.pdfViewer, .pdf-container, .pdf-viewer');
  const imgViewer = document.getElementById('img') || document.querySelector('.imgViewer');
  
  if (isPdfOrPptViewer) {
    if (!viewer && !imgViewer) return false; // 等待容器加载挂载
    
    if (viewer) {
      const hasPages = viewer.querySelector('.page, canvas') !== null;
      if (hasPages) return true;
    }
    
    if (imgViewer) {
      const images = imgViewer.querySelectorAll('img');
      let hasValidImg = false;
      images.forEach(img => { if (img.naturalHeight > 0) hasValidImg = true; });
      if (hasValidImg) return true;
    }
    
    return false;
  }
  
  // 对于普通文章/阅读等非 PDF/PPT 页面，检测滚动区主体就绪即可
  const scrollEl = getDocScrollElement();
  return !!(scrollEl && scrollEl.scrollHeight > 50);
}

// --- 卡片预检：如果看到的所有卡片都是完成状态，则下滑验证；若全部完成直接跳过执行 ---
function runPreCompletionCheck() {
  if (preCheckCompleted || !isAutoPilotActive) return;
  
  const cards = document.querySelectorAll('.ans-attach-ct');
  if (cards.length === 0) return;
  
  const hasAnyIncompleteJob = hasAnyUnfinishedJob();
  
  if (!hasAnyIncompleteJob) {
    preCheckCompleted = true;
    logToScreen('[系统] 🔍 正在下滑检查是否有隐藏卡片任务...');
    window.scrollTo(0, document.body.scrollHeight);
    
    setTimeout(() => {
      const hasJobAfterScroll = hasAnyUnfinishedJob();
      if (!hasJobAfterScroll) {
        logToScreen('[系统] 🎉 预检确认所有任务已完成！准备跳转');
        try {
          window.top.postMessage({ action: 'cards_completed' }, '*');
        } catch(e) {}
      } else {
        logToScreen('[系统] 🔍 下滑发现新卡片任务，切入卡片处理模式');
      }
    }, 2000);
  }
}

// --- 卡片顺序全自动扫描逻辑 (在卡片 frame 内定时运行) ---
function processCardsSequential() {
  if (!isAutoPilotActive) {
    currentCardIndex = 0;
    lastProcessedIndex = -1;
    return;
  }

  runPreCompletionCheck();
  if (preCheckCompleted && !hasAnyUnfinishedJob()) {
    return; 
  }

  const cards = Array.from(document.querySelectorAll('.ans-attach-ct'));
  if (cards.length === 0) return;

  if (currentCardIndex < cards.length) {
    const card = cards[currentCardIndex];
    
    const iframe = card.querySelector('iframe');
    const src = iframe ? (iframe.src || '') : '';
    
    const jobIcon = card.querySelector('.ans-job-icon');
    const hasFinishedClass = card.querySelector('.ans-job-finished') !== null;
    const hasJob = jobIcon ? (isUnfinishedJobIcon(jobIcon) && !hasFinishedClass) : true;
    const isCompletedByMap = src && completedTasks[src];
    
    if (src && hasJob && !isCompletedByMap) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      
      const isMedia = src.includes('video') || src.includes('audio');
      const isQuiz = src.includes('work') || src.includes('quiz') || src.includes('homework');
      const isDiscussion = src.includes('discuss') || src.includes('topic') || src.includes('bbscourse');
      const isDoc = src.includes('doc') || src.includes('pdf') || src.includes('read') || src.includes('viewer');
      
      if (currentCardIndex !== lastProcessedIndex) {
        lastProcessedIndex = currentCardIndex;
        if (isMedia) {
          logToScreen(`[媒体] 📹 发现音视频，已开启加速播放`);
        } else if (isDoc) {
          logToScreen(`[文档] 📄 发现文档任务，正在自动下滑阅读`);
        } else if (isQuiz) {
          if (mySettings.aiApiKey) {
            logToScreen(`[AI引擎] 📝 发现测验任务，正在分析作答`);
          } else {
            logToScreen(`[系统] ⚠️ 发现测验，因未配置 AI 已自动跳过`);
            currentCardIndex++;
          }
        } else if (isDiscussion) {
          if (mySettings.aiApiKey) {
            logToScreen(`[AI引擎] 💬 发现讨论任务，正在分析讨论`);
          } else {
            logToScreen(`[系统] ⚠️ 发现讨论，因未配置 AI 已自动跳过`);
            currentCardIndex++;
          }
        } else {
          logToScreen(`[系统] 🔍 发现未知卡片任务，已跳过`);
          currentCardIndex++;
        }
      }
    } else {
      logToScreen(`[系统] ✅ 任务 (卡片 #${currentCardIndex + 1}) 已完成`);
      currentCardIndex++;
    }
  } else {
    window.scrollTo(0, document.body.scrollHeight);
    
    if (!window.checkLazyCardsTimeout) {
      window.checkLazyCardsTimeout = setTimeout(() => {
        window.checkLazyCardsTimeout = null;
        const newCards = document.querySelectorAll('.ans-attach-ct');
        if (newCards.length > cards.length) {
          logToScreen('[系统] 🔍 下滑发现新卡片任务');
        } else {
          logToScreen('[系统] 🎉 本页卡片任务全部完成');
          try {
            window.top.postMessage({ action: 'cards_completed' }, '*');
          } catch(e) {}
        }
      }, 2000);
    }
  }
}

// --- 目录栏直接点击跳转逻辑 ---
function clickNextCatalogItem() {
  const activeItem = document.querySelector('.posCatalog_active, .posCatalog_select, .catalog_active, .active_cell, .currents');
  if (activeItem) {
    const items = Array.from(document.querySelectorAll('.posCatalog_name, .catalog_name, .cell_name, .posCatalog_level, a[onclick*="getnext"]'));
    const currentIndex = items.indexOf(activeItem);
    if (currentIndex !== -1 && currentIndex < items.length - 1) {
      const nextItem = items[currentIndex + 1];
      logToScreen('[跳转] ⏭ 尝试通过左侧目录切换到下一节');
      simulateClick(nextItem);
      return true;
    }
  }
  return false;
}

// --- 寻找页面底部“下一章/下一节”按钮 ---
function findBottomNextButton() {
  const selectors = [
    '.prev_next.next',
    '.jb_btn',
    '#nextBtn',
    '.orientationright',
    '#next',
    '.nextChapter',
    '.nextSection',
    'a[title="下一节"]',
    'a[title="下一章"]',
    'a.next',
    '.next_section',
    '.next_chapter'
  ];
  for (const sel of selectors) {
    const btn = document.querySelector(sel);
    if (btn) {
      const rect = btn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && window.getComputedStyle(btn).display !== 'none') {
        return btn;
      }
    }
  }

  const buttons = Array.from(document.querySelectorAll('a, button, input, .btn, [class*="btn"], [class*="next"], [id*="next"]'));
  for (const btn of buttons) {
    const rect = btn.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || window.getComputedStyle(btn).display === 'none') continue;
    const text = (btn.innerText || btn.value || '').trim();
    if (
      text === '下一节' || text === '下一章' || text === '下一小节' || text === '下一小结' || text === '下一页' ||
      text.includes('下一节') || text.includes('下一章') || text.includes('下一页') ||
      (btn.getAttribute && (btn.getAttribute('title') === '下一节' || btn.getAttribute('title') === '下一章'))
    ) {
      return btn;
    }
  }
  return null;
}

// --- 去中心化状态汇报与子模块触发 ---
setInterval(() => {
  if (!isAutoPilotActive) return;
  if (isMainFrame) return; // 主框架无需自我上报，仅限子框架/中央内容页上报



  const taskState = getChildFrameTaskStatusByText();
  if (taskState === 'completed' && !window.taskFinishedReported) {
    window.taskFinishedReported = true;
    const url = window.location.href;
    logToScreen(`[系统] ✅ 检测到当前卡片状态为“任务点已完成”，直接跳过并上报...`);
    try {
      window.top.postMessage({ action: 'media_completed', url: url }, '*');
      window.top.postMessage({ action: 'doc_completed', url: url }, '*');
      window.top.postMessage({ action: 'quiz_completed', url: url }, '*');
      window.top.postMessage({ action: 'discussion_completed', url: url }, '*');
    } catch(e) {}
    return;
  }

  const unfinishedJobsCount = getUnfinishedJobsCount();
  const hasCards = document.querySelectorAll('.ans-attach-ct').length > 0;
  const hasDoc = detectDocPresence();
  
  let frameType = null;
  if (hasCards) frameType = 'cards';
  else if (hasDoc) frameType = 'doc';

  if (frameType) {
    let isTaskFinished = frameType === 'doc' ? (window.docReadFinished === true) : (unfinishedJobsCount === 0);
    if (taskState === 'unfinished') {
      isTaskFinished = false; // 明确未完成，强制覆盖
    } else if (taskState === 'completed') {
      isTaskFinished = true;
    }
    
    try {
      window.top.postMessage({
        action: 'report_frame_state',
        url: window.location.href,
        type: frameType,
        unfinishedJobs: unfinishedJobsCount,
        finished: isTaskFinished
      }, '*');
    } catch(e) {}
  }

  if (hasCards) {
    processCardsSequential();
  }

  // 1. 音视频进度及完成信号上报
  const mediaElements = Array.from(document.querySelectorAll('video, audio'));
  if (mediaElements.length > 0) {
    let maxProg = 0;
    let anyPlaying = false;
    let allEnded = true;
    mediaElements.forEach(m => {
      const prog = Math.round((m.currentTime / m.duration) * 100) || 0;
      if (prog > maxProg) maxProg = prog;
      if (!m.paused && !m.ended) anyPlaying = true;
      if (!m.ended) allEnded = false;
    });
    
    try {
      window.top.postMessage({
        action: 'report_progress',
        type: 'video',
        status: allEnded ? '已完成' : (anyPlaying ? '播放中' : '已暂停'),
        progress: maxProg
      }, '*');
    } catch(e) {}

    if (allEnded && !window.mediaCompletedReported) {
      window.mediaCompletedReported = true;
      try {
        window.top.postMessage({ action: 'media_completed', url: window.location.href }, '*');
      } catch(e) {}
    }
  }

  // 2. 文档进度上报与滚动到底检测（适配自适应滚动元素，增加加载校验和阅读倒计时）
  if (hasDoc) {
    if (!isDocLoaded()) {
      if (!window.docLoadStartTime) {
        window.docLoadStartTime = Date.now();
      }
      const loadDuration = (Date.now() - window.docLoadStartTime) / 1000;
      if (loadDuration > 15 && !window.docLoadWarningLogged) {
        window.docLoadWarningLogged = true;
        logToScreen('[系统] ⚠️ 文档资源载入较慢，可能存在网络延迟，持续等待中...');
      }
      try {
        window.top.postMessage({
          action: 'report_progress',
          type: 'doc',
          status: '加载中',
          progress: 0
        }, '*');
      } catch(e) {}
    } else {
      window.docLoadWarningLogged = false;
      window.docLoadStartTime = null;
      const scrollEl = getDocScrollElement();
      let prog = 0;
      let finished = false;
      
      if (scrollEl) {
        const scrollHeight = scrollEl.scrollHeight;
        const clientHeight = scrollEl.clientHeight || window.innerHeight;
        const scrollTop = scrollEl.scrollTop;
        const maxScroll = scrollHeight - clientHeight;
        
        if (maxScroll <= 0) {
          prog = 100;
          finished = true;
        } else {
          prog = Math.min(100, Math.round((scrollTop / maxScroll) * 100)) || 0;
          finished = (scrollTop + clientHeight) >= (scrollHeight - 120);
        }
      }
      
      if (finished) {
        if (!window.docReadStartTime) {
          window.docReadStartTime = Date.now();
        }
        const readDuration = (Date.now() - window.docReadStartTime) / 1000;
        if (readDuration >= 6) {
          window.docReadFinished = true; // 标明本帧文档阅读已绝对完成
          try {
            window.top.postMessage({
              action: 'report_progress',
              type: 'doc',
              status: '已完成',
              progress: 100
            }, '*');
            window.top.postMessage({ action: 'doc_completed', url: window.location.href }, '*');
          } catch(e) {}
        } else {
          try {
            window.top.postMessage({
              action: 'report_progress',
              type: 'doc',
              status: '阅读中 (即将完成)',
              progress: prog
            }, '*');
          } catch(e) {}
        }
      } else {
        window.docReadStartTime = null; // 重置
        try {
          window.top.postMessage({
            action: 'report_progress',
            type: 'doc',
            status: '阅读中',
            progress: prog
          }, '*');
        } catch(e) {}
      }
    }
  }

  // 3. 执行本地卡片测验/讨论状态完成上报与自动触发
  if (document.querySelectorAll('.TiMu').length > 0) {
    runQuizAutomation();
    if (!isQuizEditable() && !window.quizCompletedReported) {
      window.quizCompletedReported = true;
      try {
        window.top.postMessage({ action: 'quiz_completed', url: window.location.href }, '*');
      } catch(e) {}
    }
  }
  
  if (findDiscussionEditor() !== null) {
    runDiscussionAutomation();
    const textarea = findDiscussionEditor();
    if (textarea && (textarea.disabled || textarea.getAttribute('contenteditable') === 'false') && !window.discussionCompletedReported) {
      window.discussionCompletedReported = true;
      try {
        window.top.postMessage({ action: 'discussion_completed', url: window.location.href }, '*');
      } catch(e) {}
    }
  }
}, 1500);

// --- 音视频和文档底层自动执行 (各 frame 循环运行) ---
setInterval(() => {
  if (!isAutoPilotActive) return;

  if (preCheckCompleted && !hasAnyUnfinishedJob()) {
    return; 
  }

  const currentSpeed = parseFloat(mySettings.mediaSpeed || '1.5');
  
  // 1. 自动播放音视频并强力写入倍速值，触发 Main World 劫持层注入
  document.querySelectorAll('video, audio').forEach(media => {
    if (media.paused && !media.ended) {
      media.muted = true;
      media.play().catch(() => {});
    }
    // 触发 setter 以应用加速值
    media.playbackRate = currentSpeed;
  });

  // 2. 自动应对音视频防作弊弹出题
  const popups = document.querySelectorAll('.ext-answer, .videoquiz, .ans-videoquiz, .vjs-ext-dialog');
  popups.forEach(popup => {
    if (window.getComputedStyle(popup).display !== 'none') {
      const option = popup.querySelector('input[type="radio"], input[type="checkbox"]');
      const submit = popup.querySelector('.submit, .btn, .ans-videoquiz-submit');
      if (option && !option.checked) {
        option.click();
        logToScreen('[媒体] 🎯 自动解答音视频弹窗检测题');
      }
      if (submit) {
        setTimeout(() => submit.click(), 500);
      }
    }
  });

  // 3. 自动阅读文档（自适应滚动容器，触底自动停止防止平台重置弹回）
  const hasDoc = detectDocPresence();
  if (hasDoc && isDocLoaded()) {
    const scrollEl = getDocScrollElement();
    if (scrollEl) {
      const scrollHeight = scrollEl.scrollHeight;
      const clientHeight = scrollEl.clientHeight || window.innerHeight;
      const scrollTop = scrollEl.scrollTop;
      const isAtBottom = (scrollTop + clientHeight) >= (scrollHeight - 120);

      if (!isAtBottom) {
        if (scrollEl !== document.documentElement && scrollEl !== document.body && scrollEl !== document.scrollingElement) {
          scrollEl.scrollTop += 480; // 大幅增加滚动速度，由 260 改为 480
        } else {
          window.scrollBy(0, 480); // 大幅增加滚动速度，由 260 改为 480
        }
      }
    }
  }

  // 4. 自动点击进入附件/PPT/其它文档详情视图
  const docEntryBtns = Array.from(document.querySelectorAll('a, button, input, .btn, [class*="btn"], [class*="read"], [class*="attach"]')).filter(el => {
    const text = (el.innerText || '').trim();
    return text === '点击阅读' || text === '开始阅读' || text === '查看附件' || text === '阅读附件' || text === '预览';
  });
  docEntryBtns.forEach(btn => {
    const rect = btn.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && window.getComputedStyle(btn).display !== 'none' && !btn.hasAttribute('cx-clicked')) {
      btn.setAttribute('cx-clicked', 'true');
      logToScreen('[文档] 🔍 发现附件，自动展开进入阅读');
      simulateClick(btn);
    }
  });
}, 1000); // 间隔由 2000ms 缩短为 1000ms，使得滚动翻阅动作提速一倍

// --- 主框架状态汇总与跳转控制 (仅主框架有效) ---
function checkChapterNavigation() {
  if (!isAutoPilotActive || isTransitioning) return;
  
  // 清理陈旧上报帧（5秒内未上报的帧，表明该 iframe 已经销毁或刷新过）
  const now = Date.now();
  for (const url in activeFrames) {
    if (now - activeFrames[url].lastReportTime > 5000) {
      delete activeFrames[url];
    }
  }
  
  const frameList = Object.values(activeFrames);
  let allFinished = true;
  let totalUnfinished = 0;
  
  frameList.forEach(f => {
    if (!f.finished) {
      allFinished = false;
      totalUnfinished += f.unfinishedJobs;
    }
  });

  const cardsDone = cardsCompleted || (frameList.length > 0 && allFinished);

  if (cardsDone) {
    // 1. 检查目录颜色标识 (一、看章节目录的“颜色标识”)
    const catalogCompleted = checkChapterCatalogCompleted();
    if (catalogCompleted === false) {
      if (!catalogWaitingStartTime) {
        catalogWaitingStartTime = Date.now();
        logToScreen('[系统] ⏳ 卡片任务就绪，但左侧目录仍为“未完成”状态，等待平台同步更新目录标签...');
      }
      
      const waitTime = (Date.now() - catalogWaitingStartTime) / 1000;
      if (waitTime < 15) {
        return; // 继续等待，不跳转
      } else {
        logToScreen('[系统] ⚠️ 目录状态同步超时 (已等待 15 秒)，执行强制跳转下一节...');
      }
    }
    
    // 执行跳转
    catalogWaitingStartTime = null; // 重置
    isTransitioning = true;
    logToScreen('[系统] ✅ 检测到所有任务已完成！准备切换下一章...');
    broadcastToAllFrames({ action: 'finish_and_next_chapter' });
    setTimeout(() => { 
      isTransitioning = false; 
      cardsCompleted = false; // 重置状态
    }, 5000); // 5秒防抖锁定
  } else {
    catalogWaitingStartTime = null; // 任务未全部完成时重置等待计时
  }
}

let textScrollFinished = false;

if (isMainFrame) {
  setInterval(() => {
    if (!isAutoPilotActive || isTransitioning) return;
    
    // 等待 3 秒以保证子 iframe 充分上报状态，若无任何活跃帧则进入纯文字阅读
    if (Date.now() - pageLoadTime < 3000) return;
    if (Object.keys(activeFrames).length > 0) return; 
    
    const scrollHeight = document.documentElement.scrollHeight;
    const clientHeight = window.innerHeight;
    const scrollTop = window.scrollY || document.documentElement.scrollTop;
    
    if (scrollHeight - clientHeight > 80 && scrollTop + clientHeight < scrollHeight - 60) {
      window.scrollBy({ top: 380 + Math.random() * 150, behavior: 'smooth' }); // 单次滚动距离由 ~200px 增大至 ~450px
      const percent = Math.round((scrollTop + clientHeight) / scrollHeight * 100);
      logToScreen(`[阅读] 📄 发现纯文字章节，正在模拟真人阅读... (已读 ${percent}%)`);
    } else {
      if (!textScrollFinished) {
        textScrollFinished = true;
        
        // 1. 检查目录颜色标识 (一、看章节目录的“颜色标识”)
        const catalogCompleted = checkChapterCatalogCompleted();
        if (catalogCompleted === false) {
          if (!catalogWaitingStartTime) {
            catalogWaitingStartTime = Date.now();
            logToScreen('[系统] ⏳ 模拟阅读已到底，但左侧目录仍为“未完成”状态，等待平台同步目录状态...');
          }
          
          const waitTime = (Date.now() - catalogWaitingStartTime) / 1000;
          if (waitTime < 15) {
            textScrollFinished = false; // 允许在下次循环中重新评估
            return; // 继续等待，不跳转
          } else {
            logToScreen('[系统] ⚠️ 目录状态同步超时 (已等待 15 秒)，执行强制跳转下一节...');
          }
        }

        catalogWaitingStartTime = null; // 重置
        logToScreen('[阅读] 🎉 模拟阅读完成，准备跳转下一节...');
        setTimeout(() => {
          isTransitioning = true;
          broadcastToAllFrames({ action: 'finish_and_next_chapter' });
          setTimeout(() => { 
            isTransitioning = false; 
            textScrollFinished = false; 
          }, 5000); // 5s transition lock
        }, 2000);
      }
    }
  }, 700); // 检测滚动间隔由 1200ms 缩短为 700ms，翻阅速度提升近一倍
}

// --- 跨域消息监听 ---
window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  
  if (data.action === 'ai_log') {
    if (isMainFrame) logToScreen(data.message);
  } else if (data.action === 'report_frame_state') {
    if (isMainFrame) {
      activeFrames[data.url] = {
        type: data.type,
        unfinishedJobs: data.unfinishedJobs,
        finished: data.finished === true,
        lastReportTime: Date.now()
      };
      checkChapterNavigation();
    }
  } else if (data.action === 'report_progress') {
    if (isMainFrame) {
      if (data.type === 'video') {
        globalVideoState = { detected: true, status: data.status, progress: data.progress };
      } else if (data.type === 'doc') {
        globalDocState = { detected: true, status: data.status, progress: data.progress };
      }
    }
  } else if (data.action === 'cards_completed') {
    if (isMainFrame) {
      cardsCompleted = true;
      checkChapterNavigation();
    }
  } else if (data.action === 'doc_completed') {
    if (isMainFrame) {
      docCompleted = true;
      broadcastToAllFrames({ action: 'doc_completed', url: data.url });
      checkChapterNavigation();
    } else {
      if (data.url) {
        completedTasks[data.url] = true;
      }
      const hasCards = document.querySelectorAll('.ans-attach-ct').length > 0;
      if (hasCards) {
        tryCloseDocumentModal(); // 仅在包含卡片的中央内容页面关闭弹窗附件
      }
    }
  } else if (data.action === 'media_completed' || data.action === 'quiz_completed' || data.action === 'discussion_completed') {
    if (isMainFrame) {
      broadcastToAllFrames(data);
    } else {
      completedTasks[data.url] = true;
    }
  } else if (data.action === 'tab_switched') {
    if (isMainFrame) {
      logToScreen('[系统] 🔄 成功切换页签，等待新任务载入...');
      if (window.nextChapterTimeout) {
        clearTimeout(window.nextChapterTimeout);
        window.nextChapterTimeout = null;
      }
      isTransitioning = false;
      cardsCompleted = false;
      preCheckCompleted = false; 
    }
  } else if (data.action === 'finish_and_next_chapter') {
    // 1. 优先寻找并点击页面底部的“下一节”跳转按钮（在包含该按钮的任何 frame 中执行）
    const bottomBtn = findBottomNextButton();
    if (bottomBtn) {
      logToScreen(`[系统] ⏭ 发现下一节按钮，正在执行点击跳转: ${bottomBtn.innerText.trim()}`);
      simulateClick(bottomBtn);
      return;
    }

    // 2. 尝试在当前 frame 中切换多页签 (tabs)
    const nextTab = findNextTab();
    if (nextTab) {
      logToScreen('[系统] 🔄 发现多页签，正在切换到下一个页签...');
      simulateClick(nextTab);
      window.top.postMessage({ action: 'tab_switched' }, '*');
      return;
    }

    // 3. 尝试通过目录切换（在包含目录树的任何 frame 中执行）
    if (clickNextCatalogItem()) {
      return;
    }

    // 4. 兜底底层脚本跳转（仅在主框架或含有 getnext 方法的窗口执行）
    if (isMainFrame || typeof getnext === 'function' || typeof getnext_v2 === 'function') {
      logToScreen('[系统] ⏭ 注入底层脚本 (getnext) 强制跳转...');
      const injectScript = document.createElement('script');
      injectScript.textContent = `
        try { if(typeof getnext === 'function') getnext(); } catch(e) {}
        try { if(typeof getnext_v2 === 'function') getnext_v2(); } catch(e) {}
        try { if(typeof next === 'function') next(); } catch(e) {}
        setTimeout(function(){
           let nextBtn = document.querySelector('.prev_next.next, .jb_btn, #nextBtn, .orientationright, a.next, #next, .nextChapter, .nextSection, a[title="下一节"], a[title="下一章"]');
           if(nextBtn) nextBtn.click();
        }, 500);
      `;
      (document.head || document.documentElement).appendChild(injectScript);
      injectScript.remove();
    }
  }
});

// --- 初始化面板 ---
if (isMainFrame) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPanel);
  } else {
    initPanel();
  }
}

// 定时检测并跳过未完成确认弹窗 (各 frame 均独立运行以捕获局部 iframe 内的 Layui 弹窗)
setInterval(() => {
  if (!isAutoPilotActive) return;
  handleUnfinishedConfirmDialog();
}, 1000);
