import express from 'express';
import { errorHandler, notFoundHandler } from './middleware/error-handlers.js';
import { createHealthRoutes } from './routes/health-routes.js';
import { createReservationRoutes } from './routes/reservation-routes.js';
import { createCheckoutRoutes } from './routes/checkout-routes.js';
import { createReviewRoutes } from './routes/review-routes.js';
import { createDemoScenarioRoutes } from './routes/demo-scenario-routes.js';
export function createApp(pool) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.use(createHealthRoutes(pool));
  app.use(createReservationRoutes(pool));
  app.use(createCheckoutRoutes(pool));
  app.use(createReviewRoutes(pool));
  if(process.env.SCENARIO_FIXTURES==='1') app.use(createDemoScenarioRoutes(pool));
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
