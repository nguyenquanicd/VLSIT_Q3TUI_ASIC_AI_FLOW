import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {invokeAddon} from '../../src/server/runtime/extensions/host'
import type {AddonSource} from '../../src/server/runtime/extensions/source'

const work=mkdtempSync(join(tmpdir(),'q3-bench-'))
const addon:AddonSource={source:'benchmark',revision:'fixture',code:`
export default {
parsers:{async count(ctx){
let count=0
for await (const line of ctx.lines) if (line==='design')count++
ctx.diagnostic({severity:'info',message:String(count)})
}},
async runner(ctx){for(let i=0;i<100;i++)await ctx.checkpoint.load()}
}`}
const signal=new AbortController().signal
async function measure(name:string,run:()=>Promise<unknown>){
await run()
const samples=[]
for(let i=0;i<11;i++){
const start=performance.now()
await run()
samples.push(performance.now()-start)
}
samples.sort((a,b)=>a-b)
console.log(name,'median ms',samples[5]?.toFixed(2),'max ms',samples.at(-1)?.toFixed(2))
}
try{
await measure('inspect',()=>invokeAddon(addon,{kind:'inspect'},signal))
await measure('runner 100 IPC reads',()=>invokeAddon(addon,{kind:'runner',context:{}},signal,async()=>null))
const logPath=join(work,'log')
for(const count of [1000,100000]){
writeFileSync(logPath,'design\n'.repeat(count))
await measure(`parse ${count} lines`,async()=>{
const result=await invokeAddon(addon,{kind:'parser',name:'count',callId:'fixture',logPath},signal)
if(!Array.isArray(result)||result[0]?.message!==String(count))throw Error('Incorrect line count')
})
}
}finally{rmSync(work,{recursive:true,force:true})}
