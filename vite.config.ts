import { defineConfig } from 'vite'
import { sampleRows } from './src/ui/sample-rows'

// Keep public discovery independent of the React settings app and its session.
export default defineConfig({
  plugins: [
    {
      name: 'sample-rows',
      transformIndexHtml(html) {
        return html.replace('<!-- sample-rows -->', sampleRows)
      },
    },
  ],
  build: { rolldownOptions: { input: ['index.html', 'configure.html'] } },
})
