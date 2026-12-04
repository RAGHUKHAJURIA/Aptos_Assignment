import {test,expect} from '@playwright/test';

test('ordinary Compose UI reserves through A and completes checkout through B',async({page})=>{
  await page.goto('/');
  await expect(page.getByText('API A: ready')).toBeVisible({timeout:20000});
  await expect(page.getByText('API B: ready')).toBeVisible();
  await page.getByRole('button',{name:'Reserve & Checkout'}).click();
  await expect(page.getByLabel('Reservation replica')).toContainText('localhost:3401');
  await page.getByLabel('SKU ID').selectOption('SKU-A');
  await page.getByRole('button',{name:'Add line'}).click();
  await page.getByRole('button',{name:'Reserve cart'}).click();
  await expect(page.getByText('HELD',{exact:true}).first()).toBeVisible({timeout:15000});
  await expect(page.getByLabel('Checkout replica')).toContainText('localhost:3402');
  await page.getByLabel('Checkout replica').selectOption('b');
  await page.getByRole('button',{name:'Checkout reservation'}).click();
  await expect(page.getByText('PERSISTED ORDER')).toBeVisible({timeout:30000});
  await expect(page.getByText(/CONFIRMED|PAYMENT DECLINED|PAYMENT FAILED|REFUNDED/).first()).toBeVisible({timeout:60000});
});
