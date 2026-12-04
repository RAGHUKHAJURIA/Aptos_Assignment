import { defineConfig } from 'vite';
export default defineConfig({
  esbuild:{jsx:'automatic'},
  test:{environment:'jsdom',include:['src/**/*.test.js']},
  server:{proxy:{'/api/a':{target:'http://127.0.0.1:3001',rewrite:path=>path.replace(/^\/api\/a/,'')},
    '/api/b':{target:'http://127.0.0.1:3002',rewrite:path=>path.replace(/^\/api\/b/,'')}}}
});
