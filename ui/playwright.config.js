import {defineConfig,devices} from '@playwright/test';
export default defineConfig({
  testDir:'./e2e',
  testMatch:process.env.RUN_CLEAN_STACK==='1'?'clean-stack.spec.js':'reviewer.spec.js',
  timeout:60000,
  retries:0,
  reporter:'list',
  use:{baseURL:process.env.REVIEWER_URL||'http://reviewer:8080',trace:'retain-on-failure'},
  projects:[{name:'chromium',use:{...devices['Desktop Chrome']}}]
});
