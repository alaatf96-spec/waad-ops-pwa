import test from 'node:test';
import assert from 'node:assert/strict';
import { TEACHER_ROSTER, RETIRED_STAFF, STAFF_ID_MERGES, staffIdentityRoster } from '../src/data/roster.js';

test('active assembly roster retires t38 and adds Ahmad Sharaf / Walid Sharara on fresh IDs', () => {
  assert.equal(TEACHER_ROSTER.some((p) => p.id === 't38'), false);
  assert.equal(TEACHER_ROSTER.some((p) => /nihma/i.test(p.name)), false);

  const sharaf = TEACHER_ROSTER.find((p) => p.name === 'Ahmad Sharaf');
  const sharara = TEACHER_ROSTER.find((p) => p.name === 'Walid Sharara');
  assert.deepEqual(sharaf, { id: 't52', name: 'Ahmad Sharaf', role: 'teacher' });
  assert.deepEqual(sharara, { id: 't53', name: 'Walid Sharara', role: 'teacher' });
  assert.notEqual(sharaf.id, 't38');
  assert.notEqual(sharara.id, 't38');
});

test('retired t38 stays reserved for Nihma Almawla and is not merged onto a new teacher', () => {
  assert.deepEqual(RETIRED_STAFF, [{ id: 't38', name: 'Nihma Almawla', role: 'teacher' }]);
  assert.equal(STAFF_ID_MERGES.t38, undefined);
  assert.equal(staffIdentityRoster().find((p) => p.id === 't38').name, 'Nihma Almawla');
});

test('other boys-school staff entries stay unchanged', () => {
  assert.equal(TEACHER_ROSTER.find((p) => p.id === 't01').name, 'Rayan Ashgan');
  assert.equal(TEACHER_ROSTER.find((p) => p.id === 't37').name, 'Nasir Malik');
  assert.equal(TEACHER_ROSTER.find((p) => p.id === 't39').name, 'Omar Abdouni');
  assert.equal(TEACHER_ROSTER.find((p) => p.id === 't51').name, 'Ahmad Kharbatli');
  assert.equal(TEACHER_ROSTER.some((p) => p.id === 't42'), false);
  const ids = TEACHER_ROSTER.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
});
