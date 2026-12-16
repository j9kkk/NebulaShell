export const state = { count: 0 };
export const loads = (globalThis.__vmDiamondDLoads = (globalThis.__vmDiamondDLoads || 0) + 1);
export const bump = () => {
  state.count += 1;
  return state.count;
};
