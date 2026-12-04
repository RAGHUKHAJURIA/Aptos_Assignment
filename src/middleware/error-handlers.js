import { HttpError } from '../errors/http-error.js';
import { jsonView } from '../views/json-view.js';

export function notFoundHandler(req,res) {
  return jsonView.error(res,404,'NOT_FOUND','Route not found.');
}
export function errorHandler(error,req,res,next) {
  if (res.headersSent) return next(error);
  if (error instanceof HttpError)
    return jsonView.error(res,error.status,error.code,error.message);
  if (error.type==='entity.parse.failed' || error.type==='entity.too.large')
    return jsonView.error(res,400,'INVALID_REQUEST','Provide valid JSON up to 32kb.');
  console.error('Request failed',{method:req.method,path:req.path,code:error.code,message:error.message,stack:error.stack});
  return jsonView.error(res,503,'SERVICE_UNAVAILABLE','Request could not complete; retry with the same key.');
}
