import assert from 'node:assert/strict';
import test from 'node:test';
import {createCache} from '../src/index.mjs';
test('ttl exact expiry',()=>{let t=0;const c=createCache({capacity:3,ttlMs:100,now:()=>t});c.set('a',1);t=99;assert.equal(c.get('a'),1);t=100;assert.equal(c.get('a'),undefined);assert.equal(c.has('a'),false);assert.equal(c.size(),0);});
test('get refreshes lru not ttl',()=>{let t=0;const c=createCache({capacity:2,ttlMs:1000,now:()=>t});c.set('a',1);c.set('b',2);c.get('a');c.set('c',3);assert.equal(c.has('b'),false);assert.equal(c.has('a'),true);});
test('set refreshes ttl and lru',()=>{let t=0;const c=createCache({capacity:2,ttlMs:100,now:()=>t});c.set('a',1);t=90;c.set('a',2);t=150;assert.equal(c.get('a'),2);t=190;assert.equal(c.has('a'),false);});
test('expired purged before lru eviction',()=>{let t=0;const c=createCache({capacity:2,ttlMs:100,now:()=>t});c.set('a',1);t=50;c.set('b',2);t=120;c.set('c',3);assert.equal(c.has('b'),true);assert.equal(c.has('c'),true);assert.equal(c.size(),2);});
test('undefined value and errors',()=>{const c=createCache({capacity:1,ttlMs:10,now:()=>0});c.set('',undefined);assert.equal(c.has(''),true);assert.throws(()=>createCache({capacity:0,ttlMs:10}),RangeError);assert.throws(()=>createCache({capacity:1,ttlMs:NaN}),RangeError);assert.throws(()=>c.get(1),TypeError);});
