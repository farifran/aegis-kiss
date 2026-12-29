
import assert from 'node:assert/strict';import test from 'node:test';import {retentionDecision} from '../src/index.mjs';
const D=86400000,Y=365*D,M=30*D;
const R=(c,extra={})=>({createdAtMs:0,legalHold:false,category:c,consentWithdrawnAtMs:null,...extra});
test('holdout',()=>{
 assert.deepEqual(retentionDecision(R('billing'),5*Y-1),{action:'keep',reason:'within_retention'});
 assert.deepEqual(retentionDecision(R('billing'),5*Y),{action:'anonymize',reason:'retention_expired'});
 assert.deepEqual(retentionDecision(R('support'),2*Y),{action:'anonymize',reason:'retention_expired'});
 assert.deepEqual(retentionDecision(R('marketing'),6*M-1),{action:'keep',reason:'within_retention'});
 assert.deepEqual(retentionDecision(R('marketing'),6*M),{action:'purge',reason:'retention_expired'});
 assert.deepEqual(retentionDecision(R('marketing',{consentWithdrawnAtMs:10}),20),{action:'purge',reason:'consent_withdrawn'});
 assert.deepEqual(retentionDecision(R('billing',{consentWithdrawnAtMs:10}),20),{action:'keep',reason:'legal_retention'});
 assert.deepEqual(retentionDecision(R('billing',{consentWithdrawnAtMs:10}),5*Y),{action:'anonymize',reason:'retention_expired'});
 assert.deepEqual(retentionDecision(R('marketing',{legalHold:true,consentWithdrawnAtMs:10}),99*Y),{action:'keep',reason:'legal_hold'});
 for(const [r,n] of [[R('x'),1],[R('billing',{legalHold:'yes'}),1],[R('billing',{consentWithdrawnAtMs:50}),10],[R('billing'),-1],[null,1]])
  assert.throws(()=>retentionDecision(r,n),TypeError);
});
