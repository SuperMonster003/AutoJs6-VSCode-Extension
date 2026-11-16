// Bundles src/extension.ts into dist/extension.js (CommonJS for the extension host): `node esbuild.mjs` for the
// package (minified), `node esbuild.mjs --dev` with a source map.
// The autojs6-companion library is bundled too (companion roadmap Q41 A, T47). It is an ES module whose version.js
// reads its package.json through `createRequire(import.meta.url)`, which a CommonJS bundle cannot do; the plugin below
// puts the version in as a constant, and the bundle fails if any other `import.meta` is left.
// zh-CN: 把 src/extension.ts 打成 dist/extension.js (扩展宿主用的 CommonJS): `node esbuild.mjs` 用于打包 (压缩),
// `node esbuild.mjs --dev` 带 source map. autojs6-companion 库也一并打入 (伴生包路线图 Q41 A, T47). 它是 ES 模块, 其
// version.js 经 `createRequire(import.meta.url)` 读取 package.json, CommonJS bundle 做不到; 下面的插件把版本号写成常量,
// 若还有别的 `import.meta` 留在 bundle 里则打包失败.

import * as esbuild from 'esbuild';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

const dev = process.argv.includes('--dev');
const require = createRequire(import.meta.url);
const companionManifest = require.resolve('autojs6-companion/package.json');
const companionDir = realpathSync(path.dirname(companionManifest));
const companionVersion = JSON.parse(readFileSync(companionManifest, 'utf8')).version;
const versionModule = path.join(companionDir, 'dist', 'version.js');

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** @type {esbuild.Plugin} */
const companionVersionPlugin = {
    name: 'autojs6-companion-version',
    setup(build) {
        build.onLoad({ filter: /[\\/]version\.js$/ }, args => {
            if (!same(realpathSync(args.path), versionModule)) return undefined;
            return { contents: `export const VERSION = ${JSON.stringify(companionVersion)};\n`, loader: 'js' };
        });
    },
};

const result = await esbuild.build({
    entryPoints: [ 'src/extension.ts' ],
    bundle: true,
    outfile: 'dist/extension.js',
    external: [ 'vscode' ],
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    minify: !dev,
    sourcemap: dev,
    legalComments: 'none',
    plugins: [ companionVersionPlugin ],
    logLevel: 'warning',
});

const leftovers = result.warnings.filter(w => w.id === 'empty-import-meta');
if (leftovers.length > 0) {
    console.error(`bundle: import.meta left in ${leftovers.map(w => w.location?.file).join(', ')}`);
    process.exit(1);
}
console.log(`bundle: dist/extension.js (autojs6-companion ${companionVersion}${dev ? ', dev' : ''})`);
