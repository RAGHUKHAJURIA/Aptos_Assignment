import { Router } from 'express';
import { createHealthController } from '../controllers/health-controller.js';

export function createHealthRoutes(pool) {
  const router=Router();
  router.get('/ready',createHealthController(pool));
  return router;
}
