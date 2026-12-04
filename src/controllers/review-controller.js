import { getOrder,getReservation,listInventory,listRecentActivity } from '../models/review-model.js';
import { jsonView } from '../views/json-view.js';

export function createReviewController(pool) {
  return {
    inventory:async(req,res)=>jsonView.success(res,200,await listInventory(pool,req.query)),
    activity:async(req,res)=>jsonView.success(res,200,await listRecentActivity(pool,req.query)),
    reservation:async(req,res)=>jsonView.success(res,200,await getReservation(pool,req.params.id)),
    order:async(req,res)=>jsonView.success(res,200,await getOrder(pool,req.params.id))
  };
}
