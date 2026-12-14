import { defineConfig } from 'vite'

// Keep public discovery independent of the React settings app and its session.
export default defineConfig({
  build: { rolldownOptions: { input: ['index.html', 'configure.html'] } },
})
