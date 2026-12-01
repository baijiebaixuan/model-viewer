import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';

import { GLTFMaterialsPbrSpecularGlossinessExtension } from './pbrSpecularGlossiness.js';
import { parseSTL } from './formats/stl.js';
import { parse3MF } from './formats/threeMF.js';
import { parseSTEP } from './formats/step.js';

/** 全部支持的扩展名 */
const SUPPORTED = [
  'glb', 'gltf',
  '3mf',
  'stl',
  'ply',
  'obj',
  'step', 'stp',
  'igs', 'iges',
];

/** 需要先拿到 ArrayBuffer 再自行解析的格式 */
const BINARY_FORMATS = new Set(['3mf', 'stl', 'ply', 'step', 'stp', 'igs', 'iges']);

/**
 * 3D 模型查看器核心引擎。
 * 负责场景、相机、渲染器、光照、交互控制、渲染循环，
 * 以及多格式模型的加载、居中缩放、动画与显示模式切换。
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
    // 用户一旦手动缩放/平移，就不再因视口尺寸变化而自动重新取景
    this._userInteracted = false;
    this.controls.addEventListener('start', () => {
      this._userInteracted = true;
    });

    // ---- glTF 加载器（含新旧扩展支持）----
    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath('./vendor/three/addons/libs/draco/');

    // KTX2（KHR_texture_basisu）：新版导出工具常用的压缩贴图
    this.ktx2Loader = new KTX2Loader();
    this.ktx2Loader.setTranscoderPath('./vendor/three/addons/libs/basis/');
    this.ktx2Loader.detectSupport(this.renderer);

    this.gltfLoader = new GLTFLoader();
    this.gltfLoader.setDRACOLoader(this.dracoLoader);
    this.gltfLoader.setKTX2Loader(this.ktx2Loader);
    // EXT_meshopt_compression：去重压缩的几何体
    this.gltfLoader.setMeshoptDecoder(MeshoptDecoder);
    // 旧版 KHR_materials_pbrSpecularGlossiness 扩展，恢复这类模型的贴图颜色
    this.gltfLoader.register((parser) => new GLTFMaterialsPbrSpecularGlossinessExtension(parser));

    this.plyLoader = new PLYLoader();

    // 无颜色格式使用的默认材质：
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
    const aspect = w / h;
    const aspectChanged = Math.abs(aspect - this.camera.aspect) > 0.02;

    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);

    // 视口比例变了（手机旋转、地址栏收起、窗口缩放），
    // 之前按旧比例算出的相机距离会导致裁切或过小，需要重新取景。
    // 用户手动调过视角就不打扰他。
    if (aspectChanged && this.model && !this._userInteracted) {
      this.fitToView();
    }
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
    return SUPPORTED.slice();
  }

  /** 从文件名或 URL 中提取小写扩展名 */
  _extOf(name) {
    const clean = String(name).split('?')[0].split('#')[0];
    const dot = clean.lastIndexOf('.');
    return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : '';
  }

  // -------------------------------------------------------------------------
  // 加载
  // -------------------------------------------------------------------------

  /**
   * 从 URL 加载模型。格式按扩展名自动分派。
   * @param {string} url
   * @param {object} [callbacks] { onProgress, onLoad, onError, onStatus }
   */
  loadFromURL(url, callbacks = {}) {
    const ext = this._extOf(url);
    if (!SUPPORTED.includes(ext)) {
      this._fail(callbacks, new Error(`不支持的格式: .${ext}`));
      return;
    }

    if (ext === 'glb' || ext === 'gltf') {
      this._loadGLTF(url, callbacks);
      return;
    }
    if (ext === 'obj') {
      this._loadOBJ(url, callbacks);
      return;
    }
    this._loadBinary(url, ext, callbacks);
  }

  /**
   * 从本地 File 加载（「打开文件」场景）。
   * @param {File} file
   * @param {object} [callbacks] { onLoad, onError, onStatus }
   */
  loadFromFile(file, callbacks = {}) {
    const ext = this._extOf(file.name);
    if (!SUPPORTED.includes(ext)) {
      this._fail(callbacks, new Error(`不支持的格式: .${ext}`));
      return;
    }

    if (ext === 'glb' || ext === 'gltf' || ext === 'obj') {
      const url = URL.createObjectURL(file);
      const release = () => URL.revokeObjectURL(url);
      if (ext === 'obj') {
        this._loadOBJ(url, {
          ...callbacks,
          onLoad: () => {
            release();
            if (callbacks.onLoad) callbacks.onLoad();
          },
        });
      } else {
        this._loadGLTF(url, {
          ...callbacks,
          onLoad: () => {
            release();
            if (callbacks.onLoad) callbacks.onLoad();
          },
        });
      }
      return;
    }

    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = await this._parseBinary(ext, reader.result, callbacks);
        this._onLoaded(parsed.object, parsed.animations);
        if (callbacks.onLoad) callbacks.onLoad();
      } catch (err) {
        this._fail(callbacks, err);
      }
    };
    reader.onerror = () => this._fail(callbacks, new Error('文件读取失败'));
    reader.readAsArrayBuffer(file);
  }

  _fail(callbacks, err) {
    console.error('[ModelViewer]', err);
    if (callbacks.onError) callbacks.onError(err);
  }

  _status(callbacks, stage) {
    if (callbacks.onStatus) callbacks.onStatus(stage);
  }

  /** glTF / GLB（含动画、DRACO、KTX2、meshopt、旧版高光扩展） */
  _loadGLTF(url, callbacks) {
    this.gltfLoader.load(
      url,
      (gltf) => {
        this._onLoaded(gltf.scene, gltf.animations || []);
        if (callbacks.onLoad) callbacks.onLoad();
      },
      (event) => {
        if (callbacks.onProgress && event.lengthComputable && event.total) {
          callbacks.onProgress(event.loaded / event.total);
        }
      },
      (err) => this._fail(callbacks, err)
    );
  }

  /** OBJ（若同目录存在同名 .mtl 则一并加载，保留材质颜色） */
  _loadOBJ(url, callbacks) {
    const objLoader = new OBJLoader();
    const base = url.replace(/\.obj(\?.*)?$/i, '');
    const mtlUrl = base + '.mtl';

    const parse = () => {
      objLoader.load(
        url,
        (group) => {
          this._applyDefaultMaterialIfPlain(group);
          this._onLoaded(group, []);
          if (callbacks.onLoad) callbacks.onLoad();
        },
        (event) => {
          if (callbacks.onProgress && event.lengthComputable && event.total) {
            callbacks.onProgress(event.loaded / event.total);
          }
        },
        (err) => this._fail(callbacks, err)
      );
    };

    const mtlLoader = new MTLLoader();
    mtlLoader.load(
      mtlUrl,
      (materials) => {
        materials.preload();
        objLoader.setMaterials(materials);
        parse();
      },
      undefined,
      // 没有 .mtl 属于常态，静默回退
      () => parse()
    );
  }

  /** OBJ 未提供材质时，套用统一默认材质，避免默认白色显得突兀 */
  _applyDefaultMaterialIfPlain(group) {
    group.traverse((child) => {
      if (!child.isMesh) return;
      const material = child.material;
      if (!material) {
        child.material = this.defaultMaterial.clone();
        return;
      }
      const hasColor = material.map || (material.color && material.color.getHex() !== 0xffffff);
      if (!hasColor) child.material = this.defaultMaterial.clone();
    });
  }

  /** 二进制格式：先取 ArrayBuffer，再按格式解析 */
  _loadBinary(url, ext, callbacks) {
    const loader = new THREE.FileLoader();
    loader.setResponseType('arraybuffer');
    loader.load(
      url,
      async (buffer) => {
        try {
          const parsed = await this._parseBinary(ext, buffer, callbacks);
          this._onLoaded(parsed.object, parsed.animations);
          if (callbacks.onLoad) callbacks.onLoad();
        } catch (err) {
          this._fail(callbacks, err);
        }
      },
      (event) => {
        if (callbacks.onProgress && event.lengthComputable && event.total) {
          callbacks.onProgress(event.loaded / event.total);
        }
      },
      (err) => this._fail(callbacks, err)
    );
  }

  /**
   * 把 ArrayBuffer 解析成 Object3D。
   * @returns {Promise<{object: THREE.Object3D, animations: THREE.AnimationClip[]}>}
   */
  async _parseBinary(ext, buffer, callbacks = {}) {
    switch (ext) {
      case 'stl': {
        const geometry = parseSTL(buffer);
        const mesh = new THREE.Mesh(geometry, this.defaultMaterial.clone());
        const group = new THREE.Group();
        group.add(mesh);
        return { object: group, animations: [] };
      }

      case 'ply': {
        const geometry = this.plyLoader.parse(buffer);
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

      case '3mf': {
        this._status(callbacks, 'parse');
        return { object: parse3MF(buffer), animations: [] };
      }

      case 'step':
      case 'stp':
      case 'igs':
      case 'iges': {
        const object = await parseSTEP(buffer, ext, (stage) => {
          this._status(callbacks, stage === 'engine' ? 'engine' : 'parse');
        });
        return { object, animations: [] };
      }

      default:
        throw new Error(`不支持的格式: .${ext}`);
    }
  }

  // -------------------------------------------------------------------------
  // 后处理
  // -------------------------------------------------------------------------

  /**
   * 把模型材质规范化为统一的受光材质：保留颜色、贴图、顶点色、透明度与硬边着色，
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
          // 机械件、3MF 等硬表面需要保留硬边，否则会显得糊
          flatShading: !!src.flatShading,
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
    this._userInteracted = false;

    // 动画片段
    this.animations = animations;
    if (this.animations.length > 0) {
      this.mixer = new THREE.AnimationMixer(this.model);
      this.currentAction = this.mixer.clipAction(this.animations[0]);
      this.currentAction.play();
      // 先把动画求值到第 0 帧，再取景：
      // 蒙皮模型的绑定姿势和动画首帧可能差别很大，按首帧取景才不会裁切
      this.mixer.update(0);
    }

    this.fitToView();
  }

  /**
   * 计算模型在世界空间下的真实包围盒。
   *
   * 不能直接用 Box3.setFromObject：
   * 蒙皮网格（SkinnedMesh）的几何包围盒是「绑定姿势」的，而实际渲染时
   * 顶点会被骨骼矩阵变换。有些导出工具（尤其 Sketchfab 转出的模型）
   * 骨骼带放大系数，真实尺寸能达到几何包围盒的几十倍——
   * 按几何包围盒取景，结果就是模型被放大到只剩局部。
   *
   * 这里对蒙皮网格按当前骨骼姿态逐顶点重算，其余网格走几何包围盒（快）。
   */
  _computeWorldBounds(object) {
    object.updateMatrixWorld(true);

    const box = new THREE.Box3();
    const temp = new THREE.Box3();

    object.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;

      // 蒙皮网格：按骨骼姿态重算局部包围盒（three 内部会应用骨骼变换）
      if (child.isSkinnedMesh) {
        child.computeBoundingBox();
        if (child.boundingBox && !child.boundingBox.isEmpty()) {
          temp.copy(child.boundingBox).applyMatrix4(child.matrixWorld);
          box.union(temp);
          return;
        }
      }

      const geometry = child.geometry;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      if (geometry.boundingBox && !geometry.boundingBox.isEmpty()) {
        temp.copy(geometry.boundingBox).applyMatrix4(child.matrixWorld);
        box.union(temp);
      }
    });

    // 兜底：极少数对象没有可用包围盒（如纯点云），退回官方实现
    if (box.isEmpty()) box.setFromObject(object);
    return box;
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

    // 用「含骨骼形变」的真实包围盒，蒙皮模型才不会算小
    const box = this._computeWorldBounds(this.model);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());

    // 此刻模型仍是「原始尺度、未平移」状态，先采集真实顶点，
    // 稍后用同样的缩放/平移换算过去，避免坐标系错位
    const samples = this._collectWorldSamples(this.model);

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

    // 缩放后包围盒可直接由原盒线性换算（均匀缩放 + 平移），无需重算顶点，
    // 否则蒙皮网格要再遍历一遍全部顶点，白白多花几百毫秒。
    const offset = this.model.position.clone();
    const scaledBox = new THREE.Box3(
      box.min.clone().multiplyScalar(scale).add(offset),
      box.max.clone().multiplyScalar(scale).add(offset)
    );

    // 采样点同步换算到缩放后的坐标系
    for (let i = 0; i < samples.length; i++) {
      samples[i].multiplyScalar(scale).add(offset);
    }

    // 相机取景：用真实顶点（含蒙皮形变）求解距离。
    // 早前用 8 个 AABB 角点估算，对细长模型过于保守——塔这类模型只能占到
    // 屏幕高度的一半；改用实际顶点投影，模型能恰好填满画面且绝不裁切。
    const sphere = scaledBox.getBoundingSphere(new THREE.Sphere());
    const vFov = (this.camera.fov * Math.PI) / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.camera.aspect);
    const minFov = Math.min(vFov, hFov);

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

    // 取景中心用真实顶点的包围盒中心，比包围球中心更贴合视觉重心
    const target = samples.length
      ? new THREE.Box3().setFromPoints(samples).getCenter(new THREE.Vector3())
      : sphere.center;

    // 初始距离（保守估计，随后按实际投影收敛）
    let dist = (sphere.radius / Math.sin(minFov / 2)) * 1.25;

    const cam = this.camera;
    const probe = new THREE.Vector3();
    let lastMaxAbs = 0;
    const measure = (d) => {
      cam.position.copy(target).addScaledVector(dir, d);
      cam.lookAt(target);
      cam.updateMatrixWorld();
      cam.updateProjectionMatrix();
      let maxAbs = 0;
      for (let i = 0; i < samples.length; i++) {
        probe.copy(samples[i]).project(cam);
        const a = Math.max(Math.abs(probe.x), Math.abs(probe.y));
        if (a > maxAbs) maxAbs = a;
      }
      lastMaxAbs = maxAbs;
      return maxAbs;
    };

    // 目标：最外侧顶点落在 NDC 0.86，留出约 7% 边距
    const TARGET = 0.86;
    if (samples.length) {
      for (let iter = 0; iter < 10; iter++) {
        const maxAbs = measure(dist);
        if (!Number.isFinite(maxAbs) || maxAbs <= 0) break;
        if (maxAbs <= TARGET * 1.02 && maxAbs >= TARGET * 0.96) break;
        dist *= maxAbs / TARGET;
      }
    } else {
      // 没有可用顶点时退回角点法
      for (let iter = 0; iter < 6; iter++) {
        cam.position.copy(sphere.center).addScaledVector(dir, dist);
        cam.lookAt(sphere.center);
        cam.updateMatrixWorld();
        cam.updateProjectionMatrix();
        let maxAbs = 0;
        for (let i = 0; i < 8; i++) {
          probe.set(
            i & 1 ? scaledBox.max.x : scaledBox.min.x,
            i & 2 ? scaledBox.max.y : scaledBox.min.y,
            i & 4 ? scaledBox.max.z : scaledBox.min.z
          ).project(cam);
          maxAbs = Math.max(maxAbs, Math.abs(probe.x), Math.abs(probe.y));
        }
        if (maxAbs <= 0.85) break;
        dist *= maxAbs / 0.78;
      }
    }

    cam.position.copy(target).addScaledVector(dir, dist);
    this.controls.target.copy(target);
    cam.lookAt(target);
    this.controls.update();

    // 取景诊断快照（供排查裁切问题时读取，不影响渲染）
    this._lastFit = {
      dist: Number(dist.toFixed(3)),
      maxAbs: Number(lastMaxAbs.toFixed(3)),
      samples: samples.length,
      target: target.toArray().map((v) => Number(v.toFixed(2))),
      size: size.toArray().map((v) => Number(v.toFixed(2))),
      scale: Number(scale.toFixed(4)),
    };
  }

  /**
   * 采集模型真实顶点（世界坐标，蒙皮网格按骨骼姿态形变），并换算到缩放后的坐标系。
   * 采样上限默认 4000 个点，足以反映轮廓，又不会拖慢大模型。
   */
  _collectWorldSamples(object, scale = 1, offset = null, limit = 4000) {
    object.updateMatrixWorld(true);

    const meshes = [];
    let total = 0;
    object.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      const pos = child.geometry.attributes && child.geometry.attributes.position;
      if (!pos || pos.count === 0) return;
      meshes.push({ mesh: child, pos });
      total += pos.count;
    });
    if (total === 0) return [];

    const stride = Math.max(1, Math.floor(total / limit));
    const out = [];
    const v = new THREE.Vector3();
    let index = 0;

    for (const { mesh, pos } of meshes) {
      for (let i = 0; i < pos.count; i++) {
        // 按全局步长采样，避免小网格被整块跳过
        if (index++ % stride !== 0) continue;
        v.fromBufferAttribute(pos, i);
        if (mesh.isSkinnedMesh && typeof mesh.applyBoneTransform === 'function') {
          mesh.applyBoneTransform(i, v);
        }
        v.applyMatrix4(mesh.matrixWorld);
        if (scale !== 1) v.multiplyScalar(scale);
        if (offset) v.add(offset);
        out.push(v.clone());
      }
    }
    return out;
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
    this.ktx2Loader.dispose();
  }
}
