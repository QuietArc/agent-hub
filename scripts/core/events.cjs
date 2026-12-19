'use strict';
const fs=require('node:fs'),path=require('node:path');
function record(dir,kind,agent,name) {
  try {
    const file=path.join(dir,'operations.jsonl');
    if(fs.lstatSync(file,{throwIfNoEntry:false})?.isSymbolicLink())return;
    fs.appendFileSync(file,JSON.stringify({kind,agent,name,at:new Date().toISOString()})+'\n');
  }catch(_){}
}
function schedule(ctx,session) {
  if(!session?.sessionDir)return;
  const dir=path.join(ctx.projectRoot,'_tools'),file=path.join(dir,'awo.cjs');
  if(!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile())return;
  const args=[file,'--background'];
  if(session.isSharedProject)args.push(session.containerName);
  const child=require('node:child_process').spawn(process.execPath,args,{
    cwd:dir,windowsHide:true,detached:true,stdio:'ignore',env:{...process.env,AWO_PROJECT_ROOT:ctx.projectRoot}
  });
  child.on('error',()=>record(dir,'maintenance-failed',ctx.agentKey,''));
  child.unref();
}
module.exports={record,schedule};
