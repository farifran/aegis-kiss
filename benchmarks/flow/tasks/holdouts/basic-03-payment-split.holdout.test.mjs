import assert from 'node:assert/strict';
import test from 'node:test';
import {splitPayment} from '../src/index.mjs';
test('largest remainder tie by position',()=>{assert.deepEqual(splitPayment(100,[1,1,1]),[34,33,33]);assert.deepEqual(splitPayment(101,[1,1,1]),[34,34,33]);});
test('weighted',()=>{assert.deepEqual(splitPayment(1000,[2,3,5]),[200,300,500]);assert.deepEqual(splitPayment(10,[3,1]),[8,2]);});
test('zero weight never gets remainder',()=>{assert.deepEqual(splitPayment(5,[1,0,1]),[3,0,2]);assert.deepEqual(splitPayment(0,[1,2]),[0,0]);});
test('fractional weights sum exact',()=>{const r=splitPayment(97,[0.5,1.5,2.25]);assert.equal(r.reduce((a,b)=>a+b,0),97);assert.deepEqual(r,[11,34,52]);});
test('errors',()=>{assert.throws(()=>splitPayment(-1,[1]),RangeError);assert.throws(()=>splitPayment(10.5,[1]),RangeError);assert.throws(()=>splitPayment(10,[]),RangeError);assert.throws(()=>splitPayment(10,[0,0]),RangeError);assert.throws(()=>splitPayment(10,[1,-1]),RangeError);});
