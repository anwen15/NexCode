import { getAgent } from './agents.js'

function demoDecision(round) {
  const worker = (id,goal,dependsOn=[]) => ({id,goal,scope:'read-only',dependsOn,
    acceptance:'列明依据和未验证项',deliverable:'简短核查报告'})
  if (!round) return {action:'add',reason:'先分别检查实现与测试覆盖。',tasks:[
    {...worker('design','检查模块调用关系'),review:'independent'},
    {...worker('coverage','检查测试覆盖范围'),review:'independent'}]}
  if (round===1) return {action:'add',reason:'两份报告尚未核对异常路径，追加交叉验证。',
    tasks:[{...worker('verify','交叉核查异常路径',['design','coverage']),review:'resolve'}]}
  return {action:'finish',answer:'离线演示完成。总 Agent 收到实现和测试报告后追加了异常路径核查，并验收了三份模拟报告。未实际分析仓库。',
    evidence:['design','coverage','verify'],memory:{topic:'核查流程',body:'对实现和测试覆盖的分歧，补充最小只读复现步骤。'}}
}

export function resolveDemoAgent(name) {
  const { capabilities } = getAgent(name)
  return {
    capabilities,
    manageAccount() {},
    execute(task, inputs, { demoInteractive, onReady, onMessage, memory } = {}) {
      if (task.coordinator || task.acceptance) {
        if (task.replyTo) return new Promise(resolve=>setTimeout(()=>resolve(JSON.stringify({
          action:'reply',answer:'覆盖异常分支，标明无法实际验证的路径。'})),1000))
        if (task.id==='design' && !task.resumed) return new Promise(resolve=>setTimeout(()=>resolve(JSON.stringify({
          action:'ask',to:'coordinator',question:'异常分支也要核对吗？',progress:'已梳理主要调用关系，待确认核查范围。'})),400))
        const output = task.coordinator ? JSON.stringify(demoDecision(task.round)) :
          '模拟核查 · ' + task.title + (task.dependsOn.length ? '，已读取 ' + Object.keys(inputs).join('、') : '')
        if (!demoInteractive) return output
        return Promise.resolve().then(()=>{
          // Exercise the same Host-side ownership checks, after the dispatch is active.
          memory?.open('demo-'+task.id,'demo-turn')
          const requestId=memory?.usage({modelContextWindow:100000,last:{totalTokens:task.id==='verify'?72000:24000}})
          if (requestId) memory.save({requestId,goal:task.title,completed:['已核对模拟报告'],
            evidence:task.dependsOn,decisions:[],pending:['核对异常路径'],inFlight:[],nextAction:'核对后交付模拟结论'})
          if (requestId) {
            const next=memory.rotate(task.prompt)
            const claim=next.claim(task.prompt)
            next.open('demo-resumed-'+task.id,'demo-turn-2')
            next.confirm(task.prompt,claim.confirm)
            next.usage({modelContextWindow:100000,last:{totalTokens:9000}})
          }
          return new Promise(resolve=>setTimeout(()=>resolve(output),800))
        })
      }
      const report = task.dependsOn.length
        ? `模拟汇总：${Object.values(inputs).join('、')}`
        : `模拟报告 ${task.id} (${task.account})`
      if (!demoInteractive) return report
      return new Promise(resolve => {
        const notes = []
        onReady(text => {
          notes.push(text)
          onMessage('离线演示已收到补充要求。')
        })
        setTimeout(() => resolve([report, ...notes.map(text => '模拟介入：' + text)].join('\n')), 12000)
      })
    }
  }
}
