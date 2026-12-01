import * as THREE from 'three';

/**
 * STEP / STP（以及 IGES）解析器。
 *
 * STEP 是 B-rep 精确几何，不是三角网格，浏览器无法直接渲染，
 * 必须先做曲面三角化。这里用 OpenCascade 编译成的 WebAssembly（occt-import-js）
 * 在本地完成三角化，全程不联网。
 *
 * 体积代价：引擎 wasm 约 7.6MB，只在第一次打开 STEP 时加载，之后浏览器缓存。
 * 纯三角网格格式（GLB/STL/3MF 等）不会触发这次加载。
 */

let enginePromise = null;

/** 懒加载 OpenCascade 引擎（7.6MB wasm，按需触发） */
function loadEngine() {
  if (enginePromise) return enginePromise;

  enginePromise = new Promise((resolve, reject) => {
    const boot = () => {
      if (typeof window.occtimportjs !== 'function') {
        reject(new Error('OpenCascade 引擎未正确初始化'));
        return;
      }
      window
        .occtimportjs({
          locateFile: (file) => `./vendor/occt/${file}`,
        })
        .then(resolve, reject);
    };

    if (typeof window.occtimportjs === 'function') {
      boot();
      return;
    }

    const script = document.createElement('script');
    script.src = './vendor/occt/occt-import-js.js';
    script.async = true;
    script.onload = boot;
    script.onerror = () =>
      reject(new Error('无法加载 STEP 解析引擎（vendor/occt/occt-import-js.js）'));
    document.head.appendChild(script);
  });

  return enginePromise;
}

function colorFromArray(arr) {
  if (!Array.isArray(arr) && !(arr && arr.length === 3)) return null;
  const [r, g, b] = arr;
  if (![r, g, b].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return new THREE.Color(r, g, b);
}

function makeMaterial(color) {
  return new THREE.MeshStandardMaterial({
    color: color || new THREE.Color(0.72, 0.75, 0.8),
    metalness: 0,
    roughness: 1,
    side: THREE.DoubleSide,
    flatShading: false,
  });
}

/** 单个实体网格 → Mesh（带分面颜色时用 geometry group + 多材质） */
function buildMesh(meshDef) {
  const geometry = new THREE.BufferGeometry();

  const position = meshDef.attributes && meshDef.attributes.position;
  if (!position || !position.array || position.array.length === 0) return null;

  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      position.array instanceof Float32Array ? position.array : Float32Array.from(position.array),
      3
    )
  );

  const normal = meshDef.attributes.normal;
  if (normal && normal.array && normal.array.length) {
    geometry.setAttribute(
      'normal',
      new THREE.Float32BufferAttribute(
        normal.array instanceof Float32Array ? normal.array : Float32Array.from(normal.array),
        3
      )
    );
  }

  if (meshDef.index && meshDef.index.array && meshDef.index.array.length) {
    const src = meshDef.index.array;
    const index =
      src instanceof Uint32Array ? src : Uint32Array.from(src);
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
  }

  const baseColor = colorFromArray(meshDef.color);
  const materials = [makeMaterial(baseColor)];
  const faces = meshDef.brep_faces || [];

  // 有分面颜色时，按三角面区间切 group，逐面套色
  const hasFaceColors = faces.some((f) => f && f.color && f.last >= f.first);
  if (hasFaceColors) {
    const triangleCount = geometry.index
      ? geometry.index.count / 3
      : geometry.attributes.position.count / 3;

    let triangle = 0;
    let faceIndex = 0;
    while (triangle < triangleCount) {
      let last;
      let materialIndex;
      if (faceIndex >= faces.length) {
        last = triangleCount;
        materialIndex = 0;
      } else if (triangle < faces[faceIndex].first) {
        last = Math.min(faces[faceIndex].first, triangleCount);
        materialIndex = 0;
      } else {
        last = Math.min(faces[faceIndex].last + 1, triangleCount);
        materialIndex = materials.length;
        materials.push(makeMaterial(colorFromArray(faces[faceIndex].color) || baseColor));
        faceIndex++;
      }
      if (last <= triangle) break; // 防御：异常数据避免死循环
      geometry.addGroup(triangle * 3, (last - triangle) * 3, materialIndex);
      triangle = last;
    }
  }

  if (!geometry.attributes.normal) geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  const mesh = new THREE.Mesh(geometry, materials.length > 1 ? materials : materials[0]);
  mesh.name = meshDef.name || '';
  return mesh;
}

/**
 * 解析 STEP / STP / IGES。
 * @param {ArrayBuffer} buffer
 * @param {string} ext 小写扩展名
 * @param {(stage:string)=>void} [onStage] 阶段提示回调
 * @returns {Promise<THREE.Group>}
 */
export async function parseSTEP(buffer, ext, onStage) {
  if (onStage) onStage('engine');
  const occt = await loadEngine();

  if (onStage) onStage('parse');
  const data = new Uint8Array(buffer);

  let result;
  try {
    result =
      ext === 'igs' || ext === 'iges'
        ? occt.ReadIgesFile(data, null)
        : occt.ReadStepFile(data, null);
  } catch (e) {
    throw new Error('STEP 解析出错：' + (e && e.message ? e.message : String(e)));
  }

  if (!result || result.success === false) {
    throw new Error('STEP 文件无法解析，可能不是有效的实体模型（或曲面过于复杂超出内存）');
  }

  const group = new THREE.Group();
  group.name = 'STEP';
  const meshes = result.meshes || [];
  for (const meshDef of meshes) {
    const mesh = buildMesh(meshDef);
    if (mesh) group.add(mesh);
  }

  if (group.children.length === 0) {
    throw new Error('STEP 中没有可显示的实体（可能只包含曲线或草图）');
  }

  // CAD 坐标系习惯 +Z 朝上，查看器为 Y 轴向上，统一转正
  const root = new THREE.Group();
  root.name = 'STEP-Root';
  root.add(group);
  root.rotation.x = -Math.PI / 2;
  return root;
}
