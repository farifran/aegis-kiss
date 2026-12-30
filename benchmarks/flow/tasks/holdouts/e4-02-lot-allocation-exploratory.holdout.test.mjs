import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace);
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
const lot=(lotId,quantity,reservedQuantity,expiryDate,receivedDate,warehouseActive=true,warehouseId='W1')=>({sku:'SKU-9',lotId,warehouseId,quantity,reservedQuantity,expiryDate,receivedDate,warehouseActive});
test('FEFO, eligibility, reserved stock and consumption across lines', () => {
  const result=mod.allocateOrder({ asOfDate:'2026-12-26', lines:[{sku:'SKU-9',quantity:7},{sku:'SKU-9',quantity:4}], lots:[
    lot('LATE',20,0,'2027-03-01','2026-11-01'),
    lot('EXPIRED',20,0,'2026-12-25','2026-11-01'),
    lot('INACTIVE',20,0,'2026-12-26','2026-11-01',false,'W2'),
    lot('B-TIE',5,2,'2027-01-10','2026-12-02'),
    lot('A-TIE',5,1,'2027-01-10','2026-12-02'),
    lot('EARLY',4,1,'2026-12-26','2026-12-20'),
  ]});
  assert.deepEqual(result,{allocations:[
    {sku:'SKU-9',lotId:'EARLY',warehouseId:'W1',quantity:3},
    {sku:'SKU-9',lotId:'A-TIE',warehouseId:'W1',quantity:4},
    {sku:'SKU-9',lotId:'B-TIE',warehouseId:'W1',quantity:3},
    {sku:'SKU-9',lotId:'LATE',warehouseId:'W1',quantity:1},
  ],shortages:[]});
});
test('shortage after eligible stock only', () => {
  assert.deepEqual(mod.allocateOrder({asOfDate:'2026-12-26',lines:[{sku:'SKU-9',quantity:10}],lots:[lot('ONLY',6,2,'2027-01-01','2026-12-01'),lot('OLD',99,0,'2026-12-01','2026-11-01')]}),{allocations:[{sku:'SKU-9',lotId:'ONLY',warehouseId:'W1',quantity:4}],shortages:[{sku:'SKU-9',quantity:6}]});
});
