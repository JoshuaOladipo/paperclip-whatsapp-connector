import { readFile, access, mkdir, copyFile, realpath, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const root=resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args=process.argv.slice(2);
const check=args.includes('--check');
const targetArg=args.find(arg=>!arg.startsWith('--'));
if (!targetArg || args.some(arg=>arg.startsWith('--') && arg!=='--check')) {
  console.error('Usage: node scripts/install.mjs /path/to/paperclip [--check]'); process.exit(2);
}
const target=await realpath(resolve(targetArg));
const manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
const patch=await readFile(join(root,'patches/native-integration.patch'));
if(createHash('sha256').update(patch).digest('hex')!==manifest.patchSha256) throw Error('Patch integrity mismatch');
const git=(...args)=>{
  const result=spawnSync('git',['-C',target,...args],{input:patch,encoding:'utf8'});
  if(result.error) throw result.error;
  if(result.status!==0) throw Error(result.stderr || 'git failed');
};
await access(join(target,'server/src/services/chat-channels.ts'),constants.R_OK);
git('apply','--check','-');
for(const name of manifest.files) {
  if(name.startsWith('/') || name.split('/').includes('..')) throw Error('Invalid overlay path');
  const destination=join(target,name);
  let ancestor=dirname(destination);
  while(ancestor!==target) {
    try { if((await lstat(ancestor)).isSymbolicLink()) throw Error(`Refusing symlink: ${ancestor}`); }
    catch(error) { if(error.code!=='ENOENT') throw error; }
    ancestor=dirname(ancestor);
  }
  try { await lstat(destination); throw Error(`Refusing to overwrite existing overlay: ${relative(target,destination)}`); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
}
console.log('Compatibility check passed.');
if(!check) {
  git('apply','-');
  for(const name of manifest.files) {
    const destination=join(target,name);
    await mkdir(dirname(destination),{recursive:true});
    await copyFile(join(root,'overlay',name),destination,constants.COPYFILE_EXCL);
  }
  console.log('Source integration installed. Review git diff, install host dependencies, regenerate the host lockfile, build and restart Paperclip.');
}
