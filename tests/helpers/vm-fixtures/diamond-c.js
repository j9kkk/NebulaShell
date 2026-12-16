import { state, bump } from './diamond-d.js';
export const bumpC = () => {
  bump();
  return state.count;
};
