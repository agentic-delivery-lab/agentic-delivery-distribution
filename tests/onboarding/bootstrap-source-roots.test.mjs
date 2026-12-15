import assert from 'node:assert/strict';
import test from 'node:test';
import { requireSourceRoots } from '../../bootstrap/src/bootstrap-admission.mjs';

test('controller metadata and accepted validation tool can use separate immutable checkouts', () => {
  const roots = { controlPlaneRoot: '/controller-record', validationToolRoot: '/accepted-tool',
    architectureRoot: '/architecture', primitivesRoot: '/primitives' };
  const selected = requireSourceRoots(roots);
  roots.validationToolRoot = '/changed-after-selection';
  assert.equal(selected.controlPlaneRoot, '/controller-record');
  assert.equal(selected.validationToolRoot, '/accepted-tool');
  assert.ok(Object.isFrozen(selected));
});

test('legacy source roots use the controller checkout for the validation tool', () => {
  const selected = requireSourceRoots({ controlPlaneRoot: '/controller', architectureRoot: '/architecture', primitivesRoot: '/primitives' });
  assert.equal(selected.validationToolRoot, '/controller');
  assert.throws(() => requireSourceRoots({ ...selected, validationToolRoot: '' }), /validation tool/i);
});
