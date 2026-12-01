import * as THREE from 'three';
import { unzipSync } from 'three/addons/libs/fflate.module.js';

/**
 * 3MF 解析器（自实现）。
 *
 * 为什么不用 three 自带的 ThreeMFLoader：
 * 1. 它按 `querySelectorAll('basematerials')` 这类方式取节点，对带命名空间的
 *    `m:colorgroup` / `m:basematerials` 支持不稳定，Bambu Studio、Orca、PrusaSlicer
 *    导出的文件常因此丢色，显示成灰白。
 * 2. 它只解析 rels 指向的那一个 model 部件；而切片软件常把实体放在
 *    `3D/Objects/object_1.model`，通过 `p:path`（Production 扩展）跨文件引用，
 *    这种情况会找不到对象。
 * 3. 它把每个颜色组拆成独立 mesh，切片软件里几万个颜色的模型会炸成几万个 draw call。
 *
 * 本实现的做法：
 * - 用 localName 匹配节点，完全忽略命名空间前缀（兼容 core / materials / production）；
 * - 合并所有 *.model 部件，支持跨文件的对象与组件引用；
 * - 颜色统一转成顶点色写入一个几何体，颜色再多也只产生少量 mesh；
 * - 同时兼容 3MF core 的 basematerials、materials 扩展的 colorgroup / texture2dgroup。
 */

/** 各单位换算到毫米的系数（仅用于统一尺度，最终由查看器重新取景） */
const UNIT_TO_MM = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

const TEXT_DECODER = new TextDecoder('utf-8');

const DEFAULT_COLOR = { r: 0.72, g: 0.75, b: 0.8, a: 1 };

// ---------------------------------------------------------------------------
// DOM 辅助：全部按 localName 比较，忽略 xmlns 前缀
// ---------------------------------------------------------------------------

function nameOf(node) {
  return (node.localName || node.nodeName || '').toLowerCase();
}

function childrenOf(node, name) {
  const out = [];
  if (!node || !node.children) return out;
  for (const child of node.children) {
    if (nameOf(child) === name) out.push(child);
  }
  return out;
}

function firstChild(node, name) {
  if (!node || !node.children) return null;
  for (const child of node.children) {
    if (nameOf(child) === name) return child;
  }
  return null;
}

function descendantsOf(node, name) {
  const out = [];
  if (!node) return out;
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    if (!current.children) continue;
    for (const child of current.children) {
      if (nameOf(child) === name) out.push(child);
      stack.push(child);
    }
  }
  return out;
}

/** 读取属性，兼容 `p:path` 这类带前缀的写法 */
function attr(node, name) {
  const direct = node.getAttribute(name);
  if (direct != null) return direct;
  const attrs = node.attributes;
  if (!attrs) return null;
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    if ((a.localName || a.name).toLowerCase() === name) return a.value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 基础解析
// ---------------------------------------------------------------------------

/** 解析 "#RRGGBB" / "#RRGGBBAA" 为线性空间的颜色分量 */
function parseColor(value) {
  if (!value) return null;
  let hex = String(value).trim();
  if (hex.startsWith('#')) hex = hex.slice(1);
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }
  if (hex.length !== 6 && hex.length !== 8) return null;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  // setStyle 会把 sRGB 值转换到渲染用的线性空间
  const color = new THREE.Color().setStyle('#' + hex.slice(0, 6), THREE.SRGBColorSpace);
  return { r: color.r, g: color.g, b: color.b, a: Number.isFinite(a) ? a : 1 };
}

/** 3MF 的 transform 是 4x3 行主序，转成 three 的 Matrix4 */
function parseTransform(value) {
  if (!value) return null;
  const n = String(value).trim().split(/\s+/).map(Number);
  if (n.length !== 12 || n.some((v) => !Number.isFinite(v))) return null;
  const m = new THREE.Matrix4();
  m.set(
    n[0], n[3], n[6], n[9],
    n[1], n[4], n[7], n[10],
    n[2], n[5], n[8], n[11],
    0, 0, 0, 1
  );
  return m;
}

