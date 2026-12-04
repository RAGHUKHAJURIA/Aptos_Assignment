import { checkout,normalizeCheckout } from '../services/checkout-service.js';
import { jsonView } from '../views/json-view.js';

export function createCheckoutController(pool) {
  return async function createCheckout(req,res,next) {
    const request=normalizeCheckout(req.body,req.get('Idempotency-Key'));
    const controller=new AbortController();
    const close=()=>controller.abort();
    res.on('close',close);
    try {
      const result=await checkout(pool,request,controller.signal);
      if (!res.destroyed) jsonView.success(res,result.status,result.body);
    } catch(error) {
      if (!controller.signal.aborted) return next(error);
    } finally { res.off('close',close); }
  };
}
