export const replicaName=target=>target==='a'?'Replica A':'Replica B';
export const directApiPorts={a:import.meta.env.VITE_API1_PORT||'3001',b:import.meta.env.VITE_API2_PORT||'3002'};
export async function apiRequest(target,method,path,body,key,signal) {
  if(!['a','b'].includes(target)) throw new Error('Choose one of the two configured replicas.');
  const started=performance.now(),headers={Accept:'application/json'};
  if(body!==undefined) headers['Content-Type']='application/json';
  if(key) headers['Idempotency-Key']=key;
  let response;
  try {
    response=await fetch(`/api/${target}${path}`,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:signal??AbortSignal.timeout(15000)});
  } catch(error) {
    if(error.name==='AbortError') throw error;
    const wrapped=new Error(error.name==='TimeoutError'?'Request timed out. Keep the same key and retry.':`Replica could not be reached: ${error.message}`);
    wrapped.transport=true;
    throw wrapped;
  }
  const raw=await response.text();
  let result;
  try {result=raw?JSON.parse(raw):null;} catch {result={unparsed:raw};}
  return {status:response.status,body:result,elapsedMs:Math.round(performance.now()-started),target,method,path,key,requestBody:body};
}

// Both replicas read the same PostgreSQL state; use the survivor when one is unavailable.
export async function readShared(path,signal) {
  const attemptSignal=()=>signal?AbortSignal.any([signal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000);
  try {
    const first=await apiRequest('a','GET',path,undefined,undefined,attemptSignal());
    if(first.status<500) return first;
  } catch(error) {
    if(error.name==='AbortError') throw error;
  }
  return apiRequest('b','GET',path,undefined,undefined,attemptSignal());
}

export function makeKey(prefix='review') {
  const uuid=globalThis.crypto?.randomUUID?.()??`${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${uuid}`.slice(0,200);
}
export function secondsRemaining(expiresAt,now=Date.now()) {
  return Math.max(0,Math.ceil((new Date(expiresAt).getTime()-now)/1000));
}

export function curlCommand({target='a',method='GET',path='/ready',body,key}) {
  const port=directApiPorts[target];
  const parts=['curl','-i',`http://localhost:${port}${path}`];
  if(key) parts.push('-H',`'Idempotency-Key: ${key.replaceAll("'", "'\\''")}'`);
  if(body!==undefined) parts.push('-H',"'Content-Type: application/json'",'-d',`'${JSON.stringify(body).replaceAll("'", "'\\''")}'`);
  if(method!=='GET') parts.push('-X',method);
  return parts.join(' ');
}

export function equalJson(a,b) {
  if(a===b) return true;
  if(a===null||b===null||typeof a!=='object'||typeof b!=='object') return false;
  if(Array.isArray(a)||Array.isArray(b)) return Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>equalJson(v,b[i]));
  const ak=Object.keys(a).sort(),bk=Object.keys(b).sort();
  return equalJson(ak,bk)&&ak.every(key=>equalJson(a[key],b[key]));
}

export function readHistory() {
  try {return JSON.parse(sessionStorage.getItem('aptos-review-history')||'[]');} catch {return [];}
}
export function saveHistory(entry) {
  const same=item=>item.method===entry.method&&item.path===entry.path&&item.key===(entry.key??'')&&item.target===entry.target;
  const next=[entry,...readHistory().filter(item=>!same(item))].slice(0,40);
  try {sessionStorage.setItem('aptos-review-history',JSON.stringify(next));} catch {}
  return next;
}
