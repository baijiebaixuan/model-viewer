import { ModelViewer } from './viewer.js';

// ---- DOM 引用 ----
const viewport = document.getElementById('viewport');
const btnReset = document.getElementById('btn-reset');
const btnFullscreen = document.getElementById('btn-fullscreen');
const modelTitle = document.getElementById('model-title');
const infoBar = document.getElementById('info-bar');
const statMeshes = document.getElementById('stat-meshes');
const statTriangles = document.getElementById('stat-triangles');
const toast = document.getElementById('toast');
const emptyState = document.getElementById('empty-state');
const loadingState = document.getElementById('loading-state');
const loadingBar = document.getElementById('loading-bar');
const loadingText = document.getElementById('loading-text');
const errorState = document.getElementById('error-state');
const errorText = document.getElementById('error-text');

// ---- 配置 ----
// 资产编号到模型路径的映射。编号不带扩展名时，自动探测以下格式。
// 如需自定义（改名、换目录），在 MODEL_MAP 中覆盖即可。
const MODEL_DIR = 'models/';
const PROBE_EXTS = ['glb', 'gltf', '3mf', 'stl', 'step', 'stp', 'ply', 'obj'];
const MODEL_MAP = {
  // 'A001': 'models/custom-name.glb',
};

/** 各格式的解析阶段提示 */
const STAGE_TEXT = {
  engine: '正在加载 CAD 解析引擎（首次需下载约 7.6MB）…',
  parse: '正在解析模型数据…',
};

// ---- 初始化引擎 ----
const viewer = new ModelViewer(viewport);

function setState(state) {
  emptyState.hidden = state !== 'empty';
  loadingState.hidden = state !== 'loading';
  errorState.hidden = state !== 'error';
  infoBar.hidden = state !== 'model';
}

function showToast(message, type = 'info') {
  toast.textContent = message;
  toast.className = `toast show ${type}`;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.className = 'toast';
  }, 2600);
}

/**
 * 根据资产编号解析模型路径。
 * 编号自带扩展名时直接使用；否则按 PROBE_EXTS 顺序探测实际存在的文件。
 * 返回 { url, found }，found 为 false 时 url 为默认猜测（用于错误提示）。
 */
async function resolveModelPath(id) {
  if (MODEL_MAP[id]) return { url: MODEL_MAP[id], found: true };
  const hasExt = /\.(glb|gltf|3mf|stl|ply|obj|step|stp|igs|iges)$/i.test(id);
  if (hasExt) return { url: MODEL_DIR + id, found: true };

  for (const ext of PROBE_EXTS) {
    const candidate = MODEL_DIR + id + '.' + ext;
    try {
      const resp = await fetch(candidate, { method: 'HEAD' });
      if (resp.ok) return { url: candidate, found: true };
    } catch (e) {
      // 请求失败则继续探测下一个格式
    }
  }
  return { url: MODEL_DIR + id + '.glb', found: false };
}

/** 加载成功后的收尾 */
function onModelReady(title) {
  setState('model');
  modelTitle.textContent = title;
  const stats = viewer.getStats();
  statMeshes.textContent = stats.meshes;
  statTriangles.textContent = stats.triangles.toLocaleString('zh-CN');
}

/** 按资产编号加载模型（自动探测扩展名） */
async function loadById(id) {
  setState('loading');
  loadingBar.style.width = '0';
  loadingText.textContent = '正在加载模型…';
  const { url, found } = await resolveModelPath(id);
  if (!found) {
    setState('error');
    errorText.textContent = `未找到资产 ${id} 对应的模型。支持格式：GLB、GLTF、3MF、STL、STEP/STP、PLY、OBJ。`;
    return;
  }
  viewer.loadFromURL(url, {
    onProgress: (ratio) => {
      loadingBar.style.width = `${Math.round(ratio * 100)}%`;
    },
    onStatus: (stage) => {
      loadingText.textContent = STAGE_TEXT[stage] || '正在加载模型…';
    },
    onLoad: () => onModelReady(id),
    onError: (err) => {
      setState('error');
      errorText.textContent =
        `资产 ${id} 的模型文件加载失败（${url}）。` + (err && err.message ? ` ${err.message}` : '');
    },
  });
}

/** 按直接路径加载模型 */
function loadByPath(url) {
  setState('loading');
  loadingBar.style.width = '0';
  loadingText.textContent = '正在加载模型…';
  viewer.loadFromURL(url, {
    onProgress: (ratio) => {
      loadingBar.style.width = `${Math.round(ratio * 100)}%`;
    },
    onStatus: (stage) => {
      loadingText.textContent = STAGE_TEXT[stage] || '正在加载模型…';
    },
    onLoad: () => onModelReady(url.split('/').pop()),
    onError: (err) => {
      setState('error');
      errorText.textContent =
        `模型文件加载失败（${url}）。` + (err && err.message ? ` ${err.message}` : '');
    },
  });
}

// ---- 工具栏事件 ----
btnReset.addEventListener('click', () => {
  viewer.resetView();
  showToast('视角已重置');
});

btnFullscreen.addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.();
  } else {
    document.exitFullscreen?.();
  }
});

// ---- 启动：读取访问参数 ----
// ?id=A001  → models/A001.glb（推荐，二维码用这个）
// ?model=models/xxx.glb → 直接指定路径
const params = new URLSearchParams(location.search);
const assetId = params.get('id');
const modelPath = params.get('model');

if (assetId) {
  loadById(assetId);
} else if (modelPath) {
  loadByPath(modelPath);
} else {
  setState('empty');
}

window.addEventListener('beforeunload', () => viewer.dispose());
