import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCart, planHold } from '../src/services/cart-service.js';
test('normalization merges, sorts, and rejects invalid quantities and totals', () => {
  const cart = normalizeCart({ lines: [{ skuId:'B',quantity:1 },{ skuId:'A',quantity:1 },{ skuId:'A',quantity:2 }] }, 'key');
  assert.deepEqual(cart.lines, [{skuId:'A',quantity:3},{skuId:'B',quantity:1}]);
  assert.equal(cart.fingerprint, normalizeCart({lines:[{skuId:'A',quantity:3},{skuId:'B',quantity:1}]},'other').fingerprint);
  for (const q of [0,-1,1.5,'1',null,2147483648]) assert.throws(() => normalizeCart({lines:[{skuId:'A',quantity:q}]},'k'));
  assert.throws(() => normalizeCart({lines:[{skuId:'A',quantity:2147483647},{skuId:'A',quantity:1}]},'k'));
});
test('planner splits capacity while protecting safety stock', () => {
  assert.deepEqual(planHold([{skuId:'A',quantity:3}],[
    {node_id:'N1',sku_id:'A',available:3,safety_stock:2},
    {node_id:'N2',sku_id:'A',available:5,safety_stock:1}
  ]),[{nodeId:'N1',skuId:'A',quantity:1},{nodeId:'N2',skuId:'A',quantity:2}]);
});

test('canonical stock order matches UTF-8 C collation for non-ASCII nodes', () => {
  const nodes = ['\uE000','\u{10000}'];
  const rows = nodes.flatMap(node_id => ['A','B'].map(sku_id => ({node_id,sku_id,available:1,safety_stock:0})));
  assert.deepEqual(planHold([{skuId:'B',quantity:2},{skuId:'A',quantity:2}],rows).map(l=>[l.nodeId,l.skuId]),
    [[nodes[0],'A'],[nodes[0],'B'],[nodes[1],'A'],[nodes[1],'B']]);
});
