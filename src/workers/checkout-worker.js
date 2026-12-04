import { claimWork, applyResult } from '../models/checkout-model.js';
import { providerCall } from '../integrations/payment-client.js';
import { readAllocationProposal } from '../models/allocation-model.js';

export function startCheckoutWorker(pool, {replica, url, leaseMs=10000, timeoutMs=1500, intervalMs=100, capacity=2, afterProvider}={}) {
  if (!url) throw new Error('PAYMENT_URL is required');
  let stopped=false,timer,active=Promise.resolve();
  const controller=new AbortController();
  async function slot() {
    let claim;
    try {
      claim=await claimWork(pool,replica,leaseMs);
      if (!claim) return;
      // Claim transaction has committed. No database client is held during provider I/O.
      const outcome=await providerCall(claim,{url,timeoutMs});
      if (afterProvider) await afterProvider(claim,outcome,controller.signal);
      if (claim.state==='PAID') outcome.proposal=await readAllocationProposal(pool,claim);
      await applyResult(pool,claim,outcome,Math.min(2000,100*2**Math.min(claim.attempts,5)));
    } catch(error) {
      // Leave durable work and its lease intact. A later claimant retries safely.
      console.error(JSON.stringify({orderId:claim?.id,replica,state:claim?.state,reason:error.message}));
    }
  }
  async function sweep() {
    try { await Promise.all(Array.from({length:capacity},()=>slot())); }
    finally { if (!stopped) timer=setTimeout(schedule,intervalMs); }
  }
  function schedule() { active=sweep(); }
  schedule();
  return async()=>{stopped=true;clearTimeout(timer);controller.abort();await active;};
}
