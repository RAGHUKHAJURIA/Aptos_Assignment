import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {
  Activity,ArrowDownLeft,ArrowLeftRight,ArrowRight,Boxes,Check,ChevronDown,Clock3,Copy,Database,
  ExternalLink,FileCode2,FlaskConical,House,LoaderCircle,Menu,PackageCheck,Play,RefreshCw,Search,
  ShieldCheck,ShoppingBag,Terminal,Truck,Wifi,WifiOff,X
} from 'lucide-react';
import acceptance from './data/acceptance.json';
import {apiRequest,curlCommand,directApiPorts,equalJson,makeKey,readHistory,readShared,replicaName,saveHistory,secondsRemaining} from './api.js';

const pages=[
  {id:'overview',label:'Overview',icon:House},
  {id:'reserve',label:'Reserve & Checkout',icon:ShoppingBag},
  {id:'inventory',label:'Inventory',icon:Boxes},
  {id:'scenarios',label:'Scenario Lab',icon:FlaskConical},
  {id:'explorer',label:'API Explorer',icon:FileCode2}
];
const fmt=value=>Number(value??0).toLocaleString();
const dateTime=value=>value?new Date(value).toLocaleString(): '—';
const byNode=lines=>Object.entries((lines??[]).reduce((groups,line)=>{
  (groups[line.nodeId]??=[]).push(line);return groups;
},{}));
const terminalStates=new Set(['CONFIRMED','PAYMENT_DECLINED','PAYMENT_FAILED','REFUNDED']);
const errorGuidance={OUT_OF_STOCK:'The full cart could not be held. No partial reservation was created.',
  IDEMPOTENCY_CONFLICT:'This key belongs to a different request. Keep the original payload or start with a new key.',
  RESERVATION_EXPIRED:'The hold expired and the inventory worker released it.',
  RESERVATION_CLAIMED:'A checkout already owns or completed this reservation.',
  PAYMENT_DECLINED:'The provider declined the payment. The hold has been released.',
  PAYMENT_FAILED:'The provider confirmed that no charge occurred. The hold has been released.',
  REFUNDED:'Fulfilment failed after payment; the provider confirmed a refund and the hold was released.',
  CHECKOUT_PENDING:'The durable checkout may still be processing. Retry with the same key.'};

