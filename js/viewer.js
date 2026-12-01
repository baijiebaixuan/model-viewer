import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFMaterialsPbrSpecularGlossinessExtension } from './pbrSpecularGlossiness.js';

/**
 * 3D 模型查看器核心引擎。
 * 负责场景、相机、渲染器、光照、交互控制、渲染循环，
 * 以及 GLB/GLTF 模型的加载、居中缩放、动画与显示模式切换。
 */
export class ModelViewer {
  constructor(container, options = {}) {
    this.container = container;
    this._disposed = false;

    // ---- 场景 ----
    this.scene = new THREE.Scene();
    // 稍亮的背景，避免纯黑带来的压迫感
    this.scene.background = new THREE.Color(0x2c2c35);

    // ---- 相机 ----
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
    this.camera.position.set(3, 2, 4);

    // ---- 渲染器 ----
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // 不做色调映射，保证模型颜色还原准确、不偏暗
    this.renderer.domElement.className = 'viewer-canvas';
    this.container.appendChild(this.renderer.domElement);

    // ---- 均匀柔和的光照 ----
    // 策略：环境光托住暗部 + 半球光提供自然的上下渐变 + 低强度方向光制造轻微立体感。
    // 各光源强度经过配比，使最亮面与最暗面差异较小，避免过曝或死黑。
    const ambient = new THREE.AmbientLight(0xffffff, 1.6);
    this.scene.add(ambient);

    const hemi = new THREE.HemisphereLight(0xffffff, 0x9aa0ac, 1.3);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 0.55);
    key.position.set(4, 7, 5);
    this.scene.add(key);

    const fill = new THREE.DirectionalLight(0xffffff, 0.3);
    fill.position.set(-5, 3, -4);
    this.scene.add(fill);

    // ---- 地面网格 ----
    this.grid = new THREE.GridHelper(20, 20, 0x6a6a78, 0x383842);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.6;
    this.scene.add(this.grid);

    // ---- 交互控制 ----
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 0.2;
    this.controls.maxDistance = 100;

    // ---- 加载器 ----
    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath('./vendor/three/addons/libs/draco/');
    this.gltfLoader = new GLTFLoader();
    this.gltfLoader.setDRACOLoader(this.dracoLoader);
    // 兼容旧版 KHR_materials_pbrSpecularGlossiness 扩展，恢复这类模型的贴图颜色
    this.gltfLoader.register((parser) => new GLTFMaterialsPbrSpecularGlossinessExtension(parser));
    this.stlLoader = new STLLoader();
    this.threeMFLoader = new ThreeMFLoader();
    this.plyLoader = new PLYLoader();
    this.objLoader = new OBJLoader();

    // 无颜色格式（STL/OBJ）使用的默认材质：
    // 零金属度 + 高粗糙度，只产生柔和漫反射，不会出现刺眼高光
    this.defaultMaterial = new THREE.MeshStandardMaterial({
      color: 0xb8c4d4,
      metalness: 0.0,
      roughness: 1.0,
      side: THREE.DoubleSide,
    });

    // ---- 动画 ----
    this.mixer = null;
    this.animations = [];
    this.currentAction = null;
    this.clock = new THREE.Clock();

    // ---- 模型 ----
    this.model = null;

    // ---- 尺寸自适应 ----
    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(container);
    this.resize();

