
import assert from 'node:assert/strict';import test from 'node:test';import {applyPayment} from '../src/index.mjs';
const S=(b=0,p=[],r=0)=>({balanceCents:b,processedIds:p,refundsCents:r});
test('holdout',()=>{
 assert.deepEqual(applyPayment(S(),{id:'a',type:'charge',amountCents:500}),{state:S(500,['a']),status:'applied'});
 assert.deepEqual(applyPayment(S(500,['a']),{id:'a',type:'charge',amountCents:999}),{state:S(500,['a']),status:'duplicate'});
 assert.deepEqual(applyPayment(S(500,['a']),{id:'a',type:'refund',amountCents:1,originalId:'a'}).status,'duplicate');
 assert.deepEqual(applyPayment(S(500,['a']),{id:'r1',type:'refund',amountCents:200,originalId:'a'}),{state:S(300,['a','r1'],200),status:'applied'});
 // refund rejected: original unknown, not recorded, retry same id can succeed later
 let x=applyPayment(S(500,['a']),{id:'r2',type:'refund',amountCents:100,originalId:'zz'});
 assert.equal(x.status,'rejected');assert.deepEqual(x.state,S(500,['a']));
 assert.equal(applyPayment(x.state,{id:'r2',type:'refund',amountCents:100,originalId:'a'}).status,'applied');
 // over-refund vs net balance
 assert.equal(applyPayment(S(300,['a','r1'],200),{id:'r3',type:'refund',amountCents:301,originalId:'a'}).status,'rejected');
 assert.equal(applyPayment(S(300,['a','r1'],200),{id:'r3',type:'refund',amountCents:300,originalId:'a'}).state.balanceCents,0);
 assert.equal(applyPayment(S(500,['a']),{id:'r4',type:'refund',amountCents:1,originalId:'r4'}).status,'rejected');
 assert.equal(applyPayment(S(500,['a']),{id:'r5',type:'refund',amountCents:1}).status,'rejected');
 const s=S(500,['a']);const y=applyPayment(s,{id:'b',type:'charge',amountCents:1});
 assert.deepEqual(s,S(500,['a']));assert.notEqual(y.state,s);assert.notEqual(y.state.processedIds,s.processedIds);
 for(const e of [{id:'',type:'charge',amountCents:1},{id:'x',type:'charge',amountCents:0},{id:'x',type:'charge',amountCents:1.5},{id:'x',type:'charge',amountCents:-1},{id:'x',type:'xfer',amountCents:1},{id:1,type:'charge',amountCents:1}])assert.throws(()=>applyPayment(S(),e),TypeError);
 for(const st of [S(-1),S(0,['a','a']),S(0,[],-1),{balanceCents:1.5,processedIds:[],refundsCents:0},null])assert.throws(()=>applyPayment(st,{id:'a',type:'charge',amountCents:1}),TypeError);
});
