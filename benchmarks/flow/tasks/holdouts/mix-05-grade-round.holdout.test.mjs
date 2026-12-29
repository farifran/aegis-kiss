import assert from 'node:assert/strict';import test from 'node:test';import {finalGrade} from '../src/index.mjs';
test('holdout',()=>{
 assert.equal(finalGrade([{score:7.25,weight:1}]),7.3);
 assert.equal(finalGrade([{score:7.24,weight:1}]),7.2);
 assert.equal(finalGrade([{score:10,weight:1},{score:0,weight:1}]),5);
 assert.equal(finalGrade([{score:9,weight:3},{score:6,weight:1}]),8.3);
 assert.equal(finalGrade([{score:6.66,weight:1},{score:6.67,weight:1}]),6.7);
 assert.equal(finalGrade([{score:7.15,weight:2},{score:7.35,weight:2}]),7.3);
 assert.throws(()=>finalGrade([]),RangeError);
 assert.throws(()=>finalGrade([{score:11,weight:1}]),RangeError);
 assert.throws(()=>finalGrade([{score:5,weight:0}]),RangeError);
 assert.throws(()=>finalGrade('x'),TypeError);
 assert.throws(()=>finalGrade([{score:NaN,weight:1}]),TypeError);
});
