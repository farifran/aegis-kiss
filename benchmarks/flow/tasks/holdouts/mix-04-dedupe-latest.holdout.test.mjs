import assert from 'node:assert/strict';import test from 'node:test';import {dedupeLatest} from '../src/index.mjs';
test('holdout',()=>{
 const a1={id:'a',updatedAt:1,v:1},b={id:'b',updatedAt:5},a2={id:'a',updatedAt:3,v:2};
 assert.deepEqual(dedupeLatest([a1,b,a2]),[a2,b]);
 const x={id:'x',updatedAt:2,v:1},y={id:'x',updatedAt:2,v:2};
 assert.deepEqual(dedupeLatest([x,y]),[y]);
 assert.deepEqual(dedupeLatest([]),[]);
 assert.equal(dedupeLatest([{id:1,updatedAt:1},{id:'1',updatedAt:9}]).length,2);
 assert.equal(dedupeLatest([{id:'',updatedAt:1}]).length,1);
 const inp=[a1,b]; dedupeLatest(inp); assert.deepEqual(inp,[a1,b]);
 assert.throws(()=>dedupeLatest('x'),TypeError);
 assert.throws(()=>dedupeLatest([null]),TypeError);
 assert.throws(()=>dedupeLatest([{id:'a',updatedAt:NaN}]),TypeError);
 assert.throws(()=>dedupeLatest([{updatedAt:1}]),TypeError);
});
