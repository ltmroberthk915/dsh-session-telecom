// ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> --expose-internals verify-queue.cjs [path/to/index.ts]
// All generated files reside in a unique directory next to the script.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { spawnSync } = require('node:child_process')
const { stripTypeScriptTypes } = require('node:module')
const { randomUUID } = require('node:crypto')
const runtime = path.join(path.dirname(process.execPath), 'resources/app.asar/dsh')
const mod = name => path.join(runtime, 'node_modules/@deepseek-ai', name, 'lib/index.js')
const url = path => pathToFileURL(path).href
const source = path.resolve(process.argv[2] || 'packages/session/tool-session-control/src/index.ts')

if (!process.argv.includes('--child')) {
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
  assert.ok(fs.existsSync(mod('dsh-app-boot')))
  const root = fs.mkdtempSync(path.join(__dirname, 'offline-'))
  try {
    const home = path.join(root, 'dsh')
    const system = process.env.SystemRoot || 'C:\\Windows'
    const child = spawnSync(process.execPath, ['--expose-internals', __filename, source, '--child'], {
      cwd: root, timeout: 24000, windowsHide: true, stdio: 'inherit',
      env: {
        ELECTRON_RUN_AS_NODE:'1', DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
        USERPROFILE: root, HOME: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
        SystemRoot: system, PATH: path.join(system,'System32') + ';' + system,
      },
    })
    if (child.error) throw child.error
    process.exitCode = child.status ?? 1
  } finally {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(__dirname))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
} else {
  main().then(()=>process.exit(0), e => { console.error(e); process.exit(1) })
}

