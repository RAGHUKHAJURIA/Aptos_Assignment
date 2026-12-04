import { scorePlan } from '../src/services/allocation-service.js';

const compareId=(a,b)=>Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8'));
export function greedyBaseline(cart,nodes) {
  const lines=[];
  const nearest=[...nodes].sort((a,b)=>a.distanceKm-b.distanceKm||compareId(a.nodeId,b.nodeId));
  for(const {skuId,quantity} of [...cart].sort((a,b)=>compareId(a.skuId,b.skuId))) {
    let left=quantity;
    for(const node of nearest) {
      const take=Math.min(left,node.capacities[skuId]??0);
      if(take>0) lines.push({nodeId:node.nodeId,skuId,quantity:take});
      left-=take;
      if(!left) break;
    }
    if(left) return null;
  }
  return {lines,...scorePlan(lines,nodes)};
}
