import assert from 'node:assert/strict';import test from 'node:test';import {pageWindow} from '../src/index.mjs';
test('holdout',()=>{
 assert.deepEqual(pageWindow(1,7),[1,2,3,4,5,6,7]);
 assert.deepEqual(pageWindow(1,8),[1,2,3,4,5,'...',8]);
 assert.deepEqual(pageWindow(4,10),[1,2,3,4,5,'...',10]);
 assert.deepEqual(pageWindow(5,10),[1,'...',4,5,6,'...',10]);
 assert.deepEqual(pageWindow(6,10),[1,'...',5,6,7,'...',10]);
 assert.deepEqual(pageWindow(7,10),[1,'...',6,7,8,9,10]);
 assert.deepEqual(pageWindow(10,10),[1,'...',6,7,8,9,10]);
 assert.deepEqual(pageWindow(5,9),[1,'...',4,5,6,'...',9]);
 assert.deepEqual(pageWindow(3,8),[1,2,3,4,5,'...',8]);
 for(const [c,t] of [[0,5],[6,5],[1,0],[1.5,5],[1,5.5]]) assert.throws(()=>pageWindow(c,t),RangeError);
});
