export const jsonView = {
  success(res,status,body) { return res.status(status).json(body); },
  error(res,status,code,message) { return res.status(status).json({error:{code,message}}); },
  readiness(res,ready) { return res.status(ready?200:503).json({ready}); }
};
