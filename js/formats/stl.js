import * as THREE from 'three';

/**
 * STL 解析器（自实现，同时兼容二进制与 ASCII 字符格式）。
 *
 * 为什么不直接用 three 自带的 STLLoader：
 * three 的判定顺序是「先看文件长度是否等于 84+50*面数，再找 'solid' 开头」。
 * 这会造成两类误判：
 *   1. 部分导出软件写错面数，导致合法二进制文件被当成 ASCII 解析，结果空白；
 *   2. ASCII 文件里含中文（如 `solid 夹具`）或某些编码时，容易被误判。
 * 这里改为「先精确长度匹配 → 再嗅探 ASCII 关键字 → 再回退」，并在失败时互换模式重试。
 */

const BINARY_HEADER = 84; // 80 字节头 + 4 字节三角面数量
const TRIANGLE_SIZE = 50; // 法线 12 + 三个顶点 36 + 属性 2

/** 嗅探前 4KB 是否含有 ASCII STL 的关键字 */
function sniffAscii(bytes) {
  const len = Math.min(bytes.length, 4096);
  let head = '';
  for (let i = 0; i < len; i++) head += String.fromCharCode(bytes[i]);
  if (/facet\s+normal/i.test(head)) return true;
  if (/outer\s+loop/i.test(head)) return true;
  if (/^\s*solid\b/i.test(head) && /vertex/i.test(head)) return true;
  return false;
}

/** 二进制 STL：跳过法线，逐面读取三个顶点 */
function parseBinary(bytes, faceCount) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const positions = new Float32Array(faceCount * 9);
  let p = 0;
  for (let i = 0; i < faceCount; i++) {
    const base = BINARY_HEADER + i * TRIANGLE_SIZE + 12; // +12 跳过法线向量
    positions[p++] = view.getFloat32(base, true);
    positions[p++] = view.getFloat32(base + 4, true);
    positions[p++] = view.getFloat32(base + 8, true);
    positions[p++] = view.getFloat32(base + 12, true);
    positions[p++] = view.getFloat32(base + 16, true);
    positions[p++] = view.getFloat32(base + 20, true);
    positions[p++] = view.getFloat32(base + 24, true);
    positions[p++] = view.getFloat32(base + 28, true);
    positions[p++] = view.getFloat32(base + 32, true);
  }
  return buildGeometry(positions);
}

/** ASCII STL：抓取所有 vertex 三元组，每 3 个组成一个三角面 */
function parseAscii(text) {
  const values = [];
  const re = /vertex\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    values.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
  }
  // 丢弃不足一个三角面的残尾，避免几何数据错位
  const usable = Math.floor(values.length / 9) * 9;
  const positions = new Float32Array(usable);
  for (let i = 0; i < usable; i++) positions[i] = values[i];
  return buildGeometry(positions);
}

/** 把三角面坐标数组包装成 BufferGeometry（非索引，天然保持硬边） */
function buildGeometry(positions) {
  const geometry = new THREE.BufferGeometry();
  if (positions.length === 0) return geometry;
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  // 顶点不共享，computeVertexNormals 得到逐面法线，符合 STL 的硬表面语义
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * 解析 STL 数据。
 * @param {ArrayBuffer} buffer
 * @returns {THREE.BufferGeometry}
 */
export function parseSTL(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 15) {
    throw new Error('STL 文件为空或已损坏');
  }

  // ---- 1. 二进制：长度精确匹配最可靠 ----
  if (bytes.byteLength >= BINARY_HEADER) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const declaredFaces = view.getUint32(80, true);
    if (declaredFaces > 0 && BINARY_HEADER + declaredFaces * TRIANGLE_SIZE === bytes.byteLength) {
      return parseBinary(bytes, declaredFaces);
    }
  }

  // ---- 2. ASCII：内容里出现 facet / outer loop 等关键字 ----
  if (sniffAscii(bytes)) {
    const geometry = parseAscii(new TextDecoder('utf-8').decode(bytes));
    if (geometry.attributes.position && geometry.attributes.position.count > 0) return geometry;
  }

  // ---- 3. 回退：按二进制解析，面数由文件长度推算 ----
  // 部分软件写入的面数不准（例如 0 或偏移），但数据区本身是合法的
  const fallbackFaces = Math.floor((bytes.byteLength - BINARY_HEADER) / TRIANGLE_SIZE);
  if (fallbackFaces > 0) {
    try {
      const geometry = parseBinary(bytes, fallbackFaces);
      const pos = geometry.attributes.position.array;
      // 校验坐标是否合理（NaN/Infinity 说明这其实不是二进制数据）
      let bad = 0;
      for (let i = 0; i < pos.length; i += 997) {
        if (!Number.isFinite(pos[i])) bad++;
      }
      if (bad === 0) return geometry;
    } catch (e) {
      // 继续尝试 ASCII
    }
  }

  // ---- 4. 最后兜底：当作 ASCII 再解析一次 ----
  const geometry = parseAscii(new TextDecoder('utf-8').decode(bytes));
  if (geometry.attributes.position && geometry.attributes.position.count > 0) return geometry;

  throw new Error('STL 解析失败：既不是有效的二进制格式，也不是有效的 ASCII 格式');
}
