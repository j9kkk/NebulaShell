import { readA } from './cycle-b.js';
export const tagA = 'A';
export const probe = () => tagA + readA();
