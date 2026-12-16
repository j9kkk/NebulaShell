// 跨子模块共享的可变状态。
// 焦点/布局修订号与"最近一次 resize 尺寸"缓存原来都是单体文件里的裸 let/const,
// 拆分后多个子模块都要读写。用容器对象 + WeakMap 导出,调用方才能就地自增
// (ESM 的导入绑定是只读的,裸 let 无法被别的模块 ++)。
export const focusState = { revision: 0 };
export const lastResize = new WeakMap();
// 命令采集批次表:inline(开始/推进采集)与 features(AI 命令块提交)共用。
export const commandCollections = new WeakMap();
