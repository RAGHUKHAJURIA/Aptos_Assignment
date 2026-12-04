import {describe,it,expect,beforeEach,vi} from 'vitest';
import {curlCommand,equalJson,makeKey,readHistory,readShared,saveHistory,secondsRemaining} from './api.js';

describe('reviewer request helpers',()=>{
  beforeEach(()=>sessionStorage.clear());
  it('generates a new key for each deliberate operation and retains a replay request',()=>{
    const first=makeKey('reserve'),second=makeKey('reserve');
    expect(first).not.toBe(second);
    const record={method:'POST',path:'/reservations',body:{lines:[{skuId:'SKU-A',quantity:2}]},key:first,target:'a'};
    saveHistory(record);
    expect(readHistory()[0]).toEqual(record);
  });
  it('creates direct replica curl commands that preserve method, payload and key',()=>{
    expect(curlCommand({target:'b',method:'POST',path:'/checkout',body:{reservationId:'abc'},key:'retry-1'}))
      .toBe("curl -i http://localhost:3002/checkout -H 'Idempotency-Key: retry-1' -H 'Content-Type: application/json' -d '{\"reservationId\":\"abc\"}' -X POST");
  });
  it('compares JSON objects independent of member order but preserves array order',()=>{
    expect(equalJson({b:2,a:1},{a:1,b:2})).toBe(true);
    expect(equalJson({a:[1,2]},{a:[2,1]})).toBe(false);
  });
  it('renders a countdown from the server expiry timestamp',()=>{
    const now=Date.parse('2026-01-01T00:00:00Z');
    expect(secondsRemaining('2026-01-01T00:00:10Z',now)).toBe(10);
    expect(secondsRemaining('2025-12-31T23:59:59Z',now)).toBe(0);
  });
  it('reads shared state from the surviving replica when A is unavailable',async()=>{
    const original=globalThis.fetch;
    const fetchMock=vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({status:200,text:async()=>'{"rows":[]}'});
    globalThis.fetch=fetchMock;
    try{
      const result=await readShared('/activity?limit=8');
      expect(result.target).toBe('b');
      expect(fetchMock.mock.calls.map(([url])=>url)).toEqual(['/api/a/activity?limit=8','/api/b/activity?limit=8']);
    }finally{globalThis.fetch=original;}
  });
});
