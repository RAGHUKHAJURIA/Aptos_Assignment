import { Router } from 'express';
import { createReviewController } from '../controllers/review-controller.js';

export function createReviewRoutes(pool) {
  const router=Router();
  const controller=createReviewController(pool);
  router.get('/inventory',controller.inventory);
  router.get('/activity',controller.activity);
  router.get('/reservations/:id',controller.reservation);
  router.get('/orders/:id',controller.order);
  return router;
}
