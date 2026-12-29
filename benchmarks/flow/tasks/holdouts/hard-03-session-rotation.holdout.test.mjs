
import assert from 'node:assert/strict';import test from 'node:test';import {rotateSession} from '../src/index.mjs';
const F=(c='a',p=[],r=false,e=1000)=>({currentId:c,previousIds:p,revoked:r,expiresAtMs:e});
test('holdout',()=>{
 assert.deepEqual(rotateSession(F(),'a',10),{status:'rotated',family:F('a:next',['a'])});
 assert.equal(rotateSession(F('a:next',['a']),'a:next',10).family.currentId,'a:next:next');
 assert.deepEqual(rotateSession(F('b',['a']),'a',10),{status:'reuse_detected',family:F('b',['a'],true)});
 // reuse wins over expiry
 assert.equal(rotateSession(F('b',['a'],false,100),'a',500).status,'reuse_detected');
 assert.deepEqual(rotateSession(F(),'zz',10),{status:'unknown',family:F()});
 assert.deepEqual(rotateSession(F(),'a',1000),{status:'expired',family:F()});
 assert.equal(rotateSession(F(),'a',999).status,'rotated');
 assert.deepEqual(rotateSession(F('b',['a'],true),'a',10),{status:'revoked',family:F('b',['a'],true)});
 const f=F();rotateSession(f,'a',10);assert.deepEqual(f,F());
 for(const [fam,t,n] of [[F('a',['a']),'a',1],[F('a',['x','x']),'a',1],[F(''),'a',1],[F(),'','1'],[F(),'a',1.5],[null,'a',1]])
  assert.throws(()=>rotateSession(fam,t,n),TypeError);
});
