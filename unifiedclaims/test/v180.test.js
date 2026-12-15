'use strict';
// 1.8.0: ранее созданные претензии не затираются новыми (периодическое создание претензий)
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppDatabase } = require('../src/db/appDatabase');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uc180-'));
  const db = new AppDatabase(path.join(dir, 'x.sqlite'));
  try { return fn(db); } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
function seed(db) {
  const sid = db.saveSupplier({ name: 'ГБУ Тест' });
  const cid = db.saveConsumer({ full_name: 'Иванов Иван', email: 'a@b.ru' });
  db.db.prepare('INSERT INTO contracts(consumer_id,supplier_id,contract_number,kp_number,debt,penalty) VALUES(?,?,?,?,?,?)').run(cid, sid, 'Д-1', 'К-1', 100, 10);
  return db.listContracts(cid)[0].id;
}

test('1.8.0: id и номер претензии не используются повторно после удаления', () => withDb((db) => {
  const ct = seed(db);
  const a = db.createClaim({ contract_id: ct });
  const refA = db.getClaim(a).claim_ref;
  db.deleteClaims([a]);
  const b = db.createClaim({ contract_id: ct });
  assert.ok(b > a, 'новый id должен быть больше удалённого');
  assert.notEqual(db.getClaim(b).claim_ref, refA);
}));

test('1.8.0: новая претензия по тому же договору не меняет прежнюю (отправленную)', () => withDb((db) => {
  const ct = seed(db);
  const old = db.createClaim({ contract_id: ct });
  db.db.prepare("UPDATE claims SET status='sent', document_docx='x.docx', document_pdf='x.pdf' WHERE id=?").run(old);
  const res = db.createClaimsBulk([ct]);
  assert.equal(res.created.length, 1);
  assert.notEqual(res.created[0], old);
  const kept = db.getClaim(old);
  assert.equal(kept.status, 'sent');
  assert.equal(kept.document_pdf, 'x.pdf');
  assert.equal(db.contractClaims(ct).length, 2);
}));

test('1.8.0: счётчик id поднимается по папкам с файлами', () => withDb((db) => {
  const ct = seed(db);
  db.raiseClaimSeq(40);
  assert.equal(db.createClaim({ contract_id: ct }), 41);
}));
