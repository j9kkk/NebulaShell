// import fakeDefault from './dep.js'
/* import { missing } from './dep.js' */
import './side.js';
import { val, helper } from './dep.js';

export const result = `${val}:${helper()}`;
