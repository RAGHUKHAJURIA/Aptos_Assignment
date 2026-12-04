import express from 'express';
import { normalizeCart, HttpError } from './cart.js';
import { reserve } from './reservations.js';
import { checkout, normalizeCheckout } from './checkout.js';
export function createApp(pool) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.get('/ready', async (req, res) => {
    try { await pool.query('SELECT 1'); res.json({ ready: true }); }
    catch { res.status(503).json({ ready: false }); }
  });
  app.post('/reservations', async (req, res) => {
    const cart = normalizeCart(req.body, req.get('Idempotency-Key'));
    const result = await reserve(pool, cart);
    res.status(result.status).json(result.body);
  });
  app.post('/checkout', async (req,res) => {
    const request=normalizeCheckout(req.body,req.get('Idempotency-Key'));
    const controller=new AbortController();
    const close=()=>controller.abort();
    res.on('close',close);
    try {
      const result=await checkout(pool,request,controller.signal);
      if (!res.destroyed) res.status(result.status).json(result.body);
    } catch(error) { if (!controller.signal.aborted) throw error; }
    finally { res.off('close',close); }
  });
  app.use((req,res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found.' } }));
  app.use((error,req,res,next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError)
      return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large')
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Provide valid JSON up to 32kb.' } });
    console.error('Request failed', { method: req.method, path: req.path, code: error.code, message: error.message, stack: error.stack });
    res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Request could not complete; retry with the same key.' } });
  });
  return app;
}
