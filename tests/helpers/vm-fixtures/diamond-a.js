import { bumpB } from './diamond-b.js';
import { bumpC } from './diamond-c.js';
import { state, loads } from './diamond-d.js';
export const first = bumpB();
export const second = bumpC();
export const shared = state.count === 2;
export const dLoads = loads;
