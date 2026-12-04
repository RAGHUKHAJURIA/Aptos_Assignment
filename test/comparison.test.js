import test from 'node:test';
import assert from 'node:assert/strict';
import { comparePlanners } from '../harness/compare.js';

test('same feasible fixtures show strict split improvement over nearest-SKU greedy',()=>{
  const result=comparePlanners();
  assert.equal(result.feasible,8);
  assert.equal(result.excluded,1);
  assert.ok(result.optimized.splitRate<result.greedy.splitRate);
  assert.equal(result.budgetLimited,0);
  assert.ok(result.optimized.shipments<result.greedy.shipments);
  console.log(JSON.stringify(result));
});
