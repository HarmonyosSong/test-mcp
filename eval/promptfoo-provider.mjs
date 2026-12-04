// promptfoo 自带转译器不解析跨目录 NodeNext 的 .js→.ts 映射（provider import ../runtime/src/config.js 会 404），
// 薄壳先注册 tsx 的 ESM loader 再加载真正的 TS provider。集成事实见 README「promptfoo 集成事实」。
import { register } from 'tsx/esm/api';

register();

const mod = await import('./promptfoo-provider.ts');
export default mod.default;
