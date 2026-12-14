import { test, expect } from 'bun:test'
import { analyze } from './soak-report.mjs'
const sample = {done:1,rounds:1,elapsedMs:1000,pssKiB:1000,javaKiB:400,nativeKiB:300,backgroundCycles:1,routeChanges:2}
const final = {memory:{},rounds:1,writes:1,stored:1,replayed:2,requests:17,conflicts:1,lostAcksRecovered:1,interruptedReadsRecovered:1,withdrawalAndRegrant:true}
const end = {status:'passed',cleanup:true}
test('running and stalled cannot report a false pass', () => {
    expect(analyze('running',[sample],12).state).toBe('running')
    expect(analyze('running',[sample],700000).state).toBe('stalled')
    expect(analyze('failed 1',[sample],700000).state).toBe('failed')
})
test('requires exact counts, route cycles, duration and cleanup', () => {
    expect(analyze('passed',[sample,final,end],1).writes).toBe(1)
    for (const bad of [{stored:2},{writes:0},{replayed:1},{requests:15},{withdrawalAndRegrant:false}]) {
        expect(() => analyze('passed',[sample,{...final,...bad},end],1)).toThrow()
    }
    expect(() => analyze('passed',[sample,final],1)).toThrow()
    expect(() => analyze('passed',[sample,final,end],1,{rounds:1,cycleEvery:1,interval:0,dwell:2000})).toThrow()
})
test('trend ignores a single peak, requires sufficient history and rejects regressions', () => {
    const rows = Array.from({length:20},(_,i)=>({...sample,done:i+1,rounds:20,elapsedMs:i*120000,pssKiB:i===19?5000:1000}))
    expect(analyze('running',rows,1).memoryKiB.pssKiB.KiBPerHour).toBe(0)
    expect(analyze('running',rows.slice(0,4),1).memoryKiB.pssKiB.KiBPerHour).toBeUndefined()
    expect(() => analyze('running',rows.reverse(),1)).toThrow()
})

test('process-death mode requires exactly one write and read-only restart', () => {
    const config = { rounds:1, interval:0, cycleEvery:1, dwell:100, processDeath:true }
    const result = { ...final, requests:19, lifecycleDiscoveries:2 }
    const evidence = { processDeath:true, coldCalls:['POST commands 200','GET receipt 200','GET messages 200'],
        storedAfterRestart:1, commandsRevoked:true }
    expect(analyze('passed',[sample,result,evidence,end],0,config).processDeath).toBe('passed')
    expect(() => analyze('passed',[sample,result,end],0,config)).toThrow()
    expect(() => analyze('passed',[sample,result,{...evidence,storedAfterRestart:2},end],0,config)).toThrow()
    expect(() => analyze('passed',[sample,result,{...evidence,coldCalls:[...evidence.coldCalls,'POST commands 200']},end],0,config)).toThrow()
})

test('offline restart must prove a failed read before the successful receipt without another POST', () => {
    const config = { rounds:1, interval:0, cycleEvery:1, dwell:100, processDeath:true, offlineRestart:true }
    const result = { ...final, requests:19, lifecycleDiscoveries:2 }
    const evidence = { processDeath:true, offlineRestart:true, storedAfterRestart:1, commandsRevoked:true,
        coldCalls:['POST commands 200','GET receipt 503','GET receipt 200','GET messages 200'] }
    expect(analyze('passed',[sample,result,evidence,end],0,config).offlineRestart).toBe('passed')
    for (const patch of [{offlineRestart:false},{coldCalls:evidence.coldCalls.filter(c => !c.includes('503'))},
        {coldCalls:[...evidence.coldCalls,'POST commands 200']}]) {
        expect(() => analyze('passed',[sample,result,{...evidence,...patch},end],0,config)).toThrow()
    }
})

test('fails closed on an app or instrumentation APK changed during setup', () => {
    const config = { apkSha256:'a'.repeat(64), testApkSha256:'b'.repeat(64) }
    const answer = {...final,...config}
    expect(analyze('passed',[sample,answer,end],0,config).apkSha256).toBe(config.apkSha256)
    for (const key of Object.keys(config)) {
        expect(() => analyze('passed',[sample,{...answer,[key]:'c'.repeat(64)},end],0,config)).toThrow()
    }
    expect(() => analyze('passed',[sample,answer,answer,end],0,config)).toThrow()
})
