import { bridge } from './http.mjs'

await bridge('https://colaboratory.googleapis.com/mcp', 'COLAB_ACCESS_TOKEN')