function parseMeshNode(meshNode) {
  const vertsNode = firstChild(meshNode, 'vertices');
  const vertValues = [];
  if (vertsNode) {
    for (const v of childrenOf(vertsNode, 'vertex')) {
      vertValues.push(
        parseFloat(v.getAttribute('x')) || 0,
        parseFloat(v.getAttribute('y')) || 0,
        parseFloat(v.getAttribute('z')) || 0
      );
    }
  }

  const trisNode = firstChild(meshNode, 'triangles');
  const triNodes = trisNode ? childrenOf(trisNode, 'triangle') : [];
  const count = triNodes.length;

  const indices = new Uint32Array(count * 3);
  const props = new Int32Array(count * 3).fill(-1);
  const pids = new Array(count).fill(null);

  for (let i = 0; i < count; i++) {
    const t = triNodes[i];
    indices[i * 3] = parseInt(t.getAttribute('v1'), 10) || 0;
    indices[i * 3 + 1] = parseInt(t.getAttribute('v2'), 10) || 0;
    indices[i * 3 + 2] = parseInt(t.getAttribute('v3'), 10) || 0;

    pids[i] = t.getAttribute('pid');

    const p1 = t.getAttribute('p1');
    const p2 = t.getAttribute('p2');
    const p3 = t.getAttribute('p3');
    if (p1 != null) props[i * 3] = parseInt(p1, 10);
    if (p2 != null) props[i * 3 + 1] = parseInt(p2, 10);
    if (p3 != null) props[i * 3 + 2] = parseInt(p3, 10);
  }

  return {
    vertices: new Float32Array(vertValues),
    indices,
    props,
    pids,
    count,
  };
}

function parseObjectNode(node) {
  const object = {
    id: node.getAttribute('id'),
    type: (node.getAttribute('type') || 'model').toLowerCase(),
    pid: node.getAttribute('pid'),
    pindex: node.getAttribute('pindex'),
    name: node.getAttribute('name') || '',
    mesh: null,
    components: [],
  };

  const meshNode = firstChild(node, 'mesh');
  if (meshNode) object.mesh = parseMeshNode(meshNode);

  const componentsNode = firstChild(node, 'components');
  if (componentsNode) {
    for (const c of childrenOf(componentsNode, 'component')) {
      object.components.push({
        objectId: c.getAttribute('objectid'),
        transform: parseTransform(c.getAttribute('transform')),
        path: attr(c, 'path'),
      });
    }
  }

  return object;
}

function parseModelPart(xmlText, partName) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  const modelNode = doc.documentElement;

  const unit = (modelNode.getAttribute('unit') || 'millimeter').toLowerCase();
  const part = {
    name: partName,
    scale: UNIT_TO_MM[unit] != null ? UNIT_TO_MM[unit] : 1,
    basematerials: new Map(),
    colorgroups: new Map(),
    texturegroups: new Map(),
    textures: new Map(),
    objects: new Map(),
    build: [],
  };

  const resources = firstChild(modelNode, 'resources');
  if (resources) {
    for (const node of descendantsOf(resources, 'basematerials')) {
      const id = node.getAttribute('id');
      const list = childrenOf(node, 'base').map((base) => ({
        name: base.getAttribute('name') || '',
        color: parseColor(base.getAttribute('displaycolor')),
      }));
      if (id != null && list.length) part.basematerials.set(id, list);
    }

    for (const node of descendantsOf(resources, 'colorgroup')) {
      const id = node.getAttribute('id');
      const list = childrenOf(node, 'color').map(
        (c) => parseColor(c.getAttribute('color')) || { ...DEFAULT_COLOR }
      );
      if (id != null && list.length) part.colorgroups.set(id, list);
    }

    for (const node of descendantsOf(resources, 'texture2d')) {
      const id = node.getAttribute('id');
      const path = node.getAttribute('path');
      if (id != null && path) part.textures.set(id, { path });
    }

    for (const node of descendantsOf(resources, 'texture2dgroup')) {
      const id = node.getAttribute('id');
      const uvs = [];
      for (const c of childrenOf(node, 'tex2coord')) {
        uvs.push(parseFloat(c.getAttribute('u')) || 0, parseFloat(c.getAttribute('v')) || 0);
      }
      if (id != null) {
        part.texturegroups.set(id, {
          texid: node.getAttribute('texid'),
          uvs: new Float32Array(uvs),
        });
      }
    }

    for (const node of descendantsOf(resources, 'object')) {
      const object = parseObjectNode(node);
      if (object.id != null) part.objects.set(object.id, object);
    }
  }

  const buildNode = firstChild(modelNode, 'build');
  if (buildNode) {
    for (const item of childrenOf(buildNode, 'item')) {
      part.build.push({
        objectId: item.getAttribute('objectid'),
        transform: parseTransform(item.getAttribute('transform')),
        path: attr(item, 'path'),
      });
    }
  }

  return part;
}

