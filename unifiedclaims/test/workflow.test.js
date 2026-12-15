'use strict';
require('./helpers/sqlite-shim');
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const {AppDatabase}=require('../src/db/appDatabase');
test('claim workflow is tied to contract and requires preview before approval/send',()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'uc-'));const db=new AppDatabase(path.join(dir,'x.sqlite'));try{
 const sid=db.saveSupplier({name:'ГБУ Тест'});const cid=db.saveConsumer({full_name:'Иванов Иван',email:'ivanov@example.org'});db.addContract({consumer_id:cid,supplier_id:sid,contract_number:'Д-1',kp_number:'КП-1',premises_address:'ул. Тестовая, 1'});const contract=db.listContracts(cid)[0];const claim=db.createClaim({contract_id:contract.id,debt:100,penalty:5,period:'2026'});assert.equal(db.getClaim(claim).total,105);assert.throws(()=>db.approveClaim(claim),/предпросмотр/i);db.markPreviewed(claim);db.approveClaim(claim);assert.equal(db.getClaim(claim).status,'approved');
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}});
