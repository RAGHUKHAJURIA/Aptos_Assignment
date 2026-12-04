import { Router } from 'express';
import { createDemoScenarioController,getDemoScenarioStatus } from '../controllers/demo-scenario-controller.js';

export function createDemoScenarioRoutes(pool) {
  const router=Router();
  router.post('/__demo/scenario',createDemoScenarioController(pool));
  router.get('/__demo/scenario',async(req,res)=>res.json(await getDemoScenarioStatus(pool)));
  return router;
}
