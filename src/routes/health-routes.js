import { Router } from 'express';
import { createHealthController, describeReplica } from '../controllers/health-controller.js';

export function createHealthRoutes(pool) {
  const router=Router();
  router.get('/',describeReplica);
  router.get('/ready',createHealthController(pool));
  return router;
}
