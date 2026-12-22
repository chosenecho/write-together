import {build} from 'esbuild'
import {readFile,writeFile} from 'node:fs/promises'
const {outputFiles:[bundle],metafile}=await build({entryPoints:['../client.js'],metafile:true,bundle:true,write:false,minify:true,
  legalComments:'inline',format:'iife',globalName:'WritingClient',target:'es2022'})
const roots=new Set(Object.keys(metafile.inputs).map(file=>file.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean))
const notices=await Promise.all([...roots].map(async root=>root.slice(13)+'\n'+await readFile(root+'/LICENSE','utf8')))
await writeFile('../bundle.js', '/*!\n'+notices.join('\n')+'\n*/\n'+
  "window.__ModuleLoader__.load({id:'dsh-writing',factory(require){\n"+
  bundle.text+'return WritingClient.createClient(require)\n}})\n')
