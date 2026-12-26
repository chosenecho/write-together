import {build} from 'esbuild'
import {readFile,writeFile} from 'node:fs/promises'
// wire.mjs lives above the editor. Resolve its package imports from the
// lockfile directory even when an ancestor also has a matching node_modules.
const editorDependencies = {
  name: 'editor-dependencies',
  setup(builder) {
    builder.onResolve({filter: /^(zod|@deepseek-ai\/dsh-typert-protocol)(\/|$)/}, args => {
      if (args.resolveDir === process.cwd() || args.resolveDir.includes('node_modules')) return
      return builder.resolve(args.path, {kind: args.kind, resolveDir: process.cwd()})
    })
  }
}
const {outputFiles:[bundle],metafile}=await build({plugins:[editorDependencies],stdin:{contents:"import {createClient} from '../client.js';import {remote} from '../wire.mjs';export const start=require=>createClient(require,undefined,window,remote)",resolveDir:process.cwd()},metafile:true,bundle:true,write:false,minify:true,
  legalComments:'inline',format:'iife',globalName:'WritingClient',target:'es2022'})
for (const file of Object.keys(metafile.inputs)) {
  if (file.includes('/node_modules/') && !file.startsWith('node_modules/'))
    throw new Error('Editor dependency outside markdown/node_modules: '+file)
}
const roots=new Set(Object.keys(metafile.inputs).map(file=>file.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean))
const notices=await Promise.all([...roots].map(async root=>root.slice(13)+'\n'+await readFile(root+'/LICENSE','utf8').catch(async e=>{if(!root.includes('@deepseek-ai'))throw e;return 'MIT License (DeepSeek Harness)'})))
await writeFile('../bundle.js', '/*!\n'+notices.join('\n')+'\n*/\n'+
  "window.__ModuleLoader__.load({id:'dsh-writing-together',factory(require){\n"+
  bundle.text+'return WritingClient.start(require)\n}})\n')
