import test from 'node:test';
import assert from 'node:assert/strict';
import { optimizeAllocation, scorePlan } from '../src/services/allocation-service.js';

const node = (nodeId,distanceKm,capacities) => ({nodeId,distanceKm,capacities});
const line = (nodeId,skuId,quantity=1) => ({nodeId,skuId,quantity});
const run = (cart,nodes,hold,maxStates) => optimizeAllocation({cart,nodes,hold,maxStates});

test('W2 alone beats the closer W1 plus S7',()=>{
  const cart=['A','B','C'].map(skuId=>({skuId,quantity:1}));
  const nodes=[node('W1',10,{A:1,B:1}),node('S7',5,{C:1}),node('W2',40,{A:1,B:1,C:1})];
  const result=run(cart,nodes,[line('W1','A'),line('W1','B'),line('S7','C')]);
  assert.equal(result.shipmentCount,1);
  assert.equal(result.distanceKm,40);
  assert.deepEqual(result.lines,['A','B','C'].map(skuId=>line('W2',skuId)));
  assert.equal(result.optimalityProven,true);
});

test('distance, stable IDs, quantity splitting, and safety capacities',()=>{
  const cart=[{skuId:'A',quantity:3}];
  const nodes=[node('Z',8,{A:2}),node('A',8,{A:2}),node('B',30,{A:3})];
  const hold=[line('A','A',2),line('Z','A',1)];
  assert.deepEqual(run(cart,nodes,hold).lines,[line('B','A',3)]);
  const noSingle=nodes.slice(0,2);
  assert.deepEqual(run(cart,noSingle,hold).lines,hold);
  assert.deepEqual(run(cart,[...noSingle].reverse(),hold).lines,hold);
  const protectedNodes=[node('A',2,{A:1}),node('B',3,{A:2})];
  assert.deepEqual(run(cart,protectedNodes,[line('A','A'),line('B','A',2)]).lines,[line('A','A'),line('B','A',2)]);
  assert.throws(()=>run(cart,[node('A',0,{A:1})],hold),/not feasible/);
  assert.throws(()=>run(cart,[node('A',NaN,{A:3})],[line('A','A',3)]),/Invalid distance/);
});

test('equal shipment counts choose lower total distance, then stable node IDs',()=>{
  const cart=[{skuId:'A',quantity:1},{skuId:'B',quantity:1}];
  const nodes=[node('Z',20,{A:1}),node('B',3,{B:1}),node('A',3,{A:1}),node('C',3,{B:1})];
  const hold=[line('Z','A'),line('B','B')];
  const expected=[line('A','A'),line('B','B')];
  assert.deepEqual(run(cart,nodes,hold).lines,expected);
  assert.deepEqual(run(cart,[...nodes].reverse(),hold).lines,expected);
});

test('bounded search keeps a feasible hold and does not claim proof',()=>{
  const cart=[{skuId:'A',quantity:1},{skuId:'B',quantity:1}];
  const nodes=[node('A',10,{A:1}),node('B',10,{B:1}),node('C',50,{A:1,B:1})];
  const hold=[line('A','A'),line('B','B')];
  const result=run(cart,nodes,hold,1);
  assert.deepEqual(result.lines,hold);
  assert.equal(result.optimalityProven,false);
  assert.equal(result.exploredStates,1);
});

test('completed search agrees with exhaustive subsets on small deterministic fixtures',()=>{
  const cart=[{skuId:'A',quantity:2},{skuId:'B',quantity:1}];
  const hold=[line('N1','A'),line('N2','A'),line('N2','B')];
  for(let mask=0;mask<16;mask++) {
    const nodes=[node('N1',5,{A:1}),node('N2',7,{A:1,B:1}),
      node('N3',2,{A:mask&1?2:1,B:mask&2?1:0}),node('N4',9,{A:mask&4?2:0,B:mask&8?1:0})];
    const actual=run(cart,nodes,hold,10000);
    assert.equal(actual.optimalityProven,true);
    const feasible=[];
    for(let subset=1;subset<1<<nodes.length;subset++) {
      const chosen=nodes.filter((_,i)=>subset&(1<<i));
      if(cart.some(({skuId,quantity})=>chosen.reduce((sum,n)=>sum+(n.capacities[skuId]??0),0)<quantity)) continue;
      feasible.push({count:chosen.length,distance:chosen.reduce((sum,n)=>sum+n.distanceKm,0)});
    }
    const minCount=Math.min(...feasible.map(f=>f.count));
    const minDistance=Math.min(...feasible.filter(f=>f.count===minCount).map(f=>f.distance));
    assert.equal(actual.shipmentCount,minCount);
    assert.equal(actual.distanceKm,minDistance);
    assert.equal(scorePlan(actual.lines,nodes).distanceKm,minDistance);
  }
});
