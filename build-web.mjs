import {cp,mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.dirname(fileURLToPath(import.meta.url));
const source=path.join(root,'public');
const output=path.join(root,'web');
await mkdir(output,{recursive:true});
await cp(source,output,{recursive:true,force:true});
// Watchtower results are published as static JSON next to the page.
const watchtower=path.join(root,'watchtower','results');
await cp(watchtower,path.join(output,'watchtower'),{recursive:true,force:true}).catch(()=>{});
const index=path.join(output,'index.html');
const html=await readFile(index,'utf8');
if(!html.includes('<html lang="en">'))throw Error('Cannot mark the hosted page');
await writeFile(index,html.replace('<html lang="en">','<html lang="en" data-hosted="true">'));
console.log(`Built Vercel web preview in ${output}`);
