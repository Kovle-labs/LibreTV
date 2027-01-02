const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * 仅用于测试：将仓库内的 ArkTS (.ets) 文件用 TypeScript CommonJS + ES2022 转译并执行，
 * 所有依赖必须通过 imports 显式注入，拒绝未声明模块，避免意外加载真实宿主或外部模块。
 *
 * @param {string} filePath 相对仓库根目录或位于仓库根目录内的绝对路径
 * @param {Record<string, unknown>} [imports] 模拟模块映射表
 * @returns {Record<string, any>}
 */
function loadEts(filePath, imports = {}) {
  const absPath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(REPO_ROOT, filePath);
  const rel = path.relative(REPO_ROOT, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`loadEts only allows files inside repository root: ${filePath}`);
  }
  const source = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });

  const mod = { exports: {} };
  const customRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(imports, specifier)) {
      return imports[specifier];
    }
    throw new Error(`loadEts(${rel}): unmocked import "${specifier}"`);
  };

  const fn = new Function(
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
    transpiled.outputText
  );
  fn(mod.exports, customRequire, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

module.exports = { loadEts };