// ---------------------------------------------------------------------------
// 组网
// ---------------------------------------------------------------------------

function sameColor(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return Math.abs(a.r - b.r) < 1e-4 && Math.abs(a.g - b.g) < 1e-4 && Math.abs(a.b - b.b) < 1e-4;
}

/**
 * 解析 3MF 二进制数据。
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {THREE.Group}
 */
export function parse3MF(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  let zip;
  try {
    zip = unzipSync(bytes);
  } catch (e) {
    throw new Error('3MF 解压失败，文件可能不是有效的 3MF（ZIP）容器');
  }

  const entryNames = Object.keys(zip);
  // ZIP 内路径大小写可能不一致，统一建索引
  const lowerIndex = new Map();
  for (const name of entryNames) lowerIndex.set(name.toLowerCase(), name);

  const resolveEntry = (path) => {
    if (!path) return null;
    const clean = String(path).replace(/^\/+/, '').replace(/\\/g, '/');
    const real = lowerIndex.get(clean.toLowerCase());
    return real ? zip[real] : null;
  };
  const readModelText = (path) => {
    const data = resolveEntry(path);
    return data ? TEXT_DECODER.decode(data) : null;
  };

  // 找出所有 model 部件
  const modelPartNames = entryNames.filter((n) => /^3D\/.+\.model$/i.test(n));
  if (modelPartNames.length === 0) {
    throw new Error('3MF 中未找到模型数据（缺少 3D/*.model）');
  }

  // 通过 _rels/.rels 定位主模型
  let rootPartName = null;
  const relsName = entryNames.find((n) => /(^|\/)_rels\/\.rels$/i.test(n));
  if (relsName) {
    const relsText = TEXT_DECODER.decode(zip[relsName]);
    const relsDoc = new DOMParser().parseFromString(relsText, 'application/xml');
    for (const rel of relsDoc.getElementsByTagName('Relationship')) {
      const type = rel.getAttribute('Type') || '';
      if (!/3dmodel/i.test(type)) continue;
      const target = (rel.getAttribute('Target') || '').replace(/^\/+/, '');
      const real = lowerIndex.get(target.toLowerCase());
      if (real) {
        rootPartName = real;
        break;
      }
    }
  }
  if (!rootPartName) {
    rootPartName =
      modelPartNames.find((n) => /^3D\/3dmodel\.model$/i.test(n)) || modelPartNames[0];
  }

  // 解析全部部件（跨文件引用需要）
  const parts = new Map();
  for (const partName of modelPartNames) {
    const text = TEXT_DECODER.decode(zip[partName]);
    try {
      parts.set(partName, parseModelPart(text, partName));
    } catch (e) {
      console.warn('[3MF] 部件解析失败，已跳过：', partName, e);
    }
  }

  const findPartByPath = (path) => {
    if (!path) return null;
    const clean = String(path).replace(/^\/+/, '');
    const real = lowerIndex.get(clean.toLowerCase());
    if (real && parts.has(real)) return real;
    // 有些软件写成相对路径，退化为按文件名匹配
    const base = clean.split('/').pop().toLowerCase();
    for (const name of parts.keys()) {
      if (name.split('/').pop().toLowerCase() === base) return name;
    }
    return null;
  };

  // ---- 切片工程配置里的颜色（Bambu Studio / Orca / MakerWorld 下载的文件）----
  // 这类 3MF 的几何体里没有任何材质节点，颜色写在工程配置中：
  //   Metadata/project_settings.config → filament_colour 数组（1 号、2 号耗材的颜色）
  //   Metadata/model_settings.config   → 每个对象/部件用第几号耗材（extruder）
  // 只读几何的解析器（含 three 官方 3MFLoader）因此一律显示白色。
  const readProjectFilamentColors = () => {
    const data = resolveEntry('Metadata/project_settings.config');
    if (!data) return null;
    try {
      const json = JSON.parse(TEXT_DECODER.decode(data));
      const list = json && json.filament_colour;
      if (!Array.isArray(list) || list.length === 0) return null;
      return list.map((hex) => parseColor(hex));
    } catch (e) {
      return null;
    }
  };

  const readModelSettings = () => {
    const data = resolveEntry('Metadata/model_settings.config');
    if (!data) return null;
    const text = TEXT_DECODER.decode(data);
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const root = doc.documentElement;
    if (!root) return null;

    const readExtruder = (node) => {
      for (const md of childrenOf(node, 'metadata')) {
        if (md.getAttribute('key') === 'extruder') {
          const n = parseInt(md.getAttribute('value'), 10);
          return Number.isFinite(n) && n > 0 ? n : null;
        }
      }
      return null;
    };

    const settings = new Map();
    for (const objNode of childrenOf(root, 'object')) {
      const id = objNode.getAttribute('id');
      if (id == null) continue;
      const entry = { defaultExtruder: readExtruder(objNode), parts: new Map() };
      for (const partNode of childrenOf(objNode, 'part')) {
        const partId = partNode.getAttribute('id');
        const extruder = readExtruder(partNode);
        if (partId != null && extruder) entry.parts.set(partId, extruder);
      }
      settings.set(id, entry);
    }
    return settings.size ? settings : null;
  };

  const filamentColors = readProjectFilamentColors();
  const objectSettings = readModelSettings();

  /** 耗材序号（1 起）→ 颜色；未配置时返回 null */
  const colorOfExtruder = (n) => {
    if (!filamentColors || !n) return null;
    return filamentColors[n - 1] || null;
  };

  /**
   * 把工程配置的颜色刷到实例上。
   * 只改「没有自身颜色」的材质（几何体里的 colorgroup / basematerials 优先），
   * 并克隆材质，避免影响共享缓存里的其它实例。
   */
  const applyExtruderColor = (object3D, color) => {
    if (!color) return;
    object3D.traverse((child) => {
      if (!child.isMesh || !child.material) return;
      const single = !Array.isArray(child.material);
      const mats = single ? [child.material] : child.material;
      const next = mats.map((m) => {
        if (!m || !m.userData || !m.userData.usesDefaultColor) return m;
        const cloned = m.clone();
        cloned.color.setRGB(color.r, color.g, color.b);
        cloned.userData.usesDefaultColor = false;
        return cloned;
      });
      child.material = single ? next[0] : next;
    });
  };

  // ---- 资源查找：先找本部件，再找主部件，最后全局搜索 ----
  // 切片软件会把 colorgroup 留在 3dmodel.model，而把实体放到 3D/Objects/*.model，
  // 因此 pid 必须跨部件解析，否则颜色会全部丢失。
  const lookupResource = (part, kind, pid) => {
    if (pid == null) return null;
    const own = part[kind].get(pid);
    if (own) return own;
    const root = parts.get(rootPartName);
    if (root && root[kind].has(pid)) return root[kind].get(pid);
    for (const p of parts.values()) {
      if (p[kind].has(pid)) return p[kind].get(pid);
    }
    return null;
  };

  // ---- 贴图缓存 ----
  const textureCache = new Map();
  const getTexture = (part, textureGroup) => {
    const texture = lookupResource(part, 'textures', textureGroup.texid);
    if (!texture) return null;
    const key = (texture.path || '') + '::' + textureGroup.texid;
    if (textureCache.has(key)) return textureCache.get(key);
    const data = resolveEntry(texture.path);
    let result = null;
    if (data) {
      const blob = new Blob([data]);
      const url = URL.createObjectURL(blob);
      const tex = new THREE.TextureLoader().load(url, () => URL.revokeObjectURL(url));
      tex.colorSpace = THREE.SRGBColorSpace;
      // 3MF 的 UV 原点在左上，与 glTF 一致，无需翻转
      tex.flipY = false;
      tex.needsUpdate = true;
      result = tex;
    }
    textureCache.set(key, result);
    return result;
  };

  // ---- 单个对象转成若干 Mesh ----
  const buildMeshes = (part, objectDef) => {
    const mesh = objectDef.mesh;
    const meshes = [];
    if (!mesh || mesh.count === 0) return meshes;

    const scale = part.scale;
    const objectPid = objectDef.pid;
    const objectPindex = objectDef.pindex != null ? parseInt(objectDef.pindex, 10) : -1;

    const pidOf = (tri) => (mesh.pids[tri] != null ? mesh.pids[tri] : objectPid);
    const pAt = (tri, slot) => {
      const v = mesh.props[tri * 3 + slot];
      return v >= 0 ? v : objectPindex >= 0 ? objectPindex : 0;
    };

    // 颜色查询：返回 [c1, c2, c3] 或 null
    const colorsOf = (tri) => {
      const pid = pidOf(tri);
      if (pid == null) return null;
      const group = lookupResource(part, 'colorgroups', pid);
      if (group) {
        const c1 = group[pAt(tri, 0)] || group[0] || null;
        const c2 = mesh.props[tri * 3 + 1] >= 0 ? group[pAt(tri, 1)] || c1 : c1;
        const c3 = mesh.props[tri * 3 + 2] >= 0 ? group[pAt(tri, 2)] || c1 : c1;
        return c1 ? [c1, c2, c3] : null;
      }
      const bases = lookupResource(part, 'basematerials', pid);
      if (bases) {
        const entry = bases[pAt(tri, 0)] || bases[0];
        const c = entry && entry.color ? entry.color : null;
        return c ? [c, c, c] : null;
      }
      return null;
    };

    // 分流：贴图三角形 / 其它
    const textureBuckets = new Map();
    const plainTris = [];
    for (let i = 0; i < mesh.count; i++) {
      const pid = pidOf(i);
      const group = pid != null ? lookupResource(part, 'texturegroups', pid) : null;
      if (group) {
        if (!textureBuckets.has(pid)) textureBuckets.set(pid, { group, tris: [] });
        textureBuckets.get(pid).tris.push(i);
      } else {
        plainTris.push(i);
      }
    }

    // ---- 普通（带颜色）三角形 ----
    if (plainTris.length) {
      const n = plainTris.length;
      const positions = new Float32Array(n * 9);
      const colors = new Float32Array(n * 9);
      const v = mesh.vertices;
      let p = 0;
      let anyColor = false;
      let varies = false;
      let firstColor = null;

      for (let k = 0; k < n; k++) {
        const tri = plainTris[k];
        const i1 = mesh.indices[tri * 3];
        const i2 = mesh.indices[tri * 3 + 1];
        const i3 = mesh.indices[tri * 3 + 2];

        positions[p] = v[i1 * 3] * scale;
        positions[p + 1] = v[i1 * 3 + 1] * scale;
        positions[p + 2] = v[i1 * 3 + 2] * scale;
        positions[p + 3] = v[i2 * 3] * scale;
        positions[p + 4] = v[i2 * 3 + 1] * scale;
        positions[p + 5] = v[i2 * 3 + 2] * scale;
        positions[p + 6] = v[i3 * 3] * scale;
        positions[p + 7] = v[i3 * 3 + 1] * scale;
        positions[p + 8] = v[i3 * 3 + 2] * scale;

        const triColors = colorsOf(tri);
        if (triColors) {
          anyColor = true;
          if (!firstColor) firstColor = triColors[0];
          else if (
            !sameColor(firstColor, triColors[0]) ||
            !sameColor(firstColor, triColors[1]) ||
            !sameColor(firstColor, triColors[2])
          ) {
            varies = true;
          }
          colors[p] = triColors[0].r;
          colors[p + 1] = triColors[0].g;
          colors[p + 2] = triColors[0].b;
          colors[p + 3] = triColors[1].r;
          colors[p + 4] = triColors[1].g;
          colors[p + 5] = triColors[1].b;
          colors[p + 6] = triColors[2].r;
          colors[p + 7] = triColors[2].g;
          colors[p + 8] = triColors[2].b;
        } else {
          colors[p] = DEFAULT_COLOR.r;
          colors[p + 1] = DEFAULT_COLOR.g;
          colors[p + 2] = DEFAULT_COLOR.b;
          colors[p + 3] = DEFAULT_COLOR.r;
          colors[p + 4] = DEFAULT_COLOR.g;
          colors[p + 5] = DEFAULT_COLOR.b;
          colors[p + 6] = DEFAULT_COLOR.r;
          colors[p + 7] = DEFAULT_COLOR.g;
          colors[p + 8] = DEFAULT_COLOR.b;
        }
        p += 9;
      }

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      if (anyColor) {
        geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      }
      geometry.computeVertexNormals();
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();

      const material = new THREE.MeshStandardMaterial({
        metalness: 0,
        roughness: 1,
        side: THREE.DoubleSide,
        flatShading: true,
      });
      if (anyColor && varies) {
        material.vertexColors = true;
        material.color.set(0xffffff);
      } else if (anyColor && firstColor) {
        // 整个对象单色：直接用材质颜色，省掉顶点色内存
        material.color.setRGB(firstColor.r, firstColor.g, firstColor.b);
      } else {
        // 几何体本身没有颜色：登记为「可被工程配置覆盖」，
        // 由上层按耗材号刷色（MakerWorld / Bambu 工程文件的情况）
        material.color.setRGB(DEFAULT_COLOR.r, DEFAULT_COLOR.g, DEFAULT_COLOR.b);
        material.userData.usesDefaultColor = true;
      }

      const meshObject = new THREE.Mesh(geometry, material);
      meshObject.name = objectDef.name || `object_${objectDef.id}`;
      meshes.push(meshObject);
    }

    // ---- 贴图三角形 ----
    for (const [pid, bucket] of textureBuckets) {
      const group = bucket.group;
      const tris = bucket.tris;
      const n = tris.length;
      const positions = new Float32Array(n * 9);
      const uvs = new Float32Array(n * 6);
      const v = mesh.vertices;
      const uvSource = group.uvs;
      let p = 0;
      let q = 0;

      for (let k = 0; k < n; k++) {
        const tri = tris[k];
        for (let c = 0; c < 3; c++) {
          const vi = mesh.indices[tri * 3 + c];
          positions[p++] = v[vi * 3] * scale;
          positions[p++] = v[vi * 3 + 1] * scale;
          positions[p++] = v[vi * 3 + 2] * scale;
          const pi = pAt(tri, c);
          uvs[q++] = uvSource[pi * 2] || 0;
          uvs[q++] = uvSource[pi * 2 + 1] || 0;
        }
      }

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
      geometry.computeVertexNormals();

      const material = new THREE.MeshStandardMaterial({
        map: getTexture(part, group),
        metalness: 0,
        roughness: 1,
        side: THREE.DoubleSide,
      });

      const meshObject = new THREE.Mesh(geometry, material);
      meshObject.name = objectDef.name || `object_${objectDef.id}`;
      meshes.push(meshObject);
    }

    return meshes;
  };

  // ---- 对象实例化（含跨文件与组件递归） ----
  const objectCache = new Map();

  const getObject3D = (partName, objectId, depth) => {
    if (objectId == null) return null;
    const key = partName + '#' + objectId;
    if (objectCache.has(key)) return objectCache.get(key);

    const part = parts.get(partName);
    if (!part) return null;
    const def = part.objects.get(String(objectId));
    if (!def) return null;

    // 先占位，避免组件互相引用造成无限递归
    const group = new THREE.Group();
    group.name = def.name || `object_${def.id}`;
    objectCache.set(key, group);

    if (def.mesh) {
      for (const m of buildMeshes(part, def)) group.add(m);
    }

    if (def.components.length && depth < 32) {
      const settings = objectSettings ? objectSettings.get(String(objectId)) : null;
      for (const component of def.components) {
        const targetPart =
          (component.path ? findPartByPath(component.path) : null) || partName;
        const built = getObject3D(targetPart, component.objectId, depth + 1);
        if (!built) continue;
        const instance = built.clone(true);
        if (component.transform) instance.applyMatrix4(component.transform);
        // 部件号对应耗材号：MakerWorld / Bambu 工程文件就是靠这个上色的
        if (settings) {
          const extruder =
            settings.parts.get(String(component.objectId)) || settings.defaultExtruder;
          applyExtruderColor(instance, colorOfExtruder(extruder));
        }
        group.add(instance);
      }
    }

    return group;
  };

  // ---- 按 build 组装 ----
  const rootPart = parts.get(rootPartName);
  const content = new THREE.Group();
  content.name = '3MF';

  const buildItems = rootPart ? rootPart.build : [];

  // 对象本身直接带网格时，用对象级的默认耗材上色；
  // 带组件的对象已在组件循环里逐部件上过色，这里不再覆盖。
  const paintByObjectDefault = (instance, objectId, rootPartDef) => {
    if (!objectSettings) return;
    const def = rootPartDef && rootPartDef.objects.get(String(objectId));
    if (def && def.components && def.components.length) return;
    const settings = objectSettings.get(String(objectId));
    if (!settings) return;
    applyExtruderColor(instance, colorOfExtruder(settings.defaultExtruder));
  };

  if (buildItems.length === 0) {
    // 没有 build 节点时，把主部件里所有网格对象都放进来
    if (rootPart) {
      for (const id of rootPart.objects.keys()) {
        const built = getObject3D(rootPartName, id, 0);
        if (built) {
          const instance = built.clone(true);
          paintByObjectDefault(instance, id, rootPart);
          content.add(instance);
        }
      }
    }
  } else {
    for (const item of buildItems) {
      const targetPart =
        (item.path ? findPartByPath(item.path) : null) || rootPartName;
      const built = getObject3D(targetPart, item.objectId, 0);
      if (!built) continue;
      const instance = built.clone(true);
      if (item.transform) instance.applyMatrix4(item.transform);
      paintByObjectDefault(instance, item.objectId, rootPart);
      content.add(instance);
    }
  }

  if (content.children.length === 0) {
    throw new Error('3MF 中没有可显示的几何体');
  }

  // 3MF 规范规定 +Z 为上方，查看器为 Y 轴向上，这里统一转正
  const root = new THREE.Group();
  root.name = '3MF-Root';
  root.add(content);
  root.rotation.x = -Math.PI / 2;
  return root;
}
