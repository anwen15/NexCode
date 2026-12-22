import { getAgent, type AgentAdapter } from './agents.js'

function demoDecision(round=0) {
  const worker = (id:string,goal:string,dependsOn:string[]=[]) => ({id,goal,scope:'read-only',dependsOn,
    acceptance:'列明依据和未验证项',deliverable:'简短核查报告'})
  if (!round) return {action:'add',reason:'先分别检查实现与测试覆盖。',tasks:[
    {...worker('design','检查模块调用关系'),review:'independent'},
    {...worker('coverage','检查测试覆盖范围'),review:'independent'}]}
  if (round===1) return {action:'add',reason:'两份报告尚未核对异常路径，追加交叉验证。',
    tasks:[{...worker('verify','交叉核查异常路径',['design','coverage']),review:'resolve'}]}
  return {action:'finish',answer:'离线演示完成。总 Agent 收到实现和测试报告后追加了异常路径核查，并验收了三份模拟报告。未实际分析仓库。',
    evidence:['design','coverage','verify'],memory:{topic:'核查流程',body:'对实现和测试覆盖的分歧，补充最小只读复现步骤。'}}
}

export function resolveDemoAgent(name:string):AgentAdapter {
  const { capabilities } = getAgent(name)
  return {
    transport:'demo',capabilities,
    manageAccount() { return undefined },
    async execute(task, inputs, options) {
      const {demoInteractive,onReady,onMessage,memory,handoff,workspace,observe,verifyCapabilities,signal}=options
      let generation=memory.generation
      const start=()=>{
        signal?.throwIfAborted()
        verifyCapabilities?.(capabilities)
        observe?.(generation,{kind:'profile',profile:{provider:name,transport:'demo',implementationVersion:'1',
          protocolVersion:'local',schemaRevision:'1',declared:capabilities,confirmed:capabilities,extensions:[],observedAt:Date.now()}})
        observe?.(generation,{kind:'sending'})
      }
      const finish=()=>{
        observe?.(generation,{kind:'foreground-ended'})
        observe?.(generation,{kind:'closed'})
      }
      start()
      try {return await simulate()}
      finally {finish()}

      function simulate():string|Promise<string> {
        const source=handoff && 'save' in handoff ? handoff : undefined
        const target=handoff && 'claim' in handoff ? handoff : undefined
        if (task.files || task.writer || task.candidateReview) return new Promise(resolve=>setTimeout(resolve,80)).then(()=>{
          if (target) target.confirm(target.claim().ack)
          if (task.writer) {
            if (!workspace) throw new Error('缺少演示工作区')
            signal?.throwIfAborted()
            verifyCapabilities?.(capabilities)
            observe?.(generation,{kind:'write',id:task.id})
            workspace.write({content:'NexCode sample · '+task.id+'\n'})
            observe?.(generation,{kind:'written',id:task.id})
            return '演示改动已写入独立样例仓库。未运行项目测试。'
          }
          if (task.candidateReview) return 'PASS\n离线模拟复核，仅用于演示差异与审批。'
          return JSON.stringify(task.round ? {action:'finish',answer:'样例差异已准备好，请核对后决定是否合入演示仓库。',evidence:['review-1','review-2']} :
            {action:'add',reason:'按授权文件分工，完成后独立复核。',tasks:(task.files ?? []).map(f=>({goal:'写入示例到 '+f.file}))})
        })
        if (task.coordinator || task.acceptance) {
          if (source && !target && (task.id==='coverage' || task.id==='coord-1')) {
            return new Promise(resolve=>setTimeout(resolve,450)).then(async()=>{
              memory.open('demo-source-'+task.id,'demo-turn')
              if (task.coordinator) throw Object.assign(new Error('模拟额度耗尽'),{code:'USAGE_LIMIT'})
              await source.save({mode:'request',completed:'已核对正常路径',pending:'异常路径待验证',nextAction:'检查取消分支'})
              throw Object.assign(new Error('模拟主动交接'),{code:'HANDOFF_STOPPED'})
            })
          }
          if (task.replyTo) return new Promise<string>(resolve=>setTimeout(()=>resolve(JSON.stringify({
            action:'reply',answer:'覆盖异常分支，标明无法实际验证的路径。'})),1000))
          if (task.id==='design' && !task.resumed) return new Promise<string>(resolve=>setTimeout(()=>resolve(JSON.stringify({
            action:'ask',to:'coordinator',question:'异常分支也要核对吗？',progress:'已梳理主要调用关系，待确认核查范围。'})),400))
          const output = task.coordinator ? JSON.stringify(demoDecision(task.round)) :
            '模拟核查 · ' + task.title + (task.dependsOn.length ? '，已读取 ' + Object.keys(inputs).join('、') : '')
          if (!demoInteractive && !target) return output
          return Promise.resolve().then(()=>{
            // Exercise the same Host-side ownership checks, after the dispatch is active.
            memory?.open('demo-'+task.id,'demo-turn')
            if (target) target.confirm(target.claim().ack)
            const requestId=memory?.usage({modelContextWindow:100000,last:{totalTokens:task.id==='verify'?72000:24000}})
            if (requestId) memory.save({requestId,goal:task.title ?? task.id,completed:['已核对模拟报告'],
              evidence:task.dependsOn,decisions:[],pending:['核对异常路径'],inFlight:[],nextAction:'核对后交付模拟结论'})
            if (requestId) {
              finish()
              const next=memory.rotate(task.prompt)
              options.onGeneration?.(next.generation)
              generation=next.generation
              start()
              const claim=next.claim(task.prompt)
              next.open('demo-resumed-'+task.id,'demo-turn-2')
              next.confirm(task.prompt,claim.confirm)
              next.usage({modelContextWindow:100000,last:{totalTokens:9000}})
            }
            return new Promise<string>(resolve=>setTimeout(()=>resolve(output),800))
          })
        }
        const report = task.dependsOn.length
          ? `模拟汇总：${Object.values(inputs).join('、')}`
          : `模拟报告 ${task.id} (${task.account})`
        if (!demoInteractive) return report
        return new Promise(resolve => {
          const notes:string[] = []
          onReady?.(async text => {
            notes.push(text)
            onMessage?.('离线演示已收到补充要求。')
          })
          setTimeout(() => resolve([report, ...notes.map(text => '模拟介入：' + text)].join('\n')), 12000)
        })
      }
    }
  }
}
