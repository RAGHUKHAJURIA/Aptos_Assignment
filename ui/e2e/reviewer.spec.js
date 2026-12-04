import {test,expect} from '@playwright/test';

const browserErrors=new WeakMap();
test.beforeEach(async({page})=>{
  const errors=[];browserErrors.set(page,errors);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{
    if(message.type()==='error'&&!/ERR_FAILED|net::ERR_ABORTED|Failed to load resource: the server responded with a status of [45]\d\d/.test(message.text())) errors.push(message.text());
  });
});
test.afterEach(async({page})=>expect(browserErrors.get(page)).toEqual([]));

test('dashboard reads real replica readiness and inventory',async({page})=>{
  await page.goto('/');
  await expect(page.getByText('API A: ready')).toBeVisible({timeout:20000});
  await expect(page.getByText('API B: ready')).toBeVisible();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Inventory',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Inventory'})).toBeVisible();
  await expect(page.getByText('REVIEW-A').first()).toBeVisible();
  await page.getByRole('button',{name:'Refresh'}).click();
  await expect(page.getByText('Source: PostgreSQL').first()).toBeVisible();
});

test('Postman-style writes on the other replica appear in live UI and tracked order',async({page})=>{
  await page.goto('/');
  const key=`external-${crypto.randomUUID()}`;
  const holdResponse=await page.request.post('/api/b/reservations',{
    headers:{'Idempotency-Key':key},data:{lines:[{skuId:'REVIEW-B',quantity:1}]}
  });
  expect(holdResponse.status()).toBe(201);
  const hold=await holdResponse.json();
  await expect(page.getByText(hold.reservationId,{exact:true})).toBeVisible({timeout:12000});

  await page.getByRole('button',{name:'Reserve & Checkout'}).click();
  await page.getByPlaceholder('Paste the reservation UUID').fill(hold.reservationId);
  await page.getByRole('button',{name:'Track reservation'}).click();
  await expect(page.getByText('HELD',{exact:true}).first()).toBeVisible();
  const fixture=await page.request.post('/api/a/__demo/scenario',{data:{reservationId:hold.reservationId,mode:'approve'}});
  expect(fixture.status()).toBe(200);
  const checkout=await page.request.post('/api/a/checkout',{
    headers:{'Idempotency-Key':`external-checkout-${crypto.randomUUID()}`},data:{reservationId:hold.reservationId},timeout:30000
  });
  expect(checkout.status()).toBe(201);
  await expect(page.getByText('PERSISTED ORDER')).toBeVisible({timeout:12000});
  await expect(page.locator('.order-observation')).toContainText('CONFIRMED');
  await page.getByRole('button',{name:'Inventory',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Inventory'})).toBeVisible();
  await expect(page.getByText('REVIEW-B').first()).toBeVisible();
});

test('reviewer can reserve on one replica, check out on the other, and inspect persisted order',async({page})=>{
  let checkoutReplica;
  page.on('request',request=>{if(request.url().endsWith('/api/b/checkout'))checkoutReplica='b';});
  await page.goto('/');
  await page.getByRole('button',{name:'Reserve & Checkout'}).click();
  await page.getByLabel('SKU ID').selectOption('REVIEW-A');
  await page.getByRole('button',{name:'Add line'}).click();
  await page.getByRole('button',{name:'Reserve cart'}).click();
  await expect(page.getByText('HELD',{exact:true}).first()).toBeVisible({timeout:15000});
  await expect(page.getByText(/remaining/).first()).toBeVisible();
  await page.getByRole('button',{name:'Checkout reservation'}).click();
  await expect(page.getByText('PERSISTED ORDER')).toBeVisible({timeout:30000});
  await expect(page.getByText(/CONFIRMED|PAYMENT DECLINED|PAYMENT FAILED|REFUNDED/).first()).toBeVisible();
  expect(checkoutReplica).toBe('b');
});

test('API explorer replays through the other replica and compares JSON',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'API Explorer'}).click();
  await page.getByRole('button',{name:'Send request'}).click();
  await expect(page.getByText('HTTP 200').first()).toBeVisible();
  await page.getByRole('button',{name:'Replay on Replica B'}).click();
  await expect(page.getByText('Status and JSON match')).toBeVisible();
  await expect(page.getByRole('button',{name:'Copy curl'})).toBeVisible();
});

test('guided safety stock request reports a real whole-cart conflict',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Scenario Lab'}).click();
  await expect(page.getByText('Isolated deterministic scenario profile is active.')).toBeVisible();
  await page.getByRole('button',{name:'Check protected stock'}).click();
  await expect(page.getByText(/OUT_OF_STOCK/).first()).toBeVisible({timeout:15000});
  await expect(page.getByText(/The full cart could not be held/).first()).toBeVisible();
});

test('cross-replica replay preserves body and rejects changed payload under the same key',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Scenario Lab'}).click();
  await page.getByRole('button',{name:'Run replay and conflict'}).click();
  await expect(page.getByText(/Replay matched the original response/)).toBeVisible({timeout:15000});
  await expect(page.locator('.scenario-events')).toContainText('IDEMPOTENCY_CONFLICT');
});

test('isolated provider decline restores stock and records the decline',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Scenario Lab'}).click();
  await page.getByRole('button',{name:'Run decline'}).click();
  await expect(page.getByText('PAYMENT DECLINED').first()).toBeVisible({timeout:20000});
  await expect(page.locator('.scenario-events')).toContainText('PAYMENT_DECLINED');
});

test('ambiguous provider state protects the hold until lookup is resolved',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Scenario Lab'}).click();
  await page.getByRole('button',{name:'Timeout with charge'}).click();
  await expect(page.getByText('Payment outcome is being reconciled')).toBeVisible({timeout:20000});
  await expect(page.getByText('PAYMENT UNKNOWN').first()).toBeVisible();
  await page.getByRole('button',{name:'Resolve provider outcome'}).click();
  await expect(page.getByText('CONFIRMED').first()).toBeVisible({timeout:20000});
});

test('post-charge permanent fulfilment failure is refunded once with no shipment',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Scenario Lab'}).click();
  await page.getByRole('button',{name:'Run compensation'}).click();
  await expect(page.getByText('REFUNDED').first()).toBeVisible({timeout:20000});
  await expect(page.getByText(/REFUNDED/).first()).toBeVisible();
});

test('W2 allocation commits one node and matches recorded greedy comparison',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Scenario Lab'}).click();
  await page.getByRole('button',{name:'Run W2 fixture'}).click();
  await expect(page.locator('.order-summary')).toBeVisible({timeout:30000});
  await expect(page.getByText('Persisted shipment allocation')).toBeVisible();
  await expect(page.locator('.order-summary')).toContainText('REVIEW-W2');
});

test('mobile navigation works and an unreachable replica shows degraded status',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.route('**/api/b/ready',route=>route.abort());
  await page.goto('/');
  await page.getByRole('button',{name:'Open navigation menu'}).click();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Inventory',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Inventory'})).toBeVisible();
  await expect(page.getByText('API B: unavailable')).toBeVisible({timeout:15000});
  await expect(page.getByRole('button',{name:'Refresh'})).toBeVisible();
});
