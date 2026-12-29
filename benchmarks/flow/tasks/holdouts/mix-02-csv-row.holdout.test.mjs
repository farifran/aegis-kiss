import assert from 'node:assert/strict';import test from 'node:test';import {parseCsvRow} from '../src/index.mjs';
test('holdout',()=>{
 assert.deepEqual(parseCsvRow(''),['']);
 assert.deepEqual(parseCsvRow('a,,c,'),['a','','c','']);
 assert.deepEqual(parseCsvRow('"a,b",c'),['a,b','c']);
 assert.deepEqual(parseCsvRow('"a""b",c'),['a"b','c']);
 assert.deepEqual(parseCsvRow(' a , b '),[' a ',' b ']);
 assert.deepEqual(parseCsvRow('a"b,c'),['a"b','c']);
 assert.deepEqual(parseCsvRow('""'),['']);
 assert.deepEqual(parseCsvRow('"a",'),['a','']);
 assert.deepEqual(parseCsvRow('a\\,b'),['a\\','b']);
 assert.throws(()=>parseCsvRow(1),TypeError);
 assert.throws(()=>parseCsvRow('"abc'),SyntaxError);
 assert.throws(()=>parseCsvRow('"a"x,b'),SyntaxError);
});
