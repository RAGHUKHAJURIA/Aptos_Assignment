import { normalizeCart } from '../services/cart-service.js';
import { reserve } from '../models/reservation-model.js';
import { jsonView } from '../views/json-view.js';

export function createReservationController(pool) {
  return async function createReservation(req,res) {
    const cart=normalizeCart(req.body,req.get('Idempotency-Key'));
    const result=await reserve(pool,cart);
    jsonView.success(res,result.status,result.body);
  };
}