    // ---- 渲染循环 ----
    this._animate();
  }

  /** 根据容器尺寸更新相机与渲染器 */
  resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  _animate() {
    if (this._disposed) return;
    this._raf = requestAnimationFrame(() => this._animate());
    const delta = this.clock.getDelta();
    if (this.mixer) this.mixer.update(delta);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  /** 支持的格式清单（供 UI 提示与校验用） */
  static get SUPPORTED_EXTENSIONS() {
    return ['glb', 'gltf', '3mf', 'stl', 'ply', 'obj'];
  }

  /** 从文件名或 URL 中提取小写扩展名 */
  _extOf(name) {
    const clean = name.split('?')[0].split('#')[0];
    const dot = clean.lastIndexOf('.');
    return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : '';
  }

  /**
   * 按扩展名把已加载的原始数据转换成 Object3D。
   * 各 loader 的返回结构不同，这里统一包装成 { object, animations }。
   */
  _parseByExt(ext, data) {
    switch (ext) {
      case 'glb':
      case 'gltf':
        // GLTFLoader 已直接返回 { scene, animations }
        return { object: data.scene, animations: data.animations || [] };

      case '3mf':
        // ThreeMFLoader 返回 Group，颜色来自 baseMaterials/displaycolor
        return { object: data, animations: [] };

      case 'stl': {
        // STL 标准无颜色，套用默认材质；几何体包装成 Mesh
        const geometry = data;
        if (!geometry.attributes.normal) geometry.computeVertexNormals();
        const mesh = new THREE.Mesh(geometry, this.defaultMaterial.clone());
        const group = new THREE.Group();
        group.add(mesh);
        return { object: group, animations: [] };
      }

      case 'ply': {
        // PLYLoader 返回 BufferGeometry，可能带顶点色
        const geometry = data;
        if (!geometry.attributes.normal) geometry.computeVertexNormals();
        const material = geometry.attributes.color
          ? new THREE.MeshStandardMaterial({
              vertexColors: true,
              metalness: 0.0,
              roughness: 1.0,
              side: THREE.DoubleSide,
            })
          : this.defaultMaterial.clone();
        const mesh = new THREE.Mesh(geometry, material);
        const group = new THREE.Group();
        group.add(mesh);
        return { object: group, animations: [] };
      }

      case 'obj': {
        // OBJLoader 返回 Group；OBJ 标准无顶点色，套用默认材质
        const group = data;
        group.traverse((child) => {
          if (child.isMesh) child.material = this.defaultMaterial.clone();
        });
        return { object: group, animations: [] };
      }

      default:
        throw new Error(`不支持的格式: ${ext}`);
    }
  }

  /** 根据扩展名取得对应 loader 实例 */
  _loaderFor(ext) {
    switch (ext) {
      case 'glb':
      case 'gltf': return this.gltfLoader;
      case '3mf': return this.threeMFLoader;
      case 'stl': return this.stlLoader;
      case 'ply': return this.plyLoader;
      case 'obj': return this.objLoader;
      default: throw new Error(`不支持的格式: ${ext}`);
    }
  }

  /**
   * 从 URL 加载模型（二维码指向仓库内资产）。
   * 格式由扩展名自动判定。
   * @param {string} url
   * @param {object} [callbacks] { onProgress, onLoad, onError }
   */
  loadFromURL(url, callbacks = {}) {
    const { onProgress, onLoad, onError } = callbacks;
    const ext = this._extOf(url);
    if (!ModelViewer.SUPPORTED_EXTENSIONS.includes(ext)) {
      if (onError) onError(new Error(`不支持的格式: ${ext}`));
      return;
    }
    const loader = this._loaderFor(ext);
    loader.load(
      url,
      (data) => {
        const parsed = this._parseByExt(ext, data);
        this._onLoaded(parsed.object, parsed.animations);
        if (onLoad) onLoad();
      },
      (event) => {
        if (onProgress && event.total) onProgress(event.loaded / event.total);
      },
      (err) => {
        if (onError) onError(err);
        else console.error('[ModelViewer] 模型加载失败:', err);
      }
    );
  }

  /**
   * 从本地文件加载模型（Windows 3D 查看器式「打开文件」）。
   * 格式由文件扩展名自动判定。
   * @param {File} file
   * @param {object} [callbacks] { onLoad, onError }
   */
  loadFromFile(file, callbacks = {}) {
    const { onLoad, onError } = callbacks;
    const ext = this._extOf(file.name);
    if (!ModelViewer.SUPPORTED_EXTENSIONS.includes(ext)) {
      if (onError) onError(new Error(`不支持的格式: ${ext}`));
      return;
    }
    // GLTF 外链贴图需要真实路径，本地单文件仅 GLB 可完整支持
    const url = URL.createObjectURL(file);
    const loader = this._loaderFor(ext);
    loader.load(
      url,
      (data) => {
        const parsed = this._parseByExt(ext, data);
        this._onLoaded(parsed.object, parsed.animations);
        URL.revokeObjectURL(url);
        if (onLoad) onLoad();
      },
      undefined,
      (err) => {
        URL.revokeObjectURL(url);
        if (onError) onError(err);
        else console.error('[ModelViewer] 模型加载失败:', err);
      }
    );
  }

  /**
   * 把模型材质规范化为统一的受光材质：保留颜色、贴图、顶点色与透明度，
   * 但强制零金属度、满粗糙度，使各表面只产生柔和漫反射，
   * 避免原 PBR 材质因金属度/高光造成的局部过曝或过暗。
   */
  _normalizeMaterials(object) {
    object.traverse((child) => {
      if (!child.isMesh) return;
      const sources = Array.isArray(child.material) ? child.material : [child.material];
      const converted = sources.map((src) => {
        if (!src) return this.defaultMaterial.clone();
        const normalized = new THREE.MeshStandardMaterial({
          color: src.color ? src.color.clone() : new THREE.Color(0xffffff),
          map: src.map || null,
          vertexColors: !!src.vertexColors,
          transparent: !!src.transparent,
          opacity: src.opacity != null ? src.opacity : 1,
          alphaTest: src.alphaTest || 0,
          side: src.side != null ? src.side : THREE.FrontSide,
          metalness: 0.0,
          roughness: 1.0,
        });
        // 不在此处 dispose 原材质：其贴图引用会被新材质继续使用，
        // 过早释放可能导致贴图丢失。原材质随模型生命周期结束时统一清理。
        return normalized;
      });
      child.material = Array.isArray(child.material) ? converted : converted[0];
    });
  }

  /** 模型加载完成后的统一处理 */
  _onLoaded(object, animations = []) {
    this.clearModel();
    this._normalizeMaterials(object);
    this.model = object;
    this.scene.add(this.model);

    // 动画片段
    this.animations = animations;
    if (this.animations.length > 0) {
      this.mixer = new THREE.AnimationMixer(this.model);
      this.currentAction = this.mixer.clipAction(this.animations[0]);
      this.currentAction.play();
    }

    this.fitToView();
  }

  /**
   * 将模型底部对齐地面、水平居中，并按统一尺度缩放，随后调整相机。
   * 这是查看器的关键体验：任何模型载入后都自动以合适大小呈现。
   */
  fitToView() {
    if (!this.model) return;

    // 先复位变换，保证每次取景都从原始状态计算（重复调用不会累积偏移）
    this.model.position.set(0, 0, 0);
    this.model.scale.set(1, 1, 1);

    const box = new THREE.Box3().setFromObject(this.model);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());

    // 先缩放：最长边统一到 2 个单位
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    const scale = 2 / maxDim;
    this.model.scale.setScalar(scale);

    // 再平移：平移量必须按缩放后的比例计算，否则中心会偏移。
    // 缩放绕模型原点进行，几何中心从 center 变成 center*scale。
    this.model.position.set(
      -center.x * scale,
      -box.min.y * scale,
      -center.z * scale
    );

    // 相机取景：用缩放后的包围球计算距离，避免细长模型显示过小。
    // 注意 box 是缩放前的，必须重新取，否则半径是原始尺寸。
    const scaledBox = new THREE.Box3().setFromObject(this.model);
    const sphere = scaledBox.getBoundingSphere(new THREE.Sphere());
    const vFov = (this.camera.fov * Math.PI) / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.camera.aspect);
    const minFov = Math.min(vFov, hFov);
    const dist = (sphere.radius / Math.sin(minFov / 2)) * 0.85;

    // 智能视角：若某维度明显最短，从该方向观看以展示最大面；
    // 否则用标准斜俯视。避免正对细长模型的长轴导致显示过小。
    let dir;
    if (size.x < maxDim * 0.5) {
      dir = new THREE.Vector3(1, 0.35, 0.35);
    } else if (size.y < maxDim * 0.5) {
      dir = new THREE.Vector3(0.35, 1, 0.35);
    } else if (size.z < maxDim * 0.5) {
      dir = new THREE.Vector3(0.35, 0.35, 1);
    } else {
      dir = new THREE.Vector3(1, 0.8, 1);
    }
    dir.normalize();

    this.camera.position.copy(sphere.center).add(dir.multiplyScalar(dist));
    this.controls.target.copy(sphere.center);
    this.controls.update();
  }

  /** 重置视角（重新取景，不改变模型本身） */
  resetView() {
    this.fitToView();
  }

  /** 切换网格显示 */
  setGridVisible(visible) {
    this.grid.visible = visible;
  }

  /** 切换线框模式 */
  setWireframe(enabled) {
    if (!this.model) return;
    this.model.traverse((child) => {
      if (child.isMesh) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        mats.forEach((m) => {
          if (m && 'wireframe' in m) m.wireframe = enabled;
        });
      }
    });
  }

  /** 获取动画名称列表 */
  getAnimationNames() {
    return this.animations.map((clip, i) => clip.name || `动画 ${i + 1}`);
  }

  /** 切换当前播放的动画 */
  setAnimation(index) {
    if (!this.mixer || index < 0 || index >= this.animations.length) return;
    const action = this.mixer.clipAction(this.animations[index]);
    if (this.currentAction === action) return;
    if (this.currentAction) this.currentAction.fadeOut(0.3);
    action.reset().fadeIn(0.3).play();
    this.currentAction = action;
  }

  /** 暂停 / 恢复动画 */
  setAnimationPlaying(playing) {
    if (this.currentAction) this.currentAction.paused = !playing;
  }

  /** 统计模型信息 */
  getStats() {
    let triangles = 0;
    let meshes = 0;
    if (this.model) {
      this.model.traverse((child) => {
        if (child.isMesh && child.geometry) {
          meshes++;
          const g = child.geometry;
          const count = g.index
            ? g.index.count
            : g.attributes.position
              ? g.attributes.position.count
              : 0;
          triangles += count / 3;
        }
      });
    }
    return {
      triangles: Math.round(triangles),
      meshes,
      animations: this.animations.length,
    };
  }

  /** 清空当前模型并释放其 GPU 资源 */
  clearModel() {
    if (!this.model) return;
    this.scene.remove(this.model);
    this.model.traverse((child) => {
      if (child.isMesh) {
        if (child.geometry) child.geometry.dispose();
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        mats.forEach((m) => m && m.dispose && m.dispose());
      }
    });
    this.model = null;
    this.mixer = null;
    this.currentAction = null;
    this.animations = [];
  }

  /** 销毁引擎实例 */
  dispose() {
    this._disposed = true;
    cancelAnimationFrame(this._raf);
    this._resizeObserver.disconnect();
    this.clearModel();
    this.controls.dispose();
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
    this.dracoLoader.dispose();
  }
}
