import assert from 'node:assert/strict';
import test from 'node:test';
import {mergeIntervals} from '../src/index.mjs';
test('touching and transitive',()=>{assert.deepEqual(mergeIntervals([[5,7],[1,2],[2,3],[3,5],[10,10]]),[[1,7],[10,10]]);});
test('contained and numeric sort',()=>{assert.deepEqual(mergeIntervals([[100,101],[9,20],[10,11],[-5,-1.5]]),[[-5,-1.5],[9,20],[100,101]]);});
test('no mutation',()=>{const a=[[2,3],[1,2]];const r=mergeIntervals(a);assert.deepEqual(a,[[2,3],[1,2]]);r[0][0]=99;assert.equal(a[1][0],1);});
test('empty single',()=>{assert.deepEqual(mergeIntervals([]),[]);assert.deepEqual(mergeIntervals([[4,4]]),[[4,4]]);});
test('errors',()=>{assert.throws(()=>mergeIntervals('x'),TypeError);assert.throws(()=>mergeIntervals([[1]]),TypeError);assert.throws(()=>mergeIntervals([[1,NaN]]),TypeError);assert.throws(()=>mergeIntervals([[3,2]]),RangeError);});
