import {defineConfig} from '@playwright/test'
export default defineConfig({
 testDir:'./e2e',workers:1,timeout:60000, use:{baseURL:'http://localhost:8790'},
 webServer:{command:'npm run dev:fixture',url:'http://localhost:8790/configure',timeout:90000,reuseExistingServer:false}
})
