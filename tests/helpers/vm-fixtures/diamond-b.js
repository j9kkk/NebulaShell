import { state, bump } from './diamond-d.js';
export const bumpB = () => {
  bump();
  return state.count;
};
