import { Router } from 'express';
import { createReservationController } from '../controllers/reservation-controller.js';

export function createReservationRoutes(pool) {
  const router=Router();
  router.post('/reservations',createReservationController(pool));
  return router;
}
