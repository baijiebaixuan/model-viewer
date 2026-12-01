/**
 * KHR_materials_pbrSpecularGlossiness 兼容扩展。
 *
 * 该扩展在 glTF 2.0 早期用于高光-光泽度材质，后来被 metallic-roughness 取代，
 * three.js r160 起不再内置支持。但部分建模软件（尤其旧版）导出的 GLB 仍在用，
 * 颜色存放在扩展的 diffuseTexture 中，不注册此扩展会导致贴图丢失、模型显示灰白。
 *
 * 本插件只做一件事：把 diffuseTexture 挂到标准材质的 map 上，恢复颜色。
 */
import { SRGBColorSpace } from 'three';

export class GLTFMaterialsPbrSpecularGlossinessExtension {
  constructor(parser) {
    this.parser = parser;
    this.name = 'KHR_materials_pbrSpecularGlossiness';
  }

  /** 材质创建前介入：把 diffuseTexture 指定为 map */
  extendMaterialParams(materialIndex, materialParams) {
    const parser = this.parser;
    const json = parser.json;
    const materialDef = json.materials[materialIndex];
    if (!materialDef.extensions || !materialDef.extensions[this.name]) {
      return null;
    }

    const ext = materialDef.extensions[this.name];
    const pending = [];

    // 核心：diffuseTexture → map，使用 sRGB 色彩空间（颜色贴图）
    if (ext.diffuseTexture) {
      pending.push(
        parser.assignTexture(materialParams, 'map', ext.diffuseTexture, SRGBColorSpace)
      );
    }

    // diffuseFactor 是 RGBA。materialParams.color 是 THREE.Color 对象。
    // 仅当贴图缺席时才用它，避免覆盖贴图颜色。
    if (ext.diffuseFactor && !ext.diffuseTexture && materialParams.color && materialParams.color.setRGB) {
      const f = ext.diffuseFactor;
      materialParams.color.setRGB(f[0], f[1], f[2]);
      materialParams.opacity = f[3];
    }

    return Promise.all(pending);
  }
}
