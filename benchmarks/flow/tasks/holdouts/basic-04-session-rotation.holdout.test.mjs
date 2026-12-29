import assert from 'node:assert/strict';
import test from 'node:test';
import {createSessions} from '../src/index.mjs';
test('rotate invalidates old, new works',()=>{const s=createSessions();const a=s.issue('u1');const b=s.rotate(a);assert.ok(b&&b!==a);assert.equal(s.validate(b),'u1');});
test('reuse of rotated token revokes family',()=>{const s=createSessions();const a=s.issue('u1');const b=s.rotate(a);assert.equal(s.validate(a),null);assert.equal(s.validate(b),null);assert.equal(s.rotate(b),null);});
test('reuse via rotate revokes family',()=>{const s=createSessions();const a=s.issue('u1');const b=s.rotate(a);assert.equal(s.rotate(a),null);assert.equal(s.validate(b),null);});
test('unknown token revokes nothing, families independent',()=>{const s=createSessions();const a=s.issue('u1');const c=s.issue('u1');const d=s.issue('u2');assert.equal(s.validate('nope'),null);const b=s.rotate(a);s.validate(a);assert.equal(s.validate(c),'u1');assert.equal(s.validate(d),'u2');});
test('revokeUser and errors',()=>{const s=createSessions();const a=s.issue('u1');const d=s.issue('u2');s.revokeUser('u1');assert.equal(s.validate(a),null);assert.equal(s.validate(d),'u2');assert.throws(()=>s.issue(''),TypeError);assert.throws(()=>s.revokeUser(1),TypeError);});
