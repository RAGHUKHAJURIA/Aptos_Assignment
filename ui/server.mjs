import {createServer} from 'node:http';
import {readFile,stat} from 'node:fs/promises';
import {extname,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=resolve(fileURLToPath(new URL('./dist/',import.meta.url)));
const upstreams={a:process.env.API_A_URL||'http://api1:3000',b:process.env.API_B_URL||'http://api2:3000'};
const uuid='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
function allowedPath(path,method) {
  if(method==='GET'&&['/ready','/inventory','/activity','/__demo/scenario'].includes(path))return true;
  if(method==='POST'&&['/reservations','/checkout','/__demo/scenario'].includes(path))return true;
  return method==='GET'&&(new RegExp(`^/reservations/${uuid}$`).test(path)||new RegExp(`^/orders/${uuid}$`).test(path));
}
function json(res,status,body) {
  const text=JSON.stringify(body);
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','content-length':Buffer.byteLength(text),'cache-control':'no-store','x-content-type-options':'nosniff'});
  res.end(text);
}
async function proxy(req,res,url,target) {
  if(!['GET','POST'].includes(req.method)||!allowedPath(url.pathname,req.method))return json(res,404,{error:{code:'NOT_FOUND',message:'Proxy path is not available.'}});
  if(url.search&&!['/inventory','/activity'].includes(url.pathname))return json(res,400,{error:{code:'INVALID_QUERY',message:'Query parameters are not supported for this path.'}});
  let body;
  if(req.method==='POST'){
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>32768)return json(res,413,{error:{code:'REQUEST_TOO_LARGE',message:'JSON request body exceeds 32kb.'}});chunks.push(chunk);}
    body=Buffer.concat(chunks);
  }
  try {
    const headers={accept:req.headers.accept||'application/json'};
    if(req.headers['content-type'])headers['content-type']=req.headers['content-type'];
    if(req.headers['idempotency-key'])headers['idempotency-key']=req.headers['idempotency-key'];
    const upstream=await fetch(new URL(url.pathname+url.search,upstreams[target]),{
      method:req.method,headers,body:body?.length?body:undefined,signal:AbortSignal.timeout(30000)
    });
    const responseBody=Buffer.from(await upstream.arrayBuffer());
    const responseHeaders={'content-length':responseBody.length,'cache-control':'no-store','x-content-type-options':'nosniff'};
    const contentType=upstream.headers.get('content-type');if(contentType)responseHeaders['content-type']=contentType;
    res.writeHead(upstream.status,responseHeaders);res.end(responseBody);
  } catch(error) {
    json(res,502,{error:{code:'UPSTREAM_UNAVAILABLE',message:`Replica ${target.toUpperCase()} could not be reached.`}});
  }
}
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'};
async function staticFile(req,res,url) {
  let pathname;
  try{pathname=decodeURIComponent(url.pathname);}catch{return json(res,400,{error:'Invalid path'});}
  if(pathname.includes('\\')||pathname.includes('\0'))return json(res,400,{error:'Invalid path'});
  let file=resolve(root,'.'+pathname);
  if(file!==root&&!file.startsWith(root+sep))return json(res,404,{error:'Not found'});
  try{if((await stat(file)).isDirectory())file=resolve(file,'index.html');}catch{}
  try {
    let data;
    try{data=await readFile(file);}catch{file=resolve(root,'index.html');data=await readFile(file);}
    res.writeHead(200,{'content-type':mime[extname(file)]||'application/octet-stream','content-length':data.length,'x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"});res.end(data);
  }catch{json(res,404,{error:'Not found'});}
}
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(req.method==='GET'&&url.pathname==='/health')return json(res,200,{ready:true});
  if(url.pathname.startsWith('/api/')){
    const match=/^\/api\/(a|b)(\/.*)$/.exec(url.pathname);
    if(!match)return json(res,404,{error:{code:'NOT_FOUND',message:'Unknown replica.'}});
    return proxy(req,res,new URL(match[2]+url.search,'http://localhost'),match[1]);
  }
  if(req.method!=='GET'&&req.method!=='HEAD')return json(res,405,{error:'Method not allowed'});
  return staticFile(req,res,url);
});
const port=Number(process.env.PORT||8080);
server.listen(port,'0.0.0.0',()=>console.log(`Aptos reviewer UI listening on ${port}`));
function stop(){server.close(()=>process.exit(0));}
process.on('SIGTERM',stop);process.on('SIGINT',stop);
