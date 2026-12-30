
import assert from 'node:assert/strict';import test from 'node:test';import {migratePermissions} from '../src/index.mjs';
test('holdout',()=>{
 assert.deepEqual(migratePermissions({}),{});
 assert.deepEqual(migratePermissions({a:['read'],b:['write'],c:['admin'],d:['owner'],e:['none']}),
  {a:['view'],b:['edit','view'],c:['edit','manage','view'],d:['edit','manage','own','view']});
 assert.deepEqual(migratePermissions({a:['read','read','write']}),{a:['edit','view']});
 assert.deepEqual(Object.keys(migratePermissions({z:['read'],a:['none'],m:['write']})),['z','m']);
 const inp={a:['write']};migratePermissions(inp);assert.deepEqual(inp,{a:['write']});
 for(const bad of [{a:['superuser']},{a:['none','read']},{a:'read'},{'':['read']},[],null,'x',{a:[1]}])
  assert.throws(()=>migratePermissions(bad),TypeError);
});
