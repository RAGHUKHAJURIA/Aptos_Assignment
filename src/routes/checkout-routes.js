import { Router } from 'express';
import { createCheckoutController } from '../controllers/checkout-controller.js';

export function createCheckoutRoutes(pool) {
  const router=Router();
  router.post('/checkout',createCheckoutController(pool));
  return router;
}
