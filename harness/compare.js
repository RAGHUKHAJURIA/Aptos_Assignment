import { optimizeAllocation, DEFAULT_MAX_STATES } from '../src/services/allocation-service.js';
import { greedyBaseline } from './greedy-baseline.js';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const node=(nodeId,distanceKm,available,safetyStock={})=>({nodeId,distanceKm,available,safetyStock});
export const comparisonFixtures=[
  ...Array.from({length:5},(_,i)=>({name:`W2-example-${i+1}`,
    cart:[{skuId:'A',quantity:1},{skuId:'B',quantity:1},{skuId:'C',quantity:1}],
    nodes:[node('W1',10,{A:1,B:1}),node('S7',5,{C:1}),node('W2',40,{A:1,B:1,C:1})]})),
  {name:'agree-single',cart:[{skuId:'A',quantity:2}],nodes:[node('A',5,{A:3},{A:1}),node('B',20,{A:2})]},
  {name:'equal-count-distance',cart:[{skuId:'A',quantity:1},{skuId:'B',quantity:1}],
    nodes:[node('A',30,{A:1}),node('B',10,{B:1}),node('C',5,{A:1})]},
  {name:'multi-unit-split',cart:[{skuId:'A',quantity:3},{skuId:'B',quantity:2}],
    nodes:[node('A',2,{A:1,B:1}),node('B',4,{A:2,B:1}),node('C',50,{A:3,B:2})]},
  {name:'infeasible',cart:[{skuId:'A',quantity:3}],nodes:[node('A',1,{A:1})]}
];

export function comparePlanners(fixtures=comparisonFixtures,maxStates) {
  const metrics={feasible:0,excluded:0,greedy:{split:0,shipments:0,distanceKm:0},
    optimized:{split:0,shipments:0,distanceKm:0},budgetLimited:0,maxStates:maxStates??DEFAULT_MAX_STATES};
  for(const input of fixtures) {
    const {cart}=structuredClone(input);
    // Both planners receive the same sellable snapshot derived from raw stock.
    const nodes=input.nodes.map(({nodeId,distanceKm,available,safetyStock})=>({nodeId,distanceKm,
      capacities:Object.fromEntries(Object.entries(available).map(([sku,amount])=>
        [sku,amount-(safetyStock[sku]??0)]))}));
    const hold=greedyBaseline(structuredClone(cart),structuredClone([...nodes].sort((a,b)=>a.nodeId<b.nodeId?-1:1)));
    if(!hold) { metrics.excluded++;continue; }
    const greedy=greedyBaseline(structuredClone(cart),structuredClone(nodes));
    const optimized=optimizeAllocation({cart:structuredClone(cart),nodes:structuredClone(nodes),hold:hold.lines,maxStates});
    metrics.feasible++;
    for(const [name,plan] of [['greedy',greedy],['optimized',optimized]]) {
      metrics[name].split+=Number(plan.shipmentCount>1);
      metrics[name].shipments+=plan.shipmentCount;
      metrics[name].distanceKm+=plan.distanceKm;
    }
    metrics.budgetLimited+=Number(!optimized.optimalityProven);
  }
  for(const name of ['greedy','optimized']) metrics[name].splitRate=metrics[name].split/metrics.feasible;
  return metrics;
}

if(process.argv[1] && fileURLToPath(import.meta.url)===resolve(process.argv[1])) {
  const m=comparePlanners();
  console.log(`Feasible carts: ${m.feasible}; excluded infeasible: ${m.excluded}`);
  for(const name of ['greedy','optimized']) console.log(`${name}: split-shipment ${m[name].split}/${m.feasible} = ${m[name].splitRate.toFixed(4)}; shipments ${m[name].shipments}; total distance ${m[name].distanceKm} km`);
  console.log(`Search state bound: ${m.maxStates}; budget-limited searches: ${m.budgetLimited}`);
  if(m.optimized.splitRate>m.greedy.splitRate) process.exitCode=1;
}