function useLiveData(active) {
  const [inventory,setInventory]=useState(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),[source,setSource]=useState('');
  const pending=useRef(false);
  const refresh=useCallback(async(signal)=>{
    if(document.visibilityState==='hidden'||pending.current) return;
    pending.current=true;setLoading(true);
    try {const result=await readShared('/inventory?limit=200',signal);if(result.status!==200) throw new Error(`Inventory returned HTTP ${result.status}`);setInventory(result.body);setSource(replicaName(result.target));setError('');}
    catch(e){if(e.name!=='AbortError') setError(e.message);}
    finally {pending.current=false;setLoading(false);}
  },[]);
  useEffect(()=>{
    if(!active) return;
    const controller=new AbortController();
    const update=()=>{if(document.visibilityState==='visible') refresh(controller.signal);};
    update();document.addEventListener('visibilitychange',update);
    const timer=setInterval(update,5000);
    return ()=>{controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',update);};
  },[active,refresh]);
  return {inventory,loading,error,source,refresh};
}

function useRecentActivity(active) {
  const [activity,setActivity]=useState(null),[error,setError]=useState('');
  const pending=useRef(false);
  useEffect(()=>{
    if(!active)return;
    let live=true;const controller=new AbortController();
    const update=async()=>{
      if(document.visibilityState==='hidden'||pending.current)return;
      pending.current=true;
      try{const result=await readShared('/activity?limit=8',controller.signal);
        if(result.status!==200)throw new Error(`Activity returned HTTP ${result.status}`);
        if(live){setActivity(result.body);setError('');}
      }catch(e){if(live&&e.name!=='AbortError')setError(e.message);}
      finally{pending.current=false;}
    };
    update();const timer=setInterval(update,5000);
    document.addEventListener('visibilitychange',update);
    return()=>{live=false;controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',update);};
  },[active]);
  return {activity,error};
}

function useReplicaHealth() {
  const [health,setHealth]=useState({a:null,b:null});
  useEffect(()=>{
    let live=true,controller;
    const update=async()=>{
      if(document.visibilityState==='hidden') return;
      controller?.abort();controller=new AbortController();
      const checks=await Promise.all(['a','b'].map(async target=>{
        try {const result=await apiRequest(target,'GET','/ready',undefined,undefined,controller.signal);return [target,result.status===200&&result.body?.ready===true];}
        catch{return [target,false];}
      }));
      if(live) setHealth(Object.fromEntries(checks));
    };
    update();const timer=setInterval(update,12000);
    document.addEventListener('visibilitychange',update);
    return ()=>{live=false;controller?.abort();clearInterval(timer);document.removeEventListener('visibilitychange',update);};
  },[]);
  return health;
}

function Status({value,label}) {
  const ready=value===true;
  return <span className={`status ${value===null?'status-loading':ready?'status-good':'status-bad'}`}>
    <span className="status-dot" aria-hidden="true" />{label}: {value===null?'checking':ready?'ready':'unavailable'}
  </span>;
}
function IconButton({children,label,onClick,disabled=false,variant=''}) {
  return <button className={`button ${variant}`} type="button" aria-label={label} onClick={onClick} disabled={disabled}>{children}</button>;
}
function Notice({tone='info',children}) {return <div className={`notice notice-${tone}`} role={tone==='danger'?'alert':'status'}>{children}</div>;}
function PageTitle({eyebrow,title,description,action}) {
  return <div className="page-title"><div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p className="muted">{description}</p></div>{action}</div>;
}
function Metric({label,value,detail,icon:Icon}) {
  return <article className="metric-card"><div className="metric-head"><span>{label}</span><span className="metric-icon"><Icon size={17}/></span></div><strong className="metric-value">{value}</strong><span className="metric-detail">{detail}</span></article>;
}
function Card({title,subtitle,action,children,className=''}) {
  return <section className={`card ${className}`}><div className="card-heading"><div><h2>{title}</h2>{subtitle&&<p className="muted small">{subtitle}</p>}</div>{action}</div>{children}</section>;
}
function CopyButton({value,label='Copy'}) {
  const [done,setDone]=useState(false);
  const copy=async()=>{try{await navigator.clipboard.writeText(String(value));setDone(true);setTimeout(()=>setDone(false),1300);}catch{setDone(false);}};
  return <button className="button button-quiet button-small" onClick={copy} type="button"><Copy size={14}/>{done?'Copied':label}</button>;
}
function Empty({icon:Icon=Database,title,children}) {
  return <div className="empty"><span className="empty-icon"><Icon size={22}/></span><strong>{title}</strong><p>{children}</p></div>;
}
function StockTable({rows,compact=false}) {
  if(!rows?.length) return <Empty title="No inventory rows">Seed the demo data, then refresh this view.</Empty>;
  return <div className="table-wrap"><table><thead><tr><th>SKU</th><th>Fulfilment node</th><th>Initial</th><th>Available</th><th>Safety stock <span className="help" title="Units held back from online sale">ⓘ</span></th><th>Sellable</th><th>Reserved</th><th>Sold</th></tr></thead><tbody>
    {rows.map(row=><tr key={`${row.nodeId}:${row.skuId}`}><td className="mono strong">{row.skuId}</td><td>{row.nodeId}</td><td className="numeric">{fmt(row.initial)}</td><td className="numeric">{fmt(row.available)}</td><td className="numeric muted">{fmt(row.safetyStock)}</td><td className="numeric"><strong>{fmt(row.sellable)}</strong></td><td className="numeric">{fmt(row.reserved)}</td><td className="numeric">{fmt(row.sold)}</td></tr>)}
  </tbody></table></div>;
}

function Overview({data,activity,onNavigate}) {
  return <>
    <PageTitle eyebrow="SYSTEM OVERVIEW" title="Inventory at a glance" description="Live stock from PostgreSQL and readiness from both API replicas."/>
    {data.error&&<Notice tone="danger">Live inventory is unavailable: {data.error}</Notice>}
    <div className="metric-grid">
      <Metric label="Sellable units" value={fmt(data.inventory?.summary.sellable)} detail="Available less protected safety stock" icon={Boxes}/>
      <Metric label="Reserved" value={fmt(data.inventory?.summary.reserved)} detail="Owned by active holds and checkouts" icon={Clock3}/>
      <Metric label="SKUs" value={fmt(data.inventory?.summary.skus)} detail={`${fmt(data.inventory?.summary.nodes)} fulfilment nodes`} icon={PackageCheck}/>
      <Metric label="Sold" value={fmt(data.inventory?.summary.sold)} detail="Confirmed shipment allocations" icon={Truck}/>
    </div>
    <div className="two-col overview-grid">
      <Card title="Live inventory" subtitle={`Source: shared PostgreSQL via ${data.source||'API'}${data.inventory?.refreshedAt?` · Updated ${dateTime(data.inventory.refreshedAt)}`:''}`} action={<button className="button button-quiet button-small" onClick={()=>data.refresh()}><RefreshCw size={14}/>Refresh</button>}>
        {data.loading&&!data.inventory?<div className="loading"><LoaderCircle className="spin"/>Loading inventory…</div>:<StockTable rows={data.inventory?.rows?.slice(0,6)} compact/>}
        <button className="text-link" onClick={()=>onNavigate('inventory')}>Browse all inventory <ArrowRight size={15}/></button>
      </Card>
      <div className="stack">
        <Card title="Recent reservations" subtitle={`Live from PostgreSQL · Refreshes every 5 seconds${activity.activity?.refreshedAt?` · ${dateTime(activity.activity.refreshedAt)}`:''}`}>
          {activity.error&&<Notice tone="danger">Recent activity is unavailable: {activity.error}</Notice>}
          {!activity.activity&&!activity.error?<div className="loading"><LoaderCircle className="spin"/>Loading activity…</div>:null}
          {activity.activity?.rows.length===0?<p className="muted small">No reservations yet. Create one in the UI, Postman, or curl.</p>:null}
          {activity.activity?.rows.map(row=><div className="activity-row" key={row.reservationId}>
            <div><strong>{row.reservationState.replaceAll('_',' ')}</strong><small>{dateTime(row.createdAt)} · {row.orderState?`Order ${row.orderState.replaceAll('_',' ')}`:'No checkout yet'}</small><code>{row.reservationId}</code></div>
            <CopyButton value={row.reservationId} label="Copy ID"/>
          </div>)}
          <p className="muted tiny">Paste a reservation ID into Reserve & Checkout to follow its order.</p>
        </Card>
        <Card title="Start with an action" subtitle="Every write uses the real API and a displayed idempotency key.">
          <div className="action-list">
            <button className="action-row" onClick={()=>onNavigate('reserve')}><span className="action-icon"><ShoppingBag size={18}/></span><span><strong>Reserve a cart</strong><small>Hold inventory and check out across replicas</small></span><ArrowRight size={16}/></button>
            <button className="action-row" onClick={()=>onNavigate('inventory')}><span className="action-icon"><Boxes size={18}/></span><span><strong>Explore inventory</strong><small>Inspect available, reserved, sold, and protected units</small></span><ArrowRight size={16}/></button>
            <button className="action-row" onClick={()=>onNavigate('scenarios')}><span className="action-icon"><FlaskConical size={18}/></span><span><strong>Run a guided scenario</strong><small>Exercise replay, expiry, payment, or allocation</small></span><ArrowRight size={16}/></button>
          </div>
        </Card>
        <Card title="Recorded acceptance run" subtitle={`Seed ${acceptance.seed} · ${acceptance.date} · ${acceptance.skus} SKUs · ${fmt(acceptance.initialSellable)} initial sellable units`}>
          <div className="recorded-grid"><div><strong>{fmt(acceptance.checkoutCalls)}</strong><span>checkout HTTP calls</span></div><div><strong>{fmt(acceptance.peakConcurrency)}</strong><span>peak concurrency</span></div></div>
          <p className="small muted">5,000 total calls and measured concurrency are separate values. This is a recorded local run, not live traffic.</p>
          <div className="recorded-foot"><span><Check size={15}/> {acceptance.regressions.passed} regressions · {acceptance.replays} replays · {acceptance.cleanupSeconds.toFixed(1)}s cleanup</span><button className="text-link" onClick={()=>onNavigate('scenarios')}>Run acceptance from terminal <ArrowRight size={15}/></button></div>
        </Card>
      </div>
    </div>
  </>;
}

function Countdown({expiresAt,onExpired}) {
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{const t=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(t);},[]);
  const left=secondsRemaining(expiresAt,now);
  useEffect(()=>{if(left===0) onExpired?.();},[left,onExpired]);
  return <span className={`countdown ${left<60?'countdown-warn':''}`}><Clock3 size={15}/>{left===0?'deadline passed':`${Math.floor(left/60)}:${String(left%60).padStart(2,'0')} remaining`}</span>;
}
function ResponsePanel({response,request}) {
  if(!response) return null;
  const code=response.body?.error?.code;
  const ok=response.status>=200&&response.status<300;
  return <div className="response-panel" aria-live="polite">
    <div className="response-head"><span className={`http-code ${ok?'http-ok':response.status>=500?'http-warn':'http-error'}`}>HTTP {response.status}</span><span className="muted small">{response.elapsedMs} ms · {replicaName(response.target)}</span>{request?.key&&<CopyButton value={request.key} label="Copy key"/>}</div>
    {code&&<Notice tone={response.status>=500?'warn':'info'}><strong>{code}</strong> · {errorGuidance[code]??response.body.error.message}</Notice>}
    <pre className="code-block">{JSON.stringify(response.body,null,2)}</pre>
  </div>;
}
function GroupedLines({lines,title='Held quantities'}) {
  if(!lines?.length) return <p className="muted small">No shipment lines recorded.</p>;
  return <div className="line-groups"><p className="small strong">{title}</p>{byNode(lines).map(([node,items])=><div className="node-group" key={node}><div className="node-label"><span className="node-mark"/>{node}</div>{items.map((line,i)=><div className="line-row" key={`${line.skuId}:${i}`}><span>{line.skuId}</span><span className="mono">× {line.quantity}</span></div>)}</div>)}</div>;
}
function ReservationPage({data,history,setHistory,onNavigate}) {
  const rows=data.inventory?.rows??[];
  const skus=[...new Set(rows.map(row=>row.skuId))].sort();
  const [filter,setFilter]=useState(''),[skuId,setSkuId]=useState(''),[quantity,setQuantity]=useState(1),[lines,setLines]=useState([]);
  const [replica,setReplica]=useState('a'),[checkoutReplica,setCheckoutReplica]=useState('b');
  const [reservationKey,setReservationKey]=useState(()=>makeKey('reserve')),[checkoutKey,setCheckoutKey]=useState(()=>makeKey('checkout'));
  const [customReservationKey,setCustomReservationKey]=useState(false),[customCheckoutKey,setCustomCheckoutKey]=useState(false);
  const [busy,setBusy]=useState(''),[reservation,setReservation]=useState(null),[checkoutResult,setCheckoutResult]=useState(null),[order,setOrder]=useState(null),[error,setError]=useState('');
  const [reservationRequest,setReservationRequest]=useState(null),[checkoutRequest,setCheckoutRequest]=useState(null),[reservationStatus,setReservationStatus]=useState(null);
  const [trackedId,setTrackedId]=useState('');
  const watchPending=useRef(false);
  const shown=skus.filter(id=>id.toLowerCase().includes(filter.toLowerCase())).slice(0,30);
  const units=lines.reduce((sum,line)=>sum+line.quantity,0);
  const addLine=()=>{if(!skuId||!Number.isInteger(Number(quantity))||Number(quantity)<1)return;setLines(old=>{const found=old.find(line=>line.skuId===skuId);return found?old.map(line=>line.skuId===skuId?{...line,quantity:line.quantity+Number(quantity)}:line):[...old,{skuId,quantity:Number(quantity)}];});setQuantity(1);};
  const saveResponse=(entry,response)=>{const saved={...entry,response:{status:response.status,body:response.body},at:new Date().toISOString()};setHistory(saveHistory(saved));return saved;};
  const reserveCart=async()=>{
    setBusy('reserve');setError('');setCheckoutResult(null);setOrder(null);
    const body={lines:lines.map(line=>({skuId:line.skuId,quantity:line.quantity}))};
    const request={method:'POST',path:'/reservations',body,key:reservationKey,target:replica};setReservationRequest(request);
    setHistory(saveHistory({...request,at:new Date().toISOString(),response:null}));
    try {
      const result=await apiRequest(replica,request.method,request.path,body,request.key);
      saveResponse(request,result);
      if(result.status===201){setReservation(result.body);setReservationStatus(null);setCheckoutRequest(null);setCheckoutKey(makeKey('checkout'));setTrackedId(result.body.reservationId);setLines([]);data.refresh();}
      else setError(errorGuidance[result.body?.error?.code]??result.body?.error?.message??'Reservation failed.');
    } catch(e){setError(e.message);}
    finally {setBusy('');}
  };
  const sendCheckout=async(key=checkoutKey,target=checkoutReplica)=>{
    if(!reservation)return;
    setBusy('checkout');setError('');
    const body={reservationId:reservation.reservationId};
    const request={method:'POST',path:'/checkout',body,key,target};setCheckoutRequest(request);
    setHistory(saveHistory({...request,at:new Date().toISOString(),response:null}));
    try {
      const result=await apiRequest(target,request.method,request.path,body,key);
      saveResponse(request,result);setCheckoutResult(result);
      const orderId=result.body?.orderId??reservationStatus?.order?.id??reservation.order?.id;
      if(orderId){const latest=await apiRequest(target,'GET',`/orders/${orderId}`);if(latest.status===200)setOrder(latest.body);}
      if(result.status>=500){setError('The durable checkout may still be processing. Retry with the same key; do not start a new checkout.');}
      else if(result.status>=400)setError(errorGuidance[result.body?.error?.code]??result.body?.error?.message??'Checkout failed.');
      else setError('');
    } catch(e){setError(`${e.message} Keep this key and retry the same checkout.`);}
    finally {setBusy('');}
  };
  const refreshReservation=useCallback(async(signal)=>{
    if(!reservation?.reservationId||document.visibilityState==='hidden'||watchPending.current)return;
    watchPending.current=true;
    try {
      const res=await readShared(`/reservations/${reservation.reservationId}`,signal);
      if(res.status===200){setReservationStatus(res.body);if(res.body.order?.id){const o=await readShared(`/orders/${res.body.order.id}`,signal);if(o.status===200)setOrder(o.body);}}
    } catch {} finally {watchPending.current=false;}
  },[reservation?.reservationId]);
  useEffect(()=>{if(!reservation)return;const controller=new AbortController();const update=()=>refreshReservation(controller.signal);update();const timer=setInterval(update,5000);document.addEventListener('visibilitychange',update);return()=>{controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',update);};},[reservation?.reservationId,refreshReservation]);
  const onExpired=useCallback(()=>refreshReservation(),[refreshReservation]);
  const trackReservation=async()=>{
    const id=trackedId.trim();
    if(!id)return;
    setBusy('track');setError('');
    try{const result=await readShared(`/reservations/${encodeURIComponent(id)}`);
      if(result.status!==200)throw new Error(result.body?.error?.message??`Reservation lookup returned HTTP ${result.status}`);
      setReservation({reservationId:result.body.id,expiresAt:result.body.expiresAt,lines:result.body.lines});
      setReservationStatus(result.body);setOrder(null);setCheckoutResult(null);setCheckoutRequest(null);setCheckoutKey(makeKey('checkout'));
      if(result.body.order?.id){const latest=await readShared(`/orders/${result.body.order.id}`);if(latest.status===200)setOrder(latest.body);}
    }catch(e){setError(e.message);}finally{setBusy('');}
  };
  const adjustKey=(setter,custom,setCustom,prefix)=>{setCustom(!custom);if(custom)setter(makeKey(prefix));};
  return <>
    <PageTitle eyebrow="LIVE TRANSACTION" title="Reserve & checkout" description="Create a real hold, route checkout through the other replica, and inspect persisted stock and order state."/>
    {error&&<Notice tone={checkoutResult?.status>=500?'warn':'info'}>{error}</Notice>}
    <Card title="Follow an existing reservation" subtitle="Paste an ID from Postman or curl. Its stock, expiry, payment state, and shipments refresh from PostgreSQL.">
      <div className="track-row"><label className="field"><span>Reservation ID</span><input value={trackedId} onChange={e=>setTrackedId(e.target.value)} placeholder="Paste the reservation UUID" spellCheck="false"/></label><button className="button button-secondary" type="button" disabled={!trackedId.trim()||busy!==''} onClick={trackReservation}>Track reservation</button></div>
    </Card>
    <div className="two-col transaction-layout">
      <div className="stack">
        <Card title="1. Build your cart" subtitle="Search live SKUs. Repeated selections merge into one request line.">
          {data.error&&<Notice tone="danger">SKU list unavailable: {data.error}</Notice>}
          <div className="form-grid sku-search"><label className="field"><span>Find a SKU</span><div className="input-with-icon"><Search size={16}/><input value={filter} onChange={e=>{setFilter(e.target.value);setSkuId('');}} placeholder="Search SKU IDs" list="sku-options"/><datalist id="sku-options">{shown.map(id=><option value={id} key={id}/>)}</datalist></div></label>
            <label className="field"><span>SKU ID</span><select value={skuId} onChange={e=>setSkuId(e.target.value)}><option value="">Choose SKU</option>{shown.map(id=><option value={id} key={id}>{id}</option>)}</select></label>
            <label className="field quantity-field"><span>Quantity</span><input type="number" min="1" step="1" value={quantity} onChange={e=>setQuantity(e.target.value)}/></label>
            <button className="button button-secondary add-button" type="button" disabled={!skuId} onClick={addLine}>Add line</button>
          </div>
          {lines.length?<div className="cart-lines">{lines.map(line=><div className="cart-line" key={line.skuId}><span className="sku-mark">{line.skuId.slice(-1)}</span><span className="cart-sku">{line.skuId}<small>{rows.filter(r=>r.skuId===line.skuId).reduce((s,r)=>s+r.sellable,0)} sellable across nodes</small></span><span className="mono">× {line.quantity}</span><button className="icon-only" aria-label={`Remove ${line.skuId}`} onClick={()=>setLines(old=>old.filter(item=>item.skuId!==line.skuId))}><X size={16}/></button></div>)}<div className="cart-total"><span>{lines.length} lines · {units} units</span><button className="text-link danger-link" onClick={()=>setLines([])}>Clear</button></div></div>:<div className="inline-empty">Your cart is empty. Search the live SKU list to add a line.</div>}
          <div className="form-grid request-controls">
            <label className="field"><span>Reservation replica</span><select value={replica} onChange={e=>setReplica(e.target.value)}><option value="a">Replica A · localhost:{directApiPorts.a}</option><option value="b">Replica B · localhost:{directApiPorts.b}</option></select></label>
            <label className="field"><span>Reservation idempotency key</span><div className="key-input"><input value={reservationKey} onChange={e=>{setCustomReservationKey(true);setReservationKey(e.target.value);}} maxLength="200"/><button type="button" title="Create a fresh key" onClick={()=>{setReservationKey(makeKey('reserve'));setCustomReservationKey(false);}}>New</button></div></label>
          </div>
          <div className="form-footer"><span className="muted tiny">New reservation gets a new key. Replays must keep the original.</span><button className="button button-primary" disabled={!lines.length||busy!==''} onClick={reserveCart}>{busy==='reserve'?<LoaderCircle className="spin" size={16}/>:<ShoppingBag size={16}/>}Reserve cart</button></div>
        </Card>
        {reservation&&<Card title="2. Reservation held" subtitle="The backend owns this five-minute hold; this timer is only a display aid." className="result-card">
          <div className="result-id-row"><div><span className="label-caps">RESERVATION ID</span><code>{reservation.reservationId}</code></div><CopyButton value={reservation.reservationId}/></div>
          <div className="hold-meta"><span><Clock3 size={15}/> Expires {dateTime(reservation.expiresAt)}</span><Countdown expiresAt={reservation.expiresAt} onExpired={onExpired}/><span className={`state-pill state-${(reservationStatus?.state??'HELD').toLowerCase()}`}>{reservationStatus?.state??'HELD'}</span></div>
          <GroupedLines lines={reservation.lines}/>
          {reservationStatus&&<p className="small muted">Persisted state refreshed at {dateTime(reservationStatus.refreshedAt)}{reservationStatus.order?` · Order ${reservationStatus.order.id} (${reservationStatus.order.state})`:''}</p>}
          <div className="divider"/>
          <div className="form-grid request-controls">
            <label className="field"><span>Checkout replica</span><select value={checkoutReplica} onChange={e=>setCheckoutReplica(e.target.value)}><option value="a">Replica A · localhost:{directApiPorts.a}</option><option value="b">Replica B · localhost:{directApiPorts.b}</option></select></label>
            <label className="field"><span>Checkout idempotency key</span><div className="key-input"><input value={checkoutKey} onChange={e=>{setCustomCheckoutKey(true);setCheckoutKey(e.target.value);}} maxLength="200"/><button type="button" title="Create a fresh key" onClick={()=>{setCheckoutKey(makeKey('checkout'));setCustomCheckoutKey(false);}}>New</button></div></label>
          </div>
          <div className="form-footer"><span className="muted tiny">{checkoutRequest?`Last request key: ${checkoutRequest.key}`:'A different replica is selected for checkout.'}</span><button className="button button-primary" disabled={busy!==''||(reservationStatus?.state&&reservationStatus.state!=='HELD')} onClick={()=>sendCheckout()}>{busy==='checkout'?<LoaderCircle className="spin" size={16}/>:<ArrowRight size={16}/>}Checkout reservation</button></div>
          {checkoutRequest&&<div className="retry-row"><span className="muted tiny">If the response is pending or disconnected, retry the same operation.</span><button className="button button-secondary button-small" disabled={busy!==''} onClick={()=>sendCheckout(checkoutRequest.key,checkoutRequest.target)}>Retry same checkout</button></div>}
          <ResponsePanel response={checkoutResult} request={checkoutRequest}/>
          {order&&<div className="order-observation"><div className="order-state-head"><div><span className="label-caps">PERSISTED ORDER</span><code>{order.id}</code></div><span className={`state-pill state-${order.state.toLowerCase()}`}>{order.state.replaceAll('_',' ')}</span></div><p className="small muted">Payment and fulfilment state read from the order record. Updated {dateTime(order.refreshedAt)}.</p>{order.shipments?.length>0&&<GroupedLines lines={order.shipments} title="Committed shipments"/>}{order.timeline?.length>0&&<ol className="timeline">{order.timeline.map((event,i)=><li key={`${event.at}:${i}`}><span className="timeline-dot"/><div><strong>{event.to.replaceAll('_',' ')}</strong><small>{event.reason} · {event.replica} · {dateTime(event.at)}</small></div></li>)}</ol>}</div>}
        </Card>}
      </div>
      <div className="stack sticky-side">
        <Card title="What changes in stock" subtitle="Values below are read from the live inventory endpoint.">
          {reservation?.lines?.length?<StockTable rows={rows.filter(row=>reservation.lines.some(line=>line.skuId===row.skuId))}/>:<Empty icon={ArrowLeftRight} title="Waiting for a reservation">After reserving, inspect the affected SKU counters here.</Empty>}
          <div className="stock-explainer"><span><i className="legend-dot available-dot"/>Available includes protected units.</span><span><i className="legend-dot reserved-dot"/>Hold moves available → reserved.</span><span><i className="legend-dot sold-dot"/>Confirmation moves reserved → sold.</span></div>
          <button className="button button-quiet button-small" onClick={()=>data.refresh()}><RefreshCw size={14}/>Refresh live stock</button>
        </Card>
        <Card title="Request trail" subtitle="Stored in this browser tab. Exact payload, key, and target are retained for replay.">
          <HistoryList history={history.slice(0,3)} onReplay={entry=>onNavigate('explorer',entry)}/>
        </Card>
      </div>
    </div>
  </>;
}

function HistoryList({history,onReplay}) {
  if(!history.length)return <p className="muted small">Requests you send from this tab appear here.</p>;
  return <div className="history-list">{history.map((entry,index)=><div className="history-item" key={`${entry.key}:${entry.at}:${index}`}><span className={`method-chip method-${entry.method.toLowerCase()}`}>{entry.method}</span><div className="history-main"><strong>{entry.path}</strong><small>{entry.key||'No idempotency key'} · {replicaName(entry.target)} · {entry.response?.status?`HTTP ${entry.response.status}`:'No response'}</small></div><button className="icon-only" title="Load exact request in API Explorer" onClick={()=>onReplay(entry)}><ArrowRight size={15}/></button></div>)}</div>;
}

function InventoryPage({data}) {
  const [search,setSearch]=useState(''),[query,setQuery]=useState(''),[group,setGroup]=useState('sku'),[page,setPage]=useState(0);
  const [result,setResult]=useState(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),[refreshKey,setRefreshKey]=useState(0);
  useEffect(()=>{const timer=setTimeout(()=>{setPage(0);setQuery(search.trim());},250);return()=>clearTimeout(timer);},[search]);
  useEffect(()=>{
    let controller=new AbortController(),live=true;
    const fetchPage=async()=>{
      if(document.visibilityState==='hidden')return;
      controller.abort();controller=new AbortController();setLoading(true);
      try{const params=new URLSearchParams({limit:'100',offset:String(page*100)});if(query)params.set('q',query);const response=await readShared(`/inventory?${params}`,controller.signal);if(response.status!==200)throw new Error(response.body?.error?.message??`HTTP ${response.status}`);if(live){setResult(response.body);setError('');}}
      catch(e){if(live&&e.name!=='AbortError')setError(e.message);}
      finally{if(live)setLoading(false);}
    };
    const visible=()=>{if(document.visibilityState==='visible')fetchPage();};
    fetchPage();const timer=setInterval(visible,5000);document.addEventListener('visibilitychange',visible);
    return()=>{live=false;controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',visible);};
  },[query,page,refreshKey]);
  const rows=result?.rows??[];
  const ordered=group==='node'?[...rows].sort((a,b)=>a.nodeId.localeCompare(b.nodeId)||a.skuId.localeCompare(b.skuId)):rows;
  const groupRows=group==='node'?ordered.map((row,i)=>({...row,groupStart:i===0||ordered[i-1].nodeId!==row.nodeId,groupLabel:row.nodeId})):ordered.map((row,i)=>({...row,groupStart:i===0||ordered[i-1].skuId!==row.skuId,groupLabel:row.skuId}));
  return <>
    <PageTitle eyebrow="SHARED STOCK LEDGER" title="Inventory" description="Live counters by SKU and fulfilment node. Postman and curl changes appear here within about 5 seconds." action={<button className="button button-secondary" onClick={()=>{setRefreshKey(n=>n+1);data.refresh();}} disabled={loading}><RefreshCw size={15} className={loading?'spin':''}/>Refresh</button>}/>
    {(error||data.error)&&<Notice tone="danger">Inventory query failed: {error||data.error}</Notice>}
    <div className="metric-grid inventory-metrics"><Metric label="Sellable" value={fmt(data.inventory?.summary.sellable)} detail="Online sale capacity" icon={Boxes}/><Metric label="Reserved" value={fmt(data.inventory?.summary.reserved)} detail="Active holds and checkout-owned stock" icon={Clock3}/><Metric label="Sold" value={fmt(data.inventory?.summary.sold)} detail="Confirmed shipment units" icon={Truck}/><Metric label="Safety stock" value={fmt(data.inventory?.summary.safetyStock)} detail="Protected from online sale" icon={ShieldCheck}/></div>
    <Card title="Stock by node and SKU" subtitle={`Source: PostgreSQL · ${result?.total??data.inventory?.total??0} matching rows${result?.refreshedAt?` · Last refreshed ${dateTime(result.refreshedAt)}`:''}`}>
      <div className="table-toolbar"><label className="search-box"><Search size={16}/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search SKU or node" aria-label="Search SKU or fulfilment node"/></label><label className="group-select"><span>Group by</span><select value={group} onChange={e=>setGroup(e.target.value)}><option value="sku">SKU</option><option value="node">Fulfilment node</option></select></label><span className="muted small result-count">{result?.total??0} rows</span></div>
      {loading&&!result?<div className="loading"><LoaderCircle className="spin"/>Loading stock…</div>:<StockTable rows={groupRows}/>}
      <div className="table-pagination"><span className="small muted">Showing {result?.total?`${page*100+1}–${Math.min((page+1)*100,result.total)}`:'0'} of {result?.total??0}</span><div><button className="button button-quiet button-small" disabled={page===0||loading} onClick={()=>setPage(n=>Math.max(0,n-1))}>Previous</button><button className="button button-quiet button-small" disabled={!result||((page+1)*100>=result.total)||loading} onClick={()=>setPage(n=>n+1)}>Next</button></div></div>
      <div className="table-note"><ShieldCheck size={15}/><span>Safety stock remains part of available inventory but is excluded from sellable. A reservation transfers units from available to reserved; confirmation moves the held units to sold.</span></div>
    </Card>
  </>;
}

function ScenarioLab({data,history,setHistory,onNavigate}) {
  const [fixture,setFixture]=useState(null),[fixtureLoading,setFixtureLoading]=useState(true);
  const [running,setRunning]=useState(''),[events,setEvents]=useState([]),[activeReservation,setActiveReservation]=useState(null),[activeOrder,setActiveOrder]=useState(null),[pendingMode,setPendingMode]=useState(null),[problem,setProblem]=useState('');
  const runningRef=useRef(false);
  useEffect(()=>{let live=true;apiRequest('a','GET','/__demo/scenario').then(r=>{if(live)setFixture(r.status===200&&r.body?.enabled?r.body:null);}).catch(()=>{if(live)setFixture(null);}).finally(()=>{if(live)setFixtureLoading(false);});return()=>{live=false;};},[]);
  const log=(title,request,result)=>setEvents(old=>[{title,request,result,at:new Date().toISOString()},...old].slice(0,16));
  const call=async(target,method,path,body,key,title)=>{
    const request={method,path,body,key,target};
    if(method==='POST')setHistory(saveHistory({...request,at:new Date().toISOString(),response:null}));
    const result=await apiRequest(target,method,path,body,key);
    if(method==='POST')setHistory(saveHistory({...request,response:{status:result.status,body:result.body},at:new Date().toISOString()}));
    log(title,request,result);return result;
  };
  const reserveLines=async(lines,target='a')=>{
    const result=await call(target,'POST','/reservations',{lines},makeKey('scenario-reserve'),`Reserve on ${replicaName(target)}`);
    if(result.status!==201) {const code=result.body?.error?.code;throw new Error(`${code??'Reservation failed'}: ${errorGuidance[code]??result.body?.error?.message??''}`);}
    setActiveReservation(result.body);setActiveOrder(null);return result.body;
  };
  const configure=async(reservationId,mode='approve',pending=false,disableHeldNodes=false)=>{
    if(!fixture) return;
    await call('a','POST','/__demo/scenario',{reservationId,mode,pending,disableHeldNodes},undefined,`Test fixture: ${mode}${pending?' pending':''}${disableHeldNodes?' · disable held node':''}`);
  };
  const pollOrder=async(reservationId,target='a',untilTerminal=true)=>{
    const end=Date.now()+30000;
    while(Date.now()<end){
      const hold=await apiRequest(target,'GET',`/reservations/${reservationId}`);
      if(hold.status===200&&hold.body.order?.id){
        const result=await apiRequest(target,'GET',`/orders/${hold.body.order.id}`);
        if(result.status===200){setActiveOrder(result.body);if(untilTerminal==='unknown'?result.body.state==='PAYMENT_UNKNOWN':(!untilTerminal||terminalStates.has(result.body.state)))return result.body;}
      }
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    throw new Error('Timed out waiting for the persisted order state.');
  };
  const checkoutHold=async(hold,{mode='approve',pending=false,disableHeldNodes=false,target='b',wait=true}={})=>{
    if(fixture)await configure(hold.reservationId,mode,pending,disableHeldNodes);
    const body={reservationId:hold.reservationId},key=makeKey('scenario-checkout');
    if(!wait){void call(target,'POST','/checkout',body,key,'Checkout started').catch(e=>setProblem(e.message));const order=await pollOrder(hold.reservationId,'a','unknown');setPendingMode({reservationId:hold.reservationId,mode,target,key,body,orderId:order.id});return order;}
    const response=await call(target,'POST','/checkout',body,key,`Checkout on ${replicaName(target)}`);
    if(response.body?.orderId)setActiveOrder(await pollOrder(hold.reservationId,'a',true));
    else {
      const status=await apiRequest('a','GET',`/reservations/${hold.reservationId}`);
      if(status.body?.order?.id)setActiveOrder(await pollOrder(hold.reservationId,'a',true));
    }
    return response;
  };
  const run=async(name,work)=>{
    if(runningRef.current)return;
    runningRef.current=true;setRunning(name);setProblem('');setEvents([]);setPendingMode(null);
    try{await work();}catch(e){setProblem(e.message);}finally{runningRef.current=false;setRunning('');}
  };
  const activeSku=useMemo(()=>data.inventory?.rows??[],[data.inventory]);
  const safetyScenario=()=>run('safety',async()=>{
    const sku=activeSku.some(r=>r.skuId==='SKU-A')?'SKU-A':activeSku[0]?.skuId;
    if(!sku)throw new Error('Load seeded inventory first.');
    const eligible=activeSku.filter(r=>r.skuId===sku).reduce((n,r)=>n+r.sellable,0);
    const count=activeSku.filter(r=>r.skuId===sku).length;
    await call('a','GET',`/inventory?skuId=${encodeURIComponent(sku)}`,undefined,undefined,'Read safety-stock rows');
    const hold=await reserveLines([{skuId:sku,quantity:eligible+1}]);
    await checkoutHold(hold);
  });
  const simpleCheckout=mode=>run(`payment-${mode}`,async()=>{
    const sku=fixture?'REVIEW-A':activeSku.some(r=>r.skuId==='SKU-A')?'SKU-A':activeSku[0]?.skuId;
    if(!sku)throw new Error('Load inventory before running a scenario.');
    const hold=await reserveLines([{skuId:sku,quantity:1}]);
    await checkoutHold(hold,{mode});
  });
  const runAbandoned=()=>run('abandon',async()=>{
    const sku=fixture?'REVIEW-A':activeSku.some(r=>r.skuId==='SKU-A')?'SKU-A':activeSku[0]?.skuId;
    if(!sku)throw new Error('Load inventory before running a scenario.');
    const hold=await reserveLines([{skuId:sku,quantity:1}]);
    await call('a','GET',`/reservations/${hold.reservationId}`,undefined,undefined,'Read expiry and held quantities');
    setProblem('Hold left open intentionally. The normal worker should release it after its five-minute database deadline; watch its persisted state below or refresh the reservation. No release request is sent.');
  });
  const runReplay=()=>run('replay',async()=>{
    const sku=fixture?'REVIEW-A':'SKU-A';
    const key=makeKey('scenario-replay'),body={lines:[{skuId:sku,quantity:1}]};
    const first=await call('a','POST','/reservations',body,key,'Original reservation on Replica A');
    const second=await call('b','POST','/reservations',body,key,'Exact replay on Replica B');
    if(!equalJson(first.body,second.body)||first.status!==second.status)throw new Error('Cross-replica replay did not match the original response.');
    const conflict=await call('b','POST','/reservations',{lines:[{skuId:sku,quantity:2}]},key,'Changed payload using original key');
    if(conflict.status!==409)throw new Error('Changed payload was expected to conflict with the original key.');
    if(first.status===201){setActiveReservation(first.body);setProblem('Replay matched the original response on the other replica; the changed payload returned a key conflict. The first request left a real five-minute hold.');}
  });
  const runRace=()=>run('race',async()=>{
    if(!fixture)throw new Error('Start the isolated scenario profile to seed a resettable one-unit fixture and deterministic approval.');
    const body={lines:[{skuId:'REVIEW-LAST',quantity:1}]};
    const requests=[['a',makeKey('race-a')],['b',makeKey('race-b')]];
    const results=await Promise.all(requests.map(([target,key])=>call(target,'POST','/reservations',body,key,`Concurrent reservation on ${replicaName(target)}`)));
    const winner=results.find(r=>r.status===201);
    if(results.filter(r=>r.status===201).length!==1||results.filter(r=>r.status===409&&r.body?.error?.code==='OUT_OF_STOCK').length!==1)
      throw new Error('The one-unit fixture did not produce exactly one hold and one stock conflict.');
    setActiveReservation(winner.body);await checkoutHold(winner.body,{mode:'approve'});
  });
  const runAmbiguity=mode=>run(mode,async()=>{
    if(!fixture)throw new Error('Start the isolated scenario profile for deterministic payment controls.');
    const hold=await reserveLines([{skuId:'REVIEW-A',quantity:1}]);
    await checkoutHold(hold,{mode,pending:true,wait:false});
  });
  const resolveAmbiguity=async()=>{
    if(!pendingMode)return;
    setRunning('resolve');setProblem('Resolving using the existing durable provider record…');
    try{
      await configure(pendingMode.reservationId,pendingMode.mode,false,false);
      const order=await pollOrder(pendingMode.reservationId,'a',true);setActiveOrder(order);setPendingMode(null);
      setProblem(`Provider reconciliation completed: ${order.state}. The result is read from persisted checkout state.`);
    }catch(e){setProblem(e.message);}finally{setRunning('');}
  };
  const runCompensation=()=>run('refund',async()=>{
    if(!fixture)throw new Error('Start the isolated scenario profile to enable the post-charge failure fixture.');
    const hold=await reserveLines([{skuId:'REVIEW-COMP',quantity:1}]);
    await checkoutHold(hold,{mode:'approve',disableHeldNodes:true});
  });
  const runAllocation=()=>run('allocation',async()=>{
    if(!fixture)throw new Error('Start the isolated scenario profile to seed the W1/S7/W2 allocation fixture.');
    const hold=await reserveLines(['REVIEW-A','REVIEW-B','REVIEW-C'].map(skuId=>({skuId,quantity:1})));
    await checkoutHold(hold,{mode:'approve'});
  });
  const refreshScenario=async()=>{
    if(!activeReservation)return;
    const hold=await apiRequest('a','GET',`/reservations/${activeReservation.reservationId}`);
    if(hold.status===200){setActiveReservation({...activeReservation,...hold.body});if(hold.body.order?.id)setActiveOrder(await pollOrder(hold.body.id,'a',false));}
  };
  return <>
    <PageTitle eyebrow="GUIDED WALKTHROUGH" title="Scenario Lab" description="Each action calls the running API and reads the resulting database state. Longer expiry and crash checks use the CLI harness."/>
    <Notice tone={fixture?'good':'warn'}>{fixture?<><strong>Isolated deterministic scenario profile is active.</strong> Payment mode controls and the one-unit/W2 fixtures are enabled only in this disposable test database.</>:<><strong>Regular demo mode.</strong> Live scenarios use the shared demo inventory and randomized payment outcomes. For deterministic decline, ambiguity, refund, and W2 fixtures, follow the isolated profile command in the README.</>}</Notice>
    {fixtureLoading&&<p className="muted small">Checking scenario profile…</p>}
    <div className="scenario-grid">
      <ScenarioCard icon={Check} title="Successful checkout" detail="Create a real one-unit hold, then check out through the other replica. Inspect the persisted reservation, order, and shipment." action="Run checkout" busy={running==='payment-approve'} onClick={()=>simpleCheckout('approve')} disabled={!activeSku.length}/>
      <ScenarioCard icon={Clock3} title="Abandoned reservation" detail="Create a five-minute hold and leave it open. The expiry worker releases it without an API release call." action="Create abandoned hold" busy={running==='abandon'} onClick={runAbandoned} disabled={!activeSku.length}/>
      <ScenarioCard icon={ArrowLeftRight} title="Last sellable unit" detail="Two different keys reserve one fixture unit through different replicas at the same time; the winner checks out." action="Run two-replica race" busy={running==='race'} onClick={runRace} disabled={!fixture}/>
      <ScenarioCard icon={ShieldCheck} title="Safety stock" detail="Read the per-node protected quantities, then request one unit more than total sellable capacity and observe the complete-cart conflict." action="Check protected stock" busy={running==='safety'} onClick={safetyScenario} disabled={!activeSku.length}/>
      <ScenarioCard icon={X} title="Payment decline" detail="Show stock release after the provider persists a decline. Deterministic in the isolated profile; the ordinary provider chooses randomly." action="Run decline" busy={running==='payment-decline'} onClick={()=>simpleCheckout('decline')} disabled={!activeSku.length}/>
      <ScenarioCard icon={Activity} title="Payment ambiguity" detail="Pause reconciliation after an ambiguous charge/no-charge record, inspect the protected hold, then resume lookup." action="Timeout with charge" busy={running==='timeout_charge'} onClick={()=>runAmbiguity('timeout_charge')} disabled={!fixture}/>
      <ScenarioCard icon={Activity} title="Definitive no charge" detail="Keep the hold while the provider lookup is pending; release it only after the persisted NO_CHARGE outcome is resolved." action="Timeout without charge" busy={running==='timeout_no_charge'} onClick={()=>runAmbiguity('timeout_no_charge')} disabled={!fixture}/>
      <ScenarioCard icon={ArrowLeftRight} title="Idempotent cross-replica replay" detail="Send the same reservation request and key through both replicas, compare complete responses, then change the payload under that key." action="Run replay and conflict" busy={running==='replay'} onClick={runReplay} disabled={!activeSku.length}/>
      <ScenarioCard icon={Truck} title="Shipment optimization" detail="Checkout REVIEW-A/B/C. The committed plan should use REVIEW-W2 alone; compare with nearest-node-per-SKU greedy." action="Run W2 fixture" busy={running==='allocation'} onClick={runAllocation} disabled={!fixture}/>
      <ScenarioCard icon={ShieldCheck} title="Permanent failure and refund" detail="Disable the held node in the isolated fixture after payment intent, then verify one refund, released stock, and no shipment." action="Run compensation" busy={running==='refund'} onClick={runCompensation} disabled={!fixture}/>
    </div>
    <div className="two-col scenario-footer-grid">
      <Card title="W2 fixture · observed allocation priority" subtitle="Same assessment stock and distances, seeded in the isolated profile.">
        <div className="allocation-example"><div><span>W1</span><strong>10 km</strong><small>REVIEW-A · REVIEW-B</small></div><div><span>S7</span><strong>5 km</strong><small>REVIEW-C</small></div><div className="allocation-winner"><span>W2</span><strong>40 km</strong><small>A · B · C in one shipment</small></div></div>
        <p className="small muted">The committed plan minimizes shipment count first, so W2 alone wins despite its longer distance than W1 + S7. After running the fixture, the persisted shipment lines above show the chosen node.</p>
      </Card>
      <Card title="Recorded greedy comparison" subtitle={`Recorded run · ${acceptance.date} · search bound 10,000 · ${acceptance.budgetLimited} budget-limited plans`}>
        <div className="benchmark-compare"><div><span>Nearest-node greedy</span><strong>{acceptance.greedySplit.count}/{acceptance.greedySplit.total} split · {(acceptance.greedySplit.rate*100).toFixed(1)}%</strong><small>15 shipments · 101 km total distance</small></div><ArrowRight size={17}/><div><span>Bounded optimizer</span><strong>{acceptance.optimizedSplit.count}/{acceptance.optimizedSplit.total} split · {(acceptance.optimizedSplit.rate*100).toFixed(1)}%</strong><small>9 shipments · 270 km total distance</small></div></div>
        <p className="tiny muted">Eight feasible carts were scored; one infeasible fixture was excluded from both denominators. Shipment count ranks ahead of total distance.</p>
      </Card>
    </div>
    {running&&<Notice><LoaderCircle className="spin" size={15}/> Running {running.replaceAll('_',' ')} using the configured API replicas…</Notice>}
    {problem&&<Notice tone={pendingMode?'warn':'info'}>{problem}</Notice>}
    {pendingMode&&<Card title="Payment outcome is being reconciled" subtitle={`Reservation ${pendingMode.reservationId} · order ${pendingMode.orderId}`}>
      <Notice tone="warn">The checkout still owns the hold. The provider fixture has a durable outcome, but lookup is held pending to make the ambiguous state observable.</Notice>
      {activeOrder&&<OrderSummary order={activeOrder}/>}
      <button className="button button-primary" disabled={running==='resolve'} onClick={resolveAmbiguity}>{running==='resolve'?<LoaderCircle className="spin"/>:<RefreshCw size={16}/>}Resolve provider outcome</button>
    </Card>}
    {activeReservation&&<Card title="Current persisted scenario" subtitle="Refresh reads the reservation/order from the selected replica." action={<button className="button button-quiet button-small" onClick={refreshScenario}><RefreshCw size={14}/>Refresh</button>}>
      <div className="result-id-row"><div><span className="label-caps">RESERVATION</span><code>{activeReservation.reservationId}</code></div><span className={`state-pill state-${(activeReservation.state??'HELD').toLowerCase()}`}>{activeReservation.state??'HELD'}</span></div>
      {activeReservation.lines&&<GroupedLines lines={activeReservation.lines}/>}{activeOrder&&<OrderSummary order={activeOrder}/>}
    </Card>}
    <Card title="Scenario evidence" subtitle="Requests and full responses captured in this browser session.">
      {!events.length?<Empty icon={FlaskConical} title="No scenarios run yet">Start a scenario above. Each request records replica, key, HTTP status, and full JSON response.</Empty>:<div className="scenario-events">{events.map((event,i)=><div className="event-row" key={`${event.at}:${i}`}><div className="event-step"><span>{events.length-i}</span><i/></div><div className="event-content"><div className="event-title"><strong>{event.title}</strong><span className={`http-code ${event.result.status<300?'http-ok':event.result.status<500?'http-error':'http-warn'}`}>HTTP {event.result.status}</span></div><p className="muted tiny">{event.request.method} {event.request.path}{event.request.key?` · ${event.request.key}`:''} · {replicaName(event.result.target)} · {event.result.elapsedMs} ms</p><details><summary>View full response</summary><pre className="code-block">{JSON.stringify(event.result.body,null,2)}</pre></details></div></div>)}</div>}
    </Card>
    <div className="two-col scenario-footer-grid">
      <Card title="Replica crash recovery" subtitle="Run from a terminal; the browser does not control containers or processes."><p className="small muted">The CLI test waits for a persisted provider-commit barrier, sends SIGKILL to the owning process, and verifies takeover through the surviving replica.</p><CodeCopy value="docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests npm run verify:crash"/></Card>
      <Card title="Full acceptance harness" subtitle={`${acceptance.checkoutCalls.toLocaleString()} total checkout calls; peak concurrency ${acceptance.peakConcurrency}.`}><p className="small muted">Runs regressions, concurrent reservations and checkouts, a replica kill, 500 key replays, six-minute cleanup, stock invariants, and greedy comparison.</p><CodeCopy value="docker compose -p aptos-p1-accept -f compose.test.yaml run --build --rm acceptance"/></Card>
    </div>
  </>;
}
function ScenarioCard({icon:Icon,title,detail,action,onClick,busy,disabled}) {
  return <article className="scenario-card"><span className="scenario-icon"><Icon size={18}/></span><h2>{title}</h2><p>{detail}</p><button className="button button-secondary" onClick={onClick} disabled={disabled||busy}>{busy?<LoaderCircle className="spin" size={15}/>:<Play size={15}/>}{busy?'Running…':action}</button></article>;
}
function OrderSummary({order}) {
  return <div className="order-summary"><div><span className="label-caps">ORDER {order.id}</span><span className={`state-pill state-${order.state.toLowerCase()}`}>{order.state.replaceAll('_',' ')}</span></div><p className="small muted">Last reason: {order.lastReason||'—'} · refreshed {dateTime(order.refreshedAt)}</p>{order.shipments?.length>0&&<GroupedLines lines={order.shipments} title="Persisted shipment allocation"/>}{order.timeline?.length>0&&<ol className="timeline">{order.timeline.map((event,i)=><li key={`${event.at}:${i}`}><span className="timeline-dot"/><div><strong>{event.to.replaceAll('_',' ')}</strong><small>{event.reason} · {event.replica} · {dateTime(event.at)}</small></div></li>)}</ol>}</div>;
}
function CodeCopy({value}) {return <div className="copy-code"><code>{value}</code><CopyButton value={value}/></div>;}

const templates=[
  {label:'Replica readiness',method:'GET',path:'/ready'},
  {label:'Live inventory',method:'GET',path:'/inventory'},
  {label:'Recent reservations',method:'GET',path:'/activity?limit=8'},
  {label:'Create reservation',method:'POST',path:'/reservations',body:{lines:[{skuId:'SKU-A',quantity:1}]}},
  {label:'Reservation status',method:'GET',path:'/reservations/00000000-0000-4000-8000-000000000000'},
  {label:'Checkout',method:'POST',path:'/checkout',body:{reservationId:'00000000-0000-4000-8000-000000000000'}},
  {label:'Order status',method:'GET',path:'/orders/00000000-0000-4000-8000-000000000000'}
];
function ApiExplorer({history,setHistory,prefill}) {
  const [target,setTarget]=useState('a'),[template,setTemplate]=useState('0'),[method,setMethod]=useState('GET'),[path,setPath]=useState('/ready');
  const [body,setBody]=useState(''),[key,setKey]=useState(''),[response,setResponse]=useState(null),[secondResponse,setSecondResponse]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const last=useRef(null);
  const applyTemplate=value=>{const item=templates[Number(value)];setTemplate(value);setMethod(item.method);setPath(item.path);setBody(item.body?JSON.stringify(item.body,null,2):'');setKey(item.method==='POST'?makeKey('api-explorer'):'');setResponse(null);setSecondResponse(null);setError('');};
  useEffect(()=>{if(!prefill)return;setMethod(prefill.method);setPath(prefill.path);setBody(prefill.body?JSON.stringify(prefill.body,null,2):'');setKey(prefill.key??'');setTarget(prefill.target??'a');setTemplate('0');setResponse(prefill.response?{...prefill.response,target:prefill.target,elapsedMs:0}:null);setSecondResponse(null);},[prefill]);
  const validatePath=()=>{
    const id='[0-9a-fA-F-]{36}';
    const ok=path==='/ready'||path.startsWith('/inventory?')||path==='/inventory'||path==='/activity'||/^\/activity\?limit=(?:[1-9]|1\d|2[0-5])$/.test(path)||(method==='POST'&&path==='/reservations')||
      (method==='POST'&&path==='/checkout')||(method==='GET'&&new RegExp(`^/reservations/${id}$`).test(path))||
      (method==='GET'&&new RegExp(`^/orders/${id}$`).test(path));
    if(!ok)throw new Error('Path is restricted to the documented readiness, inventory, reservation and checkout routes.');
  };
  const parseBody=()=>{if(!body.trim())return undefined;try{return JSON.parse(body);}catch(e){throw new Error(`Malformed JSON: ${e.message}`);}};
  const send=async(which=target)=>{
    setError('');setBusy(true);setSecondResponse(null);
    try {
      validatePath();const parsed=parseBody();
      if(method==='POST'&&!key.trim())throw new Error('Enter a nonblank Idempotency-Key for every public write.');
      if(method==='POST')setHistory(saveHistory({method,path,body:parsed,key,target,at:new Date().toISOString(),response:null}));
      const result=await apiRequest(which,method,path,parsed,key||undefined);
      const entry={method,path,body:parsed,key:key||'',target:which,response:{status:result.status,body:result.body},at:new Date().toISOString()};
      setHistory(saveHistory(entry));setResponse(result);last.current=entry;
    } catch(e){setError(e.message);setResponse(null);}
    finally{setBusy(false);}
  };
  const replayOther=async()=>{
    if(!last.current)return;
    setBusy(true);setError('');
    try {
      const other=last.current.target==='a'?'b':'a';
      const result=await apiRequest(other,last.current.method,last.current.path,last.current.body,last.current.key||undefined);
      setSecondResponse(result);
    }catch(e){setError(e.message);}finally{setBusy(false);}
  };
  const curl=()=>{
    try {return curlCommand({target,method,path,body:parseBody(),key:key||undefined});}catch{return `curl -i http://localhost:${directApiPorts[target]}${path}`;}
  };
  const jsonPreview=()=>{try{return body?JSON.stringify(JSON.parse(body),null,2):'No request body';}catch{return 'Malformed JSON';}};
  return <>
    <PageTitle eyebrow="DIRECT API ACCESS" title="API Explorer" description="Send an exact request to either fixed replica, inspect the upstream response, and replay it through the other one."/>
    {error&&<Notice tone="danger">{error}</Notice>}
    <div className="two-col explorer-layout">
      <Card title="Request" subtitle="Targets are limited to the two configured API replicas.">
        <label className="field"><span>Request template</span><select value={template} onChange={e=>applyTemplate(e.target.value)}>{templates.map((t,i)=><option value={i} key={t.label}>{t.label}</option>)}</select></label>
        <div className="form-grid explorer-method"><label className="field"><span>Replica</span><select value={target} onChange={e=>setTarget(e.target.value)}><option value="a">Replica A · localhost:{directApiPorts.a}</option><option value="b">Replica B · localhost:{directApiPorts.b}</option></select></label><label className="field"><span>Method</span><select value={method} onChange={e=>setMethod(e.target.value)}><option>GET</option><option>POST</option></select></label></div>
        <label className="field"><span>Path</span><input value={path} onChange={e=>setPath(e.target.value)} spellCheck="false"/></label>
        <label className="field"><span>Idempotency-Key {method==='POST'&&<b className="required">required</b>}</span><div className="key-input"><input value={key} onChange={e=>setKey(e.target.value)} placeholder={method==='GET'?'Not used for GET':'Enter or generate a key'} maxLength="200"/><button type="button" onClick={()=>setKey(makeKey('explorer'))}>New</button></div></label>
        <label className="field"><span>JSON body</span><textarea rows="9" value={body} onChange={e=>setBody(e.target.value)} spellCheck="false" placeholder="{ }"/></label>
        <div className="explorer-actions"><button className="button button-primary" disabled={busy} onClick={()=>send()}>{busy?<LoaderCircle size={16} className="spin"/>:<Terminal size={16}/>}Send request</button><CopyButton value={curl()} label="Copy curl"/><CopyButton value={jsonPreview()} label="Copy JSON"/></div>
      </Card>
      <div className="stack">
        <Card title="Response" subtitle="Upstream status, elapsed time, and JSON body are preserved.">
          {!response?<Empty icon={Terminal} title="No response yet">Choose a template or edit a request, then send it to a replica.</Empty>:<ResponsePanel response={response} request={last.current}/>}
          {response&&<button className="button button-secondary" onClick={replayOther} disabled={busy}><ArrowLeftRight size={15}/>Replay on {replicaName(response.target==='a'?'b':'a')}</button>}
          {secondResponse&&<div className="compare-responses"><div className="compare-title"><strong>Response comparison</strong><span className={response.status===secondResponse.status&&equalJson(response.body,secondResponse.body)?'match-indicator':'mismatch-indicator'}>{response.status===secondResponse.status&&equalJson(response.body,secondResponse.body)?<><Check size={14}/>Status and JSON match</>:<><X size={14}/>Responses differ</>}</span></div><div className="compare-grid"><ResponsePanel response={response} request={last.current}/><ResponsePanel response={secondResponse} request={last.current}/></div></div>}
        </Card>
        <Card title="Session request history" subtitle="Exact body/key replay is available even if you switch pages."><HistoryList history={history} onReplay={entry=>{setMethod(entry.method);setPath(entry.path);setBody(entry.body?JSON.stringify(entry.body,null,2):'');setKey(entry.key);setTarget(entry.target);setResponse(entry.response?{...entry.response,target:entry.target,elapsedMs:0}:null);last.current=entry;}}/></Card>
      </div>
    </div>
  </>;
}

export default function App() {
  const [page,setPage]=useState('overview'),[mobileMenu,setMobileMenu]=useState(false),[history,setHistory]=useState(readHistory),[prefill,setPrefill]=useState(null);
  const health=useReplicaHealth(),data=useLiveData(page==='overview'||page==='inventory'||page==='reserve'||page==='scenarios');
  const activity=useRecentActivity(page==='overview');
  const navigate=(next,entry)=>{if(entry)setPrefill(entry);else if(next!=='explorer')setPrefill(null);setPage(next);setMobileMenu(false);window.scrollTo?.(0,0);};
  const activePage=pages.find(item=>item.id===page)??pages[0];
  return <div className="app-shell">
    <aside className={`sidebar ${mobileMenu?'sidebar-open':''}`}>
      <a className="brand" href="#overview" onClick={e=>{e.preventDefault();navigate('overview');}}><span className="brand-symbol"><Boxes size={19}/></span><span><strong>Aptos</strong><small>Inventory console</small></span></a>
      <p className="nav-caption">WORKSPACE</p><nav aria-label="Main navigation">{pages.map(item=>{const Icon=item.icon;return <button key={item.id} className={`nav-item ${page===item.id?'nav-active':''}`} aria-current={page===item.id?'page':undefined} onClick={()=>navigate(item.id)}><Icon size={18}/><span>{item.label}</span>{item.id==='explorer'&&<span className="nav-key">⌘</span>}</button>;})}</nav>
      <div className="sidebar-bottom"><div className="system-label"><span className="live-pulse"/>LOCAL SYSTEM</div><p>Two API replicas · PostgreSQL · durable payment mock</p><a href="https://github.com" onClick={e=>e.preventDefault()} className="sidebar-doc"><ShieldCheck size={14}/>Consistency-first demo</a></div>
    </aside>
    {mobileMenu&&<button className="mobile-scrim" aria-label="Close navigation menu" onClick={()=>setMobileMenu(false)}/>}
    <main className="main-shell">
      <header className="topbar"><button className="mobile-menu-button" aria-label="Open navigation menu" onClick={()=>setMobileMenu(!mobileMenu)}><Menu size={20}/></button><div className="breadcrumb"><span>Workspace</span><span className="crumb-slash">/</span><strong>{activePage.label}</strong></div><div className="topbar-status"><Status value={health.a} label="API A"/><Status value={health.b} label="API B"/><span className="db-indicator"><Database size={15}/> Shared DB</span></div></header>
      <div className="content" key={page}>
        {page==='overview'&&<Overview data={data} activity={activity} onNavigate={navigate}/>}
        {page==='reserve'&&<ReservationPage data={data} history={history} setHistory={setHistory} onNavigate={navigate}/>}
        {page==='inventory'&&<InventoryPage data={data}/>}
        {page==='scenarios'&&<ScenarioLab data={data} history={history} setHistory={setHistory} onNavigate={navigate}/>}
        {page==='explorer'&&<ApiExplorer history={history} setHistory={setHistory} prefill={prefill}/>}
      </div>
      <footer className="footer"><span>Aptos P1 · Omnichannel inventory reservation & allocation</span><span><span className="live-pulse"/> Live data from local services</span></footer>
    </main>
    <div className="sr-only" role="status" aria-live="polite">{data.error?'Inventory service unavailable':data.loading?'Refreshing inventory':''}</div>
  </div>;
}
