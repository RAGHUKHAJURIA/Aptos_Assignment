// Pure snapshot search. No database, clock, or payment state belongs here.
export const DEFAULT_MAX_STATES = 10000;
const compareId = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const lineOrder = (a, b) => compareId(a.nodeId, b.nodeId) || compareId(a.skuId, b.skuId);

export function scorePlan(lines, nodes) {
  const used = [...new Set(lines.filter(line => line.quantity > 0).map(line => line.nodeId))].sort(compareId);
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const distanceKm = used.reduce((sum, id) => {
    if (!byId.has(id)) throw new Error(`Missing distance for node ${id}`);
    return sum + byId.get(id).distanceKm;
  }, 0);
  return { shipmentCount: used.length, distanceKm, nodeIds: used };
}

function better(a, b) {
  if (!b) return true;
  if (a.shipmentCount !== b.shipmentCount) return a.shipmentCount < b.shipmentCount;
  if (a.distanceKm !== b.distanceKm) return a.distanceKm < b.distanceKm;
  for (let i = 0; i < a.nodeIds.length; i++) {
    const order = compareId(a.nodeIds[i], b.nodeIds[i]);
    if (order) return order < 0;
  }
  return false;
}

export function validatePlan(cart, nodes, lines) {
  const demand = new Map(cart.map(line => [line.skuId, line.quantity]));
  const capacities = new Map(nodes.map(node => [node.nodeId, node.capacities]));
  const totals = new Map();
  const assigned = new Set();
  for (const line of lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0 || !demand.has(line.skuId) || !capacities.has(line.nodeId)) return false;
    const key = JSON.stringify([line.nodeId, line.skuId]);
    if (assigned.has(key) || line.quantity > (capacities.get(line.nodeId)[line.skuId] ?? 0)) return false;
    assigned.add(key);
    totals.set(line.skuId, (totals.get(line.skuId) ?? 0) + line.quantity);
  }
  return lines.length > 0 && [...demand].every(([sku, quantity]) => totals.get(sku) === quantity);
}

function construct(cart, subset) {
  const lines = [];
  // For a fixed subset, take each SKU from the nearest node, then stable ID.
  const nearest = [...subset].sort((a, b) => a.distanceKm - b.distanceKm || compareId(a.nodeId, b.nodeId));
  for (const { skuId, quantity } of cart) {
    let left = quantity;
    for (const node of nearest) {
      const take = Math.min(left, node.capacities[skuId] ?? 0);
      if (take > 0) lines.push({ nodeId: node.nodeId, skuId, quantity: take });
      left -= take;
      if (!left) break;
    }
    if (left) return null;
  }
  return lines.sort(lineOrder);
}

export function optimizeAllocation({ cart, nodes, hold, maxStates = DEFAULT_MAX_STATES }) {
  if (!Number.isInteger(maxStates) || maxStates < 1) throw new Error('maxStates must be a positive integer');
  if (!cart.length || cart.some(line => !Number.isSafeInteger(line.quantity) || line.quantity < 1)) throw new Error('Invalid cart');
  const candidates = [...nodes].map(node => {
    if (!Number.isFinite(node.distanceKm) || node.distanceKm < 0) throw new Error(`Invalid distance for node ${node.nodeId}`);
    return node;
  }).sort((a, b) => compareId(a.nodeId, b.nodeId));
  if (new Set(candidates.map(n => n.nodeId)).size !== candidates.length) throw new Error('Duplicate node');
  if (!validatePlan(cart, candidates, hold)) throw new Error('Current hold is not feasible in snapshot');
  let plan = [...hold].sort(lineOrder);
  let score = scorePlan(plan, candidates);
  let exploredStates = 0;
  let optimalityProven = true;
  const selected = [];
  function visit(start, slots) {
    if (exploredStates >= maxStates) { optimalityProven = false; return; }
    exploredStates++;
    if (slots === 0) {
      const proposed = construct(cart, selected);
      if (proposed && validatePlan(cart, candidates, proposed)) {
        const proposedScore = scorePlan(proposed, candidates);
        if (better(proposedScore, score)) { plan = proposed; score = proposedScore; }
      }
      return;
    }
    if (candidates.length - start < slots) return;
    // Even all remaining nodes cannot cover this SKU: no descendant is feasible.
    if (cart.some(({ skuId, quantity }) => selected.reduce((n, node) => n + (node.capacities[skuId] ?? 0), 0) +
      candidates.slice(start).reduce((n, node) => n + (node.capacities[skuId] ?? 0), 0) < quantity)) return;
    for (let index = start; index <= candidates.length - slots; index++) {
      if (exploredStates >= maxStates) { optimalityProven = false; break; }
      selected.push(candidates[index]);
      visit(index + 1, slots - 1);
      selected.pop();
    }
  }
  for (let size = 1; size <= score.shipmentCount; size++) {
    visit(0, size);
    if (!optimalityProven) break;
  }
  return { lines: plan, shipmentCount: score.shipmentCount, distanceKm: score.distanceKm,
    exploredStates, optimalityProven };
}