async function main() {
  const home = process.env.DSH_HOME
  assert.equal(path.dirname(path.dirname(home)), __dirname)
  const profileDir = path.join(home, 'profiles/probe')
  const bundle = 'offline-control-probe'
  const plugin = path.join(profileDir, 'node_modules', bundle)
  fs.mkdirSync(plugin, { recursive: true })
  const put = (base, name, value) => fs.writeFileSync(path.join(base, name), typeof value === 'string' ? value : JSON.stringify(value))
  const host = name => import(url(mod(name)))
  const code = stripTypeScriptTypes(fs.readFileSync(source,'utf8')).replace(/from ['"]@deepseek-ai\/(dsh-[a-z0-9-]+)['"]/g, (_,name) => 'from ' + JSON.stringify(url(mod(name))))
  put(plugin, 'index.js', code)
  put(plugin, 'package.json', { name:bundle, version:'1.0.0', type:'module', main:'./index.js', dsh:{bundle:{patch:'./cordis.patch.yml'}} })
  put(plugin, 'cordis.patch.yml', '- insert:\n    - id: '+bundle+'\n      name: '+bundle+'\n')
  put(profileDir, 'package.json', {
    name:'dsh-profile-probe', private:true, dependencies:{[bundle]:'1.0.0'},
    dsh: { profile:{ bundles:['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', bundle] } }
  })
  put(profileDir, 'cordis.patch.yml', [
    '- id: web-runtime','  config:', '    printUrl: false','    openBrowser: false',
    '- id: tool-session-control','  disabled: true',
    '- id: session-title-llm','  disabled: true', '- id: agent-default-model',
    '  config:', '    provider: telecom-regression', '    model: fixture', '',
  ].join('\n'))
  const boot = await host('dsh-app-boot')
  const {runProfile} = await import(url(path.join(runtime,'node_modules/@deepseek-ai/dsh/lib/profile-boot.js')))
  const installAnchor = path.join(runtime,'node_modules/@deepseek-ai/dsh/package.json')
  const profile = boot.loadProfileDirectory('dsh',profileDir,installAnchor)
  assert.deepEqual(profile.skippedBundles,[])
  const {ctx,shutdown} = await runProfile({
    environment:boot.loadLayeredEnv('dsh'), profile:'probe', resolvedProfile:{profile,installAnchor}, patchFiles:[], args:['--no-open','--port','0'],
  })
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  const handles = []
  try {
    const {LlmAdapter,createUserMessage} = await host('dsh-llm')
    const provider='telecom-regression',model='fixture',tool='session_send_message'
    const send = 'send-'+randomUUID(), receive = 'recv-'+randomUUID()
    const hold = 'hold-'+randomUUID(), start = 'start-'+randomUUID()
    const actions = [
      {session_id:receive,message:'default-urgent'},
      {session_id:receive,message:'explicit-urgent',mode:'steer'},
      {session_id:receive,message:'deferred',mode:'queue'},
      {session_id:receive,message:'invalid',mode:'invalid'},
    ]
    let index=0, blocked=false
    class Offline extends LlmAdapter {
      async listModels() { return [{id:model,name:model,provider}] }
      async *stream(options) {
        const texts = options.messages.filter(m=>m.role==='user').flatMap(m=>m.content.map(b=>b.text))
        if (texts.includes(hold) && !blocked) {
          blocked=true
          waiting.resolve()
          await release.promise
        }
        const args = texts.includes(start) ? actions[index++] : undefined
        const block = args ? {type:'tool-call',id:'fixture-'+randomUUID(),name:tool,arguments:JSON.stringify(args)} : {type:'text',text:'offline done'}
        yield {type:'block-end',index:0,block}
        yield {type:'finish',reason:{kind:'stop'}}
      }
    }
    ctx.llm.registerAdapter([provider],new Offline())
    assert.equal(ctx.get('agentDefaultModel').currentSelection().provider,provider)
    assert.ok(ctx.tools.get(tool))
    async function create(sessionId,text) {
      const cwd=path.join(home,sessionId)
      fs.mkdirSync(cwd)
      const handle=await ctx.agents.create({sessionId,meta:{cwd},agentOptions:{provider,model}})
      handles.push(handle)
      handle.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}))
      return handle.agent
    }
    const recipient=await create(receive,hold)
    await waiting.promise
    const sender=await create(send,start)
    await sender.whenIdle()
    const log=sender.session.snapshotEvents()
    const results=log.filter(e=>e.type==='tool/result').map(e=>e.data.message)
    const {nextStep,nextTurn}=recipient.inbox
    const texts=messages=>messages.map(m=>m.content.at(-1).text)
    assert.equal(recipient.status,'running')
    assert.deepEqual(texts(nextStep),['default-urgent','explicit-urgent'])
    assert.deepEqual(texts(nextTurn),['deferred'])
    assert.deepEqual(results.map(m=>m.isError),[false,false,false,true])
    assert.match(results[3].content[0].text,/mode/i)
    const messages=[...nextStep,...nextTurn]
    const records=recipient.session.snapshotEvents().filter(e=>e.type==='agent/inbox/spliced' &&
      e.data.inserted.some(m=>m.source.kind==='agent-message'))
    assert.deepEqual(records.map(e=>e.data.target),['next-step','next-step','next-turn'])
    assert.deepEqual(records.flatMap(e=>e.data.inserted.map(m=>m.id)), messages.map(m=>m.id))
    for (const [n,msg] of messages.entries()) {
      assert.deepEqual(msg.source,{kind:'agent-message',form:'relay',senderSessionId:send})
      assert.deepEqual(JSON.parse(results[n].content[0].text),{message_id:msg.id})
    }
    release.resolve()
    await recipient.whenIdle()
    const history=recipient.session.snapshotEvents()
    const deliveries=history.filter(e=>e.type==='user/message' && e.data.source?.kind==='agent-message')
    assert.equal(deliveries.length,3)
    assert.deepEqual(deliveries.map(e=>e.data.id).sort(),messages.map(m=>m.id).sort())
    const firstEnd=history.findIndex(e=>e.type==='turn/end')
    assert.ok(firstEnd>=0 && history.findIndex(e=>e.type==='user/message' && e.data.id===messages[2].id)>firstEnd)
    console.log('PASS isolated Host: default steer, explicit steer, next-turn delivery, invalid mode refused, receipt and sender identity, no duplicate')
  } finally {
    release.resolve()
    for (const h of handles.reverse()) await h.dispose()
    await shutdown.shutdown(0)
  }
}
