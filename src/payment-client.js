export async function providerCall(order, {url,timeoutMs}) {
  let path,body;
  if (order.state==='PAYMENT_PENDING') {
    path='/charges/'+order.charge_id;
    body={orderId:order.id,reservationId:order.reservation_id,amount:order.amount,currency:order.currency};
  } else if (order.state==='PAYMENT_UNKNOWN') path='/charges/'+order.charge_id;
  else if (order.state==='REFUND_PENDING') {
    path='/refunds/'+order.refund_id;
    body={chargeId:order.charge_id,amount:order.amount};
  } else return {status:'FULFIL'};
  try {
    const response=await fetch(url+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(timeoutMs)});
    if (!response.ok) return {status:'UNKNOWN',reason:'provider HTTP '+response.status};
    const result=await response.json();
    const allowed=order.state==='REFUND_PENDING'?['REFUNDED']:['APPROVED','DECLINED','NO_CHARGE','PENDING'];
    return allowed.includes(result.status)?result:{status:'UNKNOWN',reason:'unrecognized provider result'};
  } catch(error) { return {status:'UNKNOWN',reason:'provider '+error.name}; }
}
