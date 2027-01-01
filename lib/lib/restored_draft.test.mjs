import assert from 'node:assert/strict';
import { acceptField, briefPullOnly, buildSystemDraft, correctField, hostOrientation, pendingFields, sealDraft } from './restored_draft.mjs';

const d = buildSystemDraft('Corrigir payment ledger em src/pay.mjs sem tocar auth');
assert.equal(d.fields.risk, 'high');
assert.deepEqual(d.fields.authorizedFiles, ['src/pay.mjs']);
assert.equal(sealDraft(d, 'human').code, 'DRAFT_FIELDS_NOT_EXPLICIT'); // stamp hole fixed
for (const f of Object.keys(d.fields)) acceptField(d, f);
assert.equal(sealDraft(d, 'model').code, 'SEAL_REQUIRES_HUMAN');
assert.equal(sealDraft(d, 'human').ok, true);

const d2 = buildSystemDraft('ajustar texto');
correctField(d2, 'scope', /** @type {any} */ (['ajustar texto do botão']));
assert.equal(d2.provenance['scope'], 'model-corrected');
assert.ok(pendingFields(d2).includes('risk'));

const o = hostOrientation(/** @type {any} */ ({ demand: 'x', draft: d2, paths: ['lib/a.mjs'], state: { head: '74378da' } }));
assert.equal(o.nextAction, 'accept-or-correct-each-draft-field');
assert.deepEqual(o.briefPaths, ['lib/a.mjs']);
assert.equal(/** @type {any} */ (o.state).head, '74378da');
assert.ok(!briefPullOnly(['lib/a.mjs']).includes('exemplo'));
console.log('restored_draft: 10/10 ok');
