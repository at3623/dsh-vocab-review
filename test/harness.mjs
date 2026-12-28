/**
 * Offline harness for dsh-vocab-review (Host half).
 *
 * Covers: import → queue, answer parsing, Stop/Resume (loop-level, queue kept,
 * no prompt while stopped), daily total/new quota stops with the 今日已达上限
 * message, date-rollover reset, runtime settings edits, and once-per-day
 * timestamp-based reminders. The real committed `assistant/message` shape is
 * used, and `sessionController.prompt` asserts it receives an AbortSignal.
 *
 * Run: node test/harness.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'vocab-review-test-'))
process.env.DSH_HOME = join(root, 'home')

const { apply } = await import('../index.js')

function today() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function makeCtx(sessionId = 'session-test', options = {}) {
  const tools = new Map()
  const sections = []
  const contexts = []
  const handlers = new Map()
  const routes = []
  const prompts = []
  const timerCallbacks = []
  const qqPushes = []
  const actionLog = []
  const sessions = options.sessions || []
  const archived = options.archived || []
  const ctx = {
    logger: { info() {}, warn() {} },
    get(name) {
      return ctx[name]
    },
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    on(name, handler) {
      const list = handlers.get(name) || []
      list.push(handler)
      handlers.set(name, list)
      return () => {}
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
        return () => {
          const index = sections.indexOf(definition)
          if (index >= 0) sections.splice(index, 1)
        }
      },
      context(definition) {
        contexts.push(definition)
        return () => {
          const index = contexts.indexOf(definition)
          if (index >= 0) contexts.splice(index, 1)
        }
      },
    },
    tools: {
      register(definition) {
        assert.equal(tools.has(definition.name), false, `duplicate tool ${definition.name}`)
        tools.set(definition.name, definition)
        return () => {}
      },
      // The QQ channel delivers through dsh-qq-bot's own tool; when the harness
      // opts in, the send is captured instead of touching a real QQ chat.
      get(name) {
        if (name !== 'send_qq_message' || !options.qqSend) return undefined
        return {
          name,
          description: '',
          parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'string' }, render: () => [] },
          async execute(args) {
            qqPushes.push(String(args && args.text ? args.text : ''))
            return '已推送到 QQ'
          },
        }
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    sessionController: {
      async prompt(request, signal) {
        assert.ok(signal instanceof AbortSignal, 'sessionController.prompt receives an AbortSignal')
        prompts.push({ request })
        return { accepted: true }
      },
      async list() {
        return { items: sessions }
      },
    },
    agents: {
      list: () => [agent],
      get: (id) => (id === agent.id ? agent : undefined),
    },
    workspaceRegistry: {
      archivedSessionIds: archived,
    },
    // Optional in tests: the Host's connection trust fence. When omitted the
    // plugin falls back to its local Origin check.
    connection: options.connection,
    jobs: {
      list: (caller) => {
        actionLog.push(['jobs.list', caller])
        return options.jobs || []
      },
      kill: (id, caller, reason) => {
        actionLog.push(['jobs.kill', id, caller, reason])
      },
    },
    terminals: {
      list: (owner) => {
        actionLog.push(['terminals.list', owner.id])
        return options.terminals || []
      },
      kill: async (owner, id, reason) => {
        actionLog.push(['terminals.kill', id, reason])
      },
    },
    subagents: {
      listDescendants: async (sessionId) => {
        actionLog.push(['subagents.listDescendants', sessionId])
        return options.children || []
      },
      interrupt: (childId, authority) => {
        actionLog.push(['subagents.interrupt', childId, authority && authority.kind])
      },
    },
    timer: {
      interval(callback) {
        timerCallbacks.push(callback)
        return () => {}
      },
      timeout() {
        return () => {}
      },
    },
  }
  const scoped = {
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    get(name) {
      return ctx[name]
    },
    get systemPrompt() {
      return ctx.systemPrompt
    },
  }
  const agent = {
    id: sessionId,
    session: { id: sessionId },
    ctx: scoped,
    status: 'idle',
    cancel(cause, cancelOptions) {
      actionLog.push(['agent.cancel', cause, cancelOptions])
      this.status = 'idle'
    },
  }
  return { ctx, agent, tools, sections, contexts, handlers, routes, prompts, timerCallbacks, actionLog, qqPushes }
}

function fire(env, event, session = { id: 'session-test' }) {
  for (const handler of env.handlers.get('session/event') || []) handler(session, event)
}

function answerText(text) {
  return { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }
}

function userText(text, session = { id: 'session-test' }) {
  return { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } }
}

function fireUser(env, text, session = { id: 'session-test' }) {
  fire(env, userText(text), session)
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function callRoute(env, method, path, body, headers = {}) {
  const route = env.routes.find((candidate) => candidate.path === '/api/dsh-vocab-review')
  assert.ok(route, 'API route is registered')
  return new Promise((resolve, reject) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method,
      url: path,
      headers: { ...headers },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk
      },
    }
    const res = {
      status: 0,
      headers: {},
      writeHead(status, headers) {
        this.status = status
        this.headers = headers || {}
      },
      end(raw) {
        this.raw = raw
        let body = null
        try {
          body = JSON.parse(raw)
        } catch {
          body = raw
        }
        resolve({ status: this.status, body, headers: this.headers })
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

async function state(env) {
  const response = await callRoute(env, 'GET', '/api/dsh-vocab-review/state')
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  return response.body.value
}

async function post(env, action, body) {
  const response = await callRoute(env, 'POST', `/api/dsh-vocab-review/${action}`, body)
  assert.equal(response.status, 200)
  return response.body
}

function loadLedger(dataDir) {
  return JSON.parse(readFileSync(join(dataDir, 'ledger.json'), 'utf8'))
}

function freshEnv(dataDir, config = {}, ctxOptions = {}) {
  const env = makeCtx(ctxOptions.sessionId || 'session-test', ctxOptions)
  apply(env.ctx, { dataDir, queueSize: 5, wrongInject: 2, retryDelayMinutes: 5, ...config })
  return env
}

// ── 1. Import: 3 words → queue 3, first question counted, ledger written ──
const dataDir = join(root, 'basic')
const env = freshEnv(dataDir)
const imported = await env.tools.get('vocab_import').execute(
  { words: 'Abandon, benefit, cautious.' },
  { agent: env.agent },
)
assert.equal(imported.ok, true)
assert.equal(imported.words.length, 3)
assert.deepEqual(imported.queue, ['abandon', 'benefit', 'cautious'])
assert.ok(imported.message.includes('Q: abandon'))
assert.ok(existsSync(join(dataDir, 'ledger.json')))
assert.ok(existsSync(join(dataDir, 'settings.json')))
let ledger = loadLedger(dataDir)
assert.equal(ledger.version, 2)
assert.equal(ledger.loop, 'running')
assert.equal(ledger.dailyCounters.total, 1)
assert.equal(ledger.dailyCounters.date, today())
assert.equal(ledger.pendingWord, 'abandon')
assert.deepEqual(ledger.queue, ['abandon', 'benefit', 'cautious'])
console.log('PASS import: 3 words -> 3 queue, first question counted, ledger + settings written')

// ── 2. Correct/wrong answers: ledger + counters + auto-continue ──────────
fire(env, answerText('✅ abandon = 放弃'))
await new Promise((resolve) => setTimeout(resolve, 20))
ledger = loadLedger(dataDir)
assert.equal(ledger.words.abandon.correct, 1)
assert.equal(ledger.words.abandon.meaning, '放弃')
assert.ok(ledger.words.abandon.dueAt > Date.now())
assert.deepEqual(ledger.queue, ['benefit', 'cautious'])
assert.equal(ledger.pendingWord, 'benefit')
assert.equal(ledger.dailyCounters.total, 2)
assert.equal(ledger.dailyCounters.new, 2)
assert.equal(env.prompts.length, 1)
assert.equal(env.prompts[0].request.content[0].text, '继续复习')
fire(env, answerText('❌ benefit = 好处'))
await new Promise((resolve) => setTimeout(resolve, 20))
ledger = loadLedger(dataDir)
assert.equal(ledger.words.benefit.errors, 1)
assert.ok(ledger.words.benefit.lastErrorAt > 0)
assert.equal(ledger.words.benefit.stage, 0)
assert.deepEqual(ledger.queue, ['cautious'])
assert.equal(env.prompts.length, 2)
console.log('PASS answers: ✅ schedules forward, ❌ records errors/lastErrorAt, auto-continue issued')

// ── 3. Compact injection: QUEUE + one DUE line ───────────────────────────
const queueContext = env.contexts.find((definition) => definition.name === 'vocab-review-queue')
assert.ok(queueContext)
const contextText = queueContext.text()
assert.ok(contextText.startsWith('QUEUE: cautious'))
assert.ok(contextText.includes('DUE: '))
assert.ok(contextText.split('\n').length <= 6)
assert.match(contextText, /MODE: meaning/u)
assert.match(contextText, /QUESTION_LINE:\nQ: cautious/u)
console.log('PASS compact injection: QUEUE + DUE + MODE + QUESTION_LINE')

// ── 4. Stop is loop-level: keeps queue, issues no next question, no fake msg ─
const stopBefore = env.prompts.length
const stopResponse = await post(env, 'stop')
assert.equal(stopResponse.ok, true)
assert.equal(stopResponse.value.loop, 'stopped')
assert.deepEqual(stopResponse.value.queue, ['cautious'])
assert.equal(env.prompts.length, stopBefore, 'Stop must not inject a transcript message')
assert.equal(queueContext.text(), '', 'no QUEUE injected while stopped')
// The in-flight answer still records after Stop, but no next question is issued.
fire(env, answerText('✅ cautious = 谨慎的'))
await new Promise((resolve) => setTimeout(resolve, 20))
ledger = loadLedger(dataDir)
assert.equal(ledger.words.cautious.correct, 1)
assert.deepEqual(ledger.queue, [])
assert.equal(env.prompts.length, stopBefore, 'no question after the current turn stopped')
assert.equal(ledger.loop, 'stopped')
console.log('PASS stop: queue kept until answered, no next question, no fake transcript message')

// ── 5. Stop while a question is pending, then Start resumes at queue head ─
const resumeDir = join(root, 'resume')
const resumeEnv = freshEnv(resumeDir)
await resumeEnv.tools.get('vocab_import').execute({ words: 'alpha, beta, gamma, delta' }, { agent: resumeEnv.agent })
const beforeStop = loadLedger(resumeDir)
assert.equal(beforeStop.pendingWord, 'alpha')
await post(resumeEnv, 'stop')
const afterStop = loadLedger(resumeDir)
assert.equal(afterStop.loop, 'stopped')
assert.equal(afterStop.pendingWord, 'alpha')
assert.deepEqual(afterStop.queue, ['alpha', 'beta', 'gamma', 'delta'])
const resumed = await post(resumeEnv, 'start')
assert.equal(resumed.ok, true)
const afterStart = loadLedger(resumeDir)
assert.equal(afterStart.loop, 'running')
assert.equal(afterStart.pendingWord, 'alpha')
assert.equal(afterStart.dailyCounters.total, beforeStop.dailyCounters.total, 'resume must not double-count the pending question')
assert.equal(resumeEnv.prompts.length, 1)
console.log('PASS resume: Start resumes from queue head, counters intact, no double count')

// ── 6. dailyTotalLimit = 5 stops exactly after the 5th question ──────────
const quotaDir = join(root, 'quota')
const quotaEnv = freshEnv(quotaDir, { queueSize: 10 })
await post(quotaEnv, 'settings', { dailyTotalLimit: 5 })
const quotaImport = await quotaEnv.tools.get('vocab_import').execute(
  { words: 'one, two, three, four, five, six, seven' },
  { agent: quotaEnv.agent },
)
assert.equal(quotaImport.ok, true)
assert.equal(quotaImport.message.includes('QUEUE:'), true)
let expectedPrompts = 0
for (let index = 0; index < 4; index++) {
  const word = loadLedger(quotaDir).pendingWord
  assert.ok(word, `question ${index + 2} is pending`)
  fire(quotaEnv, answerText(`✅ ${word} = m`))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expectedPrompts += 1
  assert.equal(quotaEnv.prompts.length, expectedPrompts)
}
const quotaLedger = loadLedger(quotaDir)
assert.equal(quotaLedger.dailyCounters.total, 5)
assert.ok(quotaLedger.queue.length > 0)
// Answer the 5th question; the next advance must stop instead of asking #6.
fire(quotaEnv, answerText(`✅ ${quotaLedger.pendingWord} = m`))
await new Promise((resolve) => setTimeout(resolve, 20))
const stoppedLedger = loadLedger(quotaDir)
assert.equal(stoppedLedger.loop, 'stopped')
assert.equal(stoppedLedger.dailyCounters.total, 5)
assert.ok(stoppedLedger.quota && stoppedLedger.quota.message.includes('total 5/5'), 'quota message names the limit')
assert.equal(quotaEnv.prompts.length, 4, 'no sixth question was issued')
const quotaState = await state(quotaEnv)
assert.ok(quotaState.quota && quotaState.quota.message.includes('total 5/5'))
console.log('PASS quota: dailyTotalLimit=5 stops after exactly 5 questions and shows the limit message')

// ── 7. Runtime settings: new-word limit applies without restart ──────────
const settingsDir = join(root, 'settings')
const settingsEnv = freshEnv(settingsDir)
await post(settingsEnv, 'settings', { dailyNewLimit: 1, dailyTotalLimit: 0, dailyReviewLimit: 0 })
await settingsEnv.tools.get('vocab_import').execute({ words: 'solo, second, third' }, { agent: settingsEnv.agent })
fire(settingsEnv, answerText('✅ solo = 单独'))
await new Promise((resolve) => setTimeout(resolve, 20))
const newLimitLedger = loadLedger(settingsDir)
assert.equal(newLimitLedger.loop, 'stopped')
assert.ok(newLimitLedger.quota.message.includes('new 1/1'))
assert.equal(settingsEnv.prompts.length, 0)
const settingsState = await state(settingsEnv)
assert.equal(settingsState.settings.dailyNewLimit, 1)
console.log('PASS settings: sidebar-edited dailyNewLimit=1 applies immediately and stops on the next new word')

// ── 8. Reminder: timestamp based, once per day, never without due words ──
const reminderDir = join(root, 'reminder')
const reminderEnv = freshEnv(reminderDir)
assert.ok(reminderEnv.timerCallbacks.length >= 1, 'Host reminder timer is registered')
const tick = reminderEnv.timerCallbacks[0]
await reminderEnv.tools.get('vocab_import').execute({ words: 'remind, later' }, { agent: reminderEnv.agent })
await post(reminderEnv, 'settings', { reminderMaxPerDay: 1 })
const beforeReminder = await state(reminderEnv)
tick()
const afterFirst = await state(reminderEnv)
assert.equal(afterFirst.reminder.version, beforeReminder.reminder.version + 1)
assert.ok(afterFirst.reminder.at > 0)
tick()
const afterSecond = await state(reminderEnv)
assert.equal(afterSecond.reminder.version, afterFirst.reminder.version, 'at most once per day')
const settingsFile = JSON.parse(readFileSync(join(reminderDir, 'settings.json'), 'utf8'))
assert.equal(settingsFile.lastRemindedDate, today())
assert.equal(settingsFile.remindCount, 1)
// No due words -> no reminder.
const noDueDir = join(root, 'no-due')
mkdirSync(noDueDir, { recursive: true })
writeFileSync(
  join(noDueDir, 'ledger.json'),
  JSON.stringify({
    version: 2,
    plugin: 'dsh-vocab-review',
    updatedAt: Date.now(),
    loop: 'stopped',
    activeSessionId: null,
    queue: [],
    queueCreatedAt: null,
    pendingWord: null,
    pendingCounted: false,
    lastTickAt: null,
    dailyCounters: { date: today(), new: 0, review: 0, total: 0, minutes: 0 },
    quota: null,
    reminderVersion: 0,
    reminderAt: null,
    reminderDueCount: 0,
    words: {
      later: {
        word: 'later', display: 'later', meaning: '', freq: 'normal', stage: 0,
        dueAt: Date.now() + 3_600_000, createdAt: Date.now(), lastAskedAt: null,
        lastResultAt: null, lastErrorAt: null, correct: 0, errors: 0,
      },
    },
  }),
)
const noDueEnv2 = freshEnv(noDueDir)
const noDueTick = noDueEnv2.timerCallbacks[0]
const noDueBefore = await state(noDueEnv2)
noDueTick()
const noDueAfter = await state(noDueEnv2)
assert.equal(noDueAfter.reminder.version, noDueBefore.reminder.version, 'no reminder when nothing is due')
console.log('PASS reminder: fires once per day on timestamps, never when nothing is due, lastRemindedDate persisted')

// ── 9. Date rollover resets daily counters ───────────────────────────────
const rolloverDir = join(root, 'rollover')
const rolloverSeed = freshEnv(rolloverDir)
await rolloverSeed.tools.get('vocab_import').execute({ words: 'rollover' }, { agent: rolloverSeed.agent })
const rolloverLedger = loadLedger(rolloverDir)
rolloverLedger.dailyCounters = { date: '2000-01-01', new: 7, review: 3, total: 10, minutes: 42 }
writeFileSync(join(rolloverDir, 'ledger.json'), JSON.stringify(rolloverLedger))
const rolloverEnv = freshEnv(rolloverDir)
const rolloverState = await state(rolloverEnv)
assert.equal(rolloverState.counters.date, today())
assert.equal(rolloverState.counters.new, 0)
assert.equal(rolloverState.counters.review, 0)
assert.equal(rolloverState.counters.total, 0)
assert.equal(rolloverState.counters.minutes, 0)
console.log('PASS date rollover: counters reset to zero on a new day')

// ── 10. Persistence across a reload ─────────────────────────────────────
const reloadEnv = freshEnv(dataDir)
const reloadState = await state(reloadEnv)
assert.equal(reloadState.total, 3)
assert.equal(reloadState.loop, 'stopped')
assert.deepEqual(reloadState.queue, [])
const history = JSON.parse(readFileSync(join(dataDir, 'ledger.json'), 'utf8'))
assert.equal(history.words.abandon.correct, 1)
assert.equal(history.words.benefit.errors, 1)
console.log('PASS persistence: reload sees the same ledger, counters and loop state')

// ── 11. QQ channel: plugin pushes questions, grades the QQ answer ────────
const qqBindingSession = 'session-qq'
const qqStatePath = join(root, 'qq-bot-state.json')
writeFileSync(
  qqStatePath,
  JSON.stringify({
    version: 1,
    sessionId: qqBindingSession,
    ownerOpenId: 'OWNER_OPENID',
    target: { scope: 'c2c', targetId: 'OWNER_OPENID' },
    seenMessageIds: [],
  }),
)
const qqEnv = freshEnv(join(root, 'qq-ledger'), { qqStatePath }, {
  sessionId: 'session-web',
  sessions: [
    { sessionId: 'session-web', updatedAt: Date.now(), projections: { values: { title: 'Web chat' } } },
    { sessionId: qqBindingSession, updatedAt: Date.now(), projections: { values: { title: 'QQ chat' } } },
  ],
  qqSend: true,
})
await qqEnv.tools.get('vocab_import').execute({ words: 'abandon, benefit' }, { agent: qqEnv.agent })
const qqStartState = await state(qqEnv)
assert.equal(qqStartState.qq.available, true, 'QQ bot binding is detected from its state file')
assert.equal(qqStartState.qq.mode, false, 'QQ channel stays off while a web chat is selected')
await post(qqEnv, 'select', { sessionId: qqBindingSession })
const qqSelectedState = await state(qqEnv)
assert.equal(qqSelectedState.qq.mode, true, 'selecting the QQ-bound conversation enters QQ mode')
assert.equal(qqEnv.qqPushes.length, 0, 'selecting a conversation alone pushes nothing')
const qqStarted = await post(qqEnv, 'start')
assert.equal(qqStarted.ok, true)
await new Promise((resolve) => setTimeout(resolve, 120))
assert.equal(qqEnv.prompts.length, 0, 'QQ mode never prompts the web session')
assert.equal(qqEnv.qqPushes.length, 1, 'Start pushes exactly one question to QQ')
assert.match(qqEnv.qqPushes[0], /^Q: (?:abandon|benefit)$/u)
const pending = qqSelectedState.pendingWord || qqStartState.pendingWord
fire(qqEnv, answerText(`✅ ${pending} = test meaning`), { id: qqBindingSession })
fire(qqEnv, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, { id: qqBindingSession })
await new Promise((resolve) => setTimeout(resolve, 1_800))
assert.equal(qqEnv.qqPushes.length, 2, 'the next question is pushed after the graded answer turn ends')
assert.match(qqEnv.qqPushes[1], /^Q: /u)
assert.equal(loadLedger(join(root, 'qq-ledger')).words[pending].correct, 1, 'the QQ-graded answer is recorded')
console.log('PASS QQ channel: binding discovered, Start pushes Q to QQ, QQ answer graded, next Q pushed after turn/end')

// ── 12. Continuous review: autoContinue keeps asking past one batch ──────
const contDir = join(root, 'continue')
const contEnv = freshEnv(contDir, { queueSize: 2, wrongInject: 0 })
await contEnv.tools.get('vocab_import').execute({ words: 'alpha, beta, gamma, delta, epsilon' }, { agent: contEnv.agent })
assert.deepEqual(loadLedger(contDir).queue, ['alpha', 'beta'], 'one batch is queueSize words')
for (let index = 0; index < 5; index++) {
  const word = loadLedger(contDir).pendingWord
  assert.ok(word, `question ${index + 1} is pending`)
  fire(contEnv, answerText(`✅ ${word} = m`))
  await new Promise((resolve) => setTimeout(resolve, 20))
}
const contLedger = loadLedger(contDir)
for (const word of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
  assert.equal(contLedger.words[word].correct, 1, `${word} was asked even beyond the first batch`)
}
assert.equal(contLedger.dailyCounters.total, 5, 'five questions were asked in one continuous session')
assert.equal(contEnv.prompts.length, 4, 'one continuation per answer except the last')
assert.equal(contLedger.loop, 'idle', 'the loop only stops once nothing is due')
assert.equal(contLedger.idleReason.kind, 'no-due')
assert.ok(contLedger.idleReason.nextDueAt > Date.now(), 'the idle reason carries the next due time')
const contState = await state(contEnv)
assert.equal(contState.loop, 'idle')
assert.equal(contState.dueNow, 0)
assert.ok(contState.idleReason && contState.idleReason.kind === 'no-due')
console.log('PASS continuous review: autoContinue refills past queueSize=2, asks all 5 due words, stops with a no-due reason')

// ── 13. QQ channel: the automatic stop explains itself ──────────────────
const qqIdleDir = join(root, 'qq-idle')
const qqIdleEnv = freshEnv(qqIdleDir, { qqStatePath }, {
  sessionId: 'session-web',
  sessions: [
    { sessionId: 'session-web', updatedAt: Date.now(), projections: { values: { title: 'Web chat' } } },
    { sessionId: qqBindingSession, updatedAt: Date.now(), projections: { values: { title: 'QQ chat' } } },
  ],
  qqSend: true,
})
await qqIdleEnv.tools.get('vocab_import').execute({ words: 'solo' }, { agent: qqIdleEnv.agent })
await post(qqIdleEnv, 'select', { sessionId: qqBindingSession })
const qqIdleStarted = await post(qqIdleEnv, 'start')
assert.equal(qqIdleStarted.ok, true)
await new Promise((resolve) => setTimeout(resolve, 120))
assert.equal(qqIdleEnv.qqPushes.length, 1, 'Start pushed the only question')
fire(qqIdleEnv, answerText(`✅ ${loadLedger(qqIdleDir).pendingWord} = m`), { id: qqBindingSession })
await new Promise((resolve) => setTimeout(resolve, 150))
const qqIdleLedger = loadLedger(qqIdleDir)
assert.equal(qqIdleLedger.loop, 'idle')
assert.equal(qqIdleLedger.idleReason.kind, 'no-due')
assert.equal(qqIdleEnv.qqPushes.length, 2, 'QQ gets one message explaining why review stopped')
assert.match(qqIdleEnv.qqPushes[1], /复习完/u)
console.log('PASS QQ idle: an automatic stop pushes one explanation to QQ instead of going silent')

// ── 14. Conflict policy: an unverified ✅ is half-known and its wording learnt ──
const vetoDir = join(root, 'veto')
const vetoEnv = freshEnv(vetoDir)
await vetoEnv.tools.get('vocab_import').execute({ words: 'abandon' }, { agent: vetoEnv.agent })
fireUser(vetoEnv, '放弃')
fire(vetoEnv, answerText('✅ abandon = 放弃'))
await settle()
let vetoLedger = loadLedger(vetoDir)
assert.equal(vetoLedger.words.abandon.correct, 1)
assert.equal(vetoLedger.words.abandon.meaning, '放弃')
// Make the word due again without waiting for the real interval.
vetoLedger.words.abandon.dueAt = Date.now() - 1_000
vetoLedger.words.abandon.lastResultAt = Date.now() - 5_000
writeFileSync(join(vetoDir, 'ledger.json'), JSON.stringify(vetoLedger))
const vetoEnv2 = freshEnv(vetoDir)
assert.equal((await post(vetoEnv2, 'start')).ok, true)
fireUser(vetoEnv2, '得到')
fire(vetoEnv2, answerText('✅ abandon = 放弃'))
await settle()
const vetoAfter = loadLedger(vetoDir)
assert.equal(vetoAfter.words.abandon.errors, 0, 'a conflicting wording is no longer scored as a mistake')
assert.equal(vetoAfter.words.abandon.fuzzy, 1, 'it is recorded as half-known instead')
assert.equal(vetoAfter.words.abandon.correct, 1, 'the earlier correct answer is untouched')
assert.ok(vetoAfter.lastConflict && vetoAfter.lastConflict.word === 'abandon')
assert.match(vetoAfter.lastConflict.answer, /得到/u)
assert.match(vetoAfter.lastConflict.expected, /放弃/u)
assert.equal(vetoAfter.lastConflict.mode, 'fuzzy')
assert.ok((vetoAfter.words.abandon.meanings || []).includes('得到'), 'the model-approved wording is learnt')
// The same wording is accepted on the next pass, so it cannot repeat forever.
vetoAfter.words.abandon.dueAt = Date.now() - 1_000
vetoAfter.words.abandon.lastResultAt = Date.now() - 5_000
writeFileSync(join(vetoDir, 'ledger.json'), JSON.stringify(vetoAfter))
const vetoEnv3 = freshEnv(vetoDir)
assert.equal((await post(vetoEnv3, 'start')).ok, true)
fireUser(vetoEnv3, '得到')
fire(vetoEnv3, answerText('✅ abandon = 放弃'))
await settle()
const vetoLearned = loadLedger(vetoDir)
assert.equal(vetoLearned.words.abandon.correct, 2, 'the learnt wording counts as correct next time')
assert.equal(vetoLearned.words.abandon.errors, 0)
console.log('PASS conflict policy: an unverified ✅ is half-known, learned, and accepted next time')

// ── 14b. vetoMode:'wrong' keeps the old strict veto ──────────────────────
const strictDir = join(root, 'veto-strict')
const strictEnv = freshEnv(strictDir, { vetoMode: 'wrong' })
await strictEnv.tools.get('vocab_import').execute({ words: 'abandon' }, { agent: strictEnv.agent })
fireUser(strictEnv, '放弃')
fire(strictEnv, answerText('✅ abandon = 放弃'))
await settle()
const strictLedger = loadLedger(strictDir)
strictLedger.words.abandon.dueAt = Date.now() - 1_000
strictLedger.words.abandon.lastResultAt = Date.now() - 5_000
writeFileSync(join(strictDir, 'ledger.json'), JSON.stringify(strictLedger))
const strictEnv2 = freshEnv(strictDir, { vetoMode: 'wrong' })
assert.equal((await post(strictEnv2, 'start')).ok, true)
fireUser(strictEnv2, '得到')
fire(strictEnv2, answerText('✅ abandon = 放弃'))
await settle()
const strictAfter = loadLedger(strictDir)
assert.equal(strictAfter.words.abandon.errors, 1, 'vetoMode:wrong still scores the conflict as a mistake')
assert.equal(strictAfter.words.abandon.stage, 0)
console.log("PASS conflict policy: vetoMode:'wrong' restores the strict veto")

// ── 14c. Real-world synonyms (雇用/雇佣, 潜伏/隐藏) are half-known, not wrong ──
const synonymDir = join(root, 'synonym')
const synonymEnv = freshEnv(synonymDir)
await synonymEnv.tools.get('vocab_import').execute({ words: 'employ, lurk' }, { agent: synonymEnv.agent })
fireUser(synonymEnv, '雇用')
fire(synonymEnv, answerText('✅ employ = 雇用；使用'))
await settle()
fireUser(synonymEnv, '潜伏')
fire(synonymEnv, answerText('✅ lurk = 潜伏；潜藏'))
await settle()
const synonymLedger = loadLedger(synonymDir)
// Re-arm both words, then answer with the words the user actually typed.
for (const key of ['employ', 'lurk']) {
  synonymLedger.words[key].dueAt = Date.now() - 1_000
  synonymLedger.words[key].lastResultAt = Date.now() - 5_000
}
writeFileSync(join(synonymDir, 'ledger.json'), JSON.stringify(synonymLedger))
const synonymEnv2 = freshEnv(synonymDir)
assert.equal((await post(synonymEnv2, 'start')).ok, true)
fireUser(synonymEnv2, '雇佣')
fire(synonymEnv2, answerText('✅ employ = 雇用；使用'))
await settle()
fireUser(synonymEnv2, '隐藏')
fire(synonymEnv2, answerText('✅ lurk = 潜伏；潜藏'))
await settle()
const synonymAfter = loadLedger(synonymDir)
for (const key of ['employ', 'lurk']) {
  assert.equal(synonymAfter.words[key].errors, 0, `${key}: a synonym wording is not an error`)
  assert.equal(synonymAfter.words[key].fuzzy, 1, `${key}: the model-approved wording is half-known`)
  assert.equal(synonymAfter.words[key].tier, 'fuzzy')
}
assert.ok(synonymAfter.words.employ.meanings.includes('雇佣'), 'the employer wording is learnt')
assert.ok(synonymAfter.words.lurk.meanings.includes('隐藏'), 'the lurk wording is learnt')
// Next time the same wording is "known" and the word climbs the correct track.
for (const key of ['employ', 'lurk']) {
  synonymAfter.words[key].dueAt = Date.now() - 1_000
  synonymAfter.words[key].lastResultAt = Date.now() - 5_000
}
writeFileSync(join(synonymDir, 'ledger.json'), JSON.stringify(synonymAfter))
const synonymEnv3 = freshEnv(synonymDir)
assert.equal((await post(synonymEnv3, 'start')).ok, true)
fireUser(synonymEnv3, '雇佣')
fire(synonymEnv3, answerText('✅ employ = 雇用；使用'))
await settle()
fireUser(synonymEnv3, '隐藏')
fire(synonymEnv3, answerText('✅ lurk = 潜伏；潜藏'))
await settle()
const synonymKnown = loadLedger(synonymDir)
for (const key of ['employ', 'lurk']) {
  assert.equal(synonymKnown.words[key].correct, 2, `${key}: the learnt wording counts as correct`)
  assert.equal(synonymKnown.words[key].errors, 0)
}
console.log('PASS synonyms: 雇佣/隐藏 are half-known then accepted, never scored as mistakes')

// ── 15. Fuzzy tier: hedging downgrades ✅, half interval, stage kept ──────
const fuzzyDir = join(root, 'fuzzy')
const fuzzyEnv = freshEnv(fuzzyDir)
await fuzzyEnv.tools.get('vocab_import').execute({ words: 'cautious' }, { agent: fuzzyEnv.agent })
fireUser(fuzzyEnv, '好像 谨慎的')
fire(fuzzyEnv, answerText('✅ cautious = 谨慎的'))
await settle()
const fuzzyLedger = loadLedger(fuzzyDir)
assert.equal(fuzzyLedger.words.cautious.fuzzy, 1)
assert.equal(fuzzyLedger.words.cautious.correct, 0)
assert.equal(fuzzyLedger.words.cautious.errors, 0)
assert.equal(fuzzyLedger.words.cautious.stage, 0, 'fuzzy does not advance the correct ladder')
assert.equal(fuzzyLedger.words.cautious.tier, 'fuzzy', 'a doubted word moves to the doubtful track')
assert.equal(fuzzyLedger.words.cautious.fuzzyStreak, 1)
const fuzzyDueIn = fuzzyLedger.words.cautious.dueAt - Date.now()
assert.ok(fuzzyDueIn > 8 * 60_000 && fuzzyDueIn <= 11 * 60_000, `doubtful track returns in 10m, got ${Math.round(fuzzyDueIn / 60_000)}m`)
console.log('PASS fuzzy: a hedged answer moves the word to its own doubtful track (10m first rung)')

// ── 16. Explicit 🤔 line, then a real ✅ advances the ladder ─────────────
const halfDir = join(root, 'half')
const halfEnv = freshEnv(halfDir)
await halfEnv.tools.get('vocab_import').execute({ words: 'benefit' }, { agent: halfEnv.agent })
fire(halfEnv, answerText('🤔 benefit = 好处'))
await settle()
let halfLedger = loadLedger(halfDir)
assert.equal(halfLedger.words.benefit.fuzzy, 1)
assert.equal(halfLedger.words.benefit.meaning, '好处')
assert.equal(halfLedger.words.benefit.stage, 0)
halfLedger.words.benefit.dueAt = Date.now() - 1_000
halfLedger.words.benefit.lastResultAt = Date.now() - 5_000
writeFileSync(join(halfDir, 'ledger.json'), JSON.stringify(halfLedger))
const halfEnv2 = freshEnv(halfDir)
assert.equal((await post(halfEnv2, 'start')).ok, true)
fireUser(halfEnv2, '好处')
fire(halfEnv2, answerText('✅ benefit = 好处'))
await settle()
halfLedger = loadLedger(halfDir)
assert.equal(halfLedger.words.benefit.correct, 1)
assert.equal(halfLedger.words.benefit.tier, 'ok', 'a ✅ moves the word back to the correct track')
assert.equal(halfLedger.words.benefit.stage, 2, 'a word that was only doubtful resumes at the one-day rung')
const firstGap = halfLedger.words.benefit.dueAt - Date.now()
assert.ok(
  firstGap > 1300 * 60_000 && firstGap < 1500 * 60_000,
  `a ✅ after a fuzzy waits one day, got ${Math.round(firstGap / 60_000)}m`,
)
assert.equal(halfLedger.lastConflict, null, 'a matching answer never creates a veto')
console.log('PASS half-step: 🤔 puts the word on the doubtful track, a following ✅ returns it to the ok track at 1d')

// ── 17. Weak-word book: state, master / forget / remove, CSV export ──────
const bookDir = join(root, 'book')
const bookEnv = freshEnv(bookDir)
await bookEnv.tools.get('vocab_import').execute({ words: 'abandon, benefit, cautious' }, { agent: bookEnv.agent })
fireUser(bookEnv, '不知道')
fire(bookEnv, answerText('❌ abandon = 放弃'))
await settle()
fireUser(bookEnv, '好像 好处')
fire(bookEnv, answerText('✅ benefit = 好处'))
await settle()
fireUser(bookEnv, '谨慎的')
fire(bookEnv, answerText('✅ cautious = 谨慎的'))
await settle()
const bookState = await state(bookEnv)
assert.equal(bookState.total, 3)
assert.equal(bookState.wrongCount, 1)
assert.equal(bookState.fuzzyCount, 1)
assert.equal(bookState.verifyAnswers, true)
assert.equal(bookState.weakWords.length, 2, 'only failed/half-known words are in the book')
const abandonedRow = bookState.weakWords.find((row) => row.word === 'abandon')
const benefitRow = bookState.weakWords.find((row) => row.word === 'benefit')
assert.equal(abandonedRow.errors, 1)
assert.equal(benefitRow.fuzzy, 1)
assert.equal(bookState.weakWords.some((row) => row.word === 'cautious'), false)
// master: leaves the book, scheduled at the top of the ladder
const mastered = await post(bookEnv, 'words/master', { word: 'abandon' })
assert.equal(mastered.ok, true)
assert.equal(mastered.value.weakWords.some((row) => row.word === 'abandon'), false)
const masteredLedger = loadLedger(bookDir)
assert.equal(masteredLedger.words.abandon.errors, 0)
assert.ok(masteredLedger.words.abandon.dueAt > Date.now() + 7 * 24 * 60 * 60_000, 'mastered word is scheduled far out')
// forget: due right now again
const forgotten = await post(bookEnv, 'words/forget', { word: 'benefit' })
assert.equal(forgotten.ok, true)
assert.ok(loadLedger(bookDir).words.benefit.dueAt <= Date.now() + 1_000)
// remove: gone from the ledger
const removed = await post(bookEnv, 'words/remove', { word: 'cautious' })
assert.equal(removed.ok, true)
assert.equal((await state(bookEnv)).total, 2)
assert.equal((await state(bookEnv)).weakWords.some((row) => row.word === 'cautious'), false)
// CSV export (BOM + header + rows, all words)
const csvResponse = await callRoute(bookEnv, 'GET', '/api/dsh-vocab-review/export.csv?scope=all')
assert.equal(csvResponse.status, 200)
assert.equal(csvResponse.headers['content-type'], 'text/csv; charset=utf-8')
assert.ok(String(csvResponse.body).startsWith('\uFEFFword,meaning,errors,fuzzy,stage,ease,correct,due_at,last_result_at'))
assert.ok(String(csvResponse.body).includes('benefit'))
assert.ok(String(csvResponse.body).includes('好处'))
assert.ok(!String(csvResponse.body).includes('cautious'))
const weakCsv = await callRoute(bookEnv, 'GET', '/api/dsh-vocab-review/export.csv?scope=weak')
assert.ok(String(weakCsv.body).includes('benefit'))
console.log('PASS weak-word book: state lists failed/half words, master/forget/remove work, CSV exports with BOM')

// ── 18. A newer ledger schema is set aside instead of misread ────────────
const futureDir = join(root, 'future')
mkdirSync(futureDir, { recursive: true })
writeFileSync(
  join(futureDir, 'ledger.json'),
  JSON.stringify({ version: 9, plugin: 'dsh-vocab-review', words: { ghost: { word: 'ghost' } } }),
)
const futureEnv = freshEnv(futureDir)
const futureState = await state(futureEnv)
assert.equal(futureState.total, 0, 'words from an unknown schema are not loaded')
assert.ok(existsSync(join(futureDir, 'ledger.json.v9.bak')), 'the newer ledger is kept as a .bak file')
console.log('PASS schema guard: a future ledger version is moved to .bak and a clean state is used')

// ── 19. "不知道" is wrong even when the model grades it ✅ ────────────────
const dontDir = join(root, 'dont-know')
const dontEnv = freshEnv(dontDir)
await dontEnv.tools.get('vocab_import').execute({ words: 'doubt' }, { agent: dontEnv.agent })
fireUser(dontEnv, '不知道')
fire(dontEnv, answerText('✅ doubt = 怀疑'))
await settle()
const dontLedger = loadLedger(dontDir)
assert.equal(dontLedger.words.doubt.errors, 1)
assert.equal(dontLedger.words.doubt.correct, 0)
assert.equal(dontLedger.words.doubt.stage, 0)
console.log('PASS don\'t-know: an explicit 不知道 is always wrong, whatever the model says')

// ── 20. A short partial Chinese answer is not vetoed ────────────────────
const partDir = join(root, 'partial')
const partEnv = freshEnv(partDir)
await partEnv.tools.get('vocab_import').execute({ words: 'genuine' }, { agent: partEnv.agent })
fireUser(partEnv, '真正的')
fire(partEnv, answerText('✅ genuine = 真正的；真诚的'))
await settle()
const partLedger = loadLedger(partDir)
partLedger.words.genuine.dueAt = Date.now() - 1_000
partLedger.words.genuine.lastResultAt = Date.now() - 5_000
writeFileSync(join(partDir, 'ledger.json'), JSON.stringify(partLedger))
const partEnv2 = freshEnv(partDir)
assert.equal((await post(partEnv2, 'start')).ok, true)
fireUser(partEnv2, '真的')
fire(partEnv2, answerText('✅ genuine = 真正的；真诚的'))
await settle()
const partAfter = loadLedger(partDir)
assert.equal(partAfter.words.genuine.correct, 1, 'the first answer was correct')
assert.equal(partAfter.words.genuine.errors, 0, 'a partial rewording is never vetoed')
assert.equal(partAfter.words.genuine.fuzzy, 1, 'a partial rewording is graded half-known')
assert.ok(partAfter.words.genuine.meanings.includes('真的'), 'the user wording joins the accepted-gloss pool')
assert.equal(partAfter.lastConflict, null)
console.log('PASS partial: a short Chinese rewording is half-known (not wrong) and joins the gloss pool')

// ── 22. Article image: basic words filtered, batch capped, loop not started ─
const artDir = join(root, 'article')
const artEnv = freshEnv(artDir, { articleMaxWords: 5 })
const art = await artEnv.tools.get('vocab_import_article').execute(
  { words: 'abandon, the, benefit, is, cautious, genuine:high, grocery, promote, school, theory, quixotic:out' },
  { agent: artEnv.agent },
)
assert.equal(art.ok, true)
assert.deepEqual(art.added, ['abandon', 'benefit', 'cautious', 'genuine', 'grocery'], 'the cap keeps the model order')
assert.deepEqual(art.skippedBasic, ['the', 'is', 'school'], 'basic everyday words are filtered out')
assert.deepEqual(art.notExam, ['quixotic'], 'words the model marked :out are refused')
assert.deepEqual(art.overLimit, ['promote', 'theory'], 'the per-article cap is respected')
assert.ok(art.message.includes('Scope: high-frequency words for the CET-4 exam'))
assert.ok(art.message.includes('Added 5'))
assert.ok(art.message.includes('Filtered out 3'))
assert.ok(art.message.includes('out of scope'))
assert.ok(art.message.includes('开始背单词'))
assert.equal(artEnv.prompts.length, 0, 'an article import never starts the review loop')
const artLedger = loadLedger(artDir)
assert.equal(artLedger.loop, 'stopped')
assert.deepEqual(artLedger.queue, ['genuine', 'abandon', 'benefit', 'cautious', 'grocery'], 'the queue is ordered high-frequency first')
assert.equal(artLedger.words.abandon.source, 'article')
assert.equal(artLedger.words.genuine.source, 'article')
assert.equal(artLedger.words.genuine.freq, 'high', 'a :high hint is kept')
assert.equal(artLedger.words.abandon.freq, 'normal', 'unmarked words get the normal frequency')
assert.equal(artLedger.words.the, undefined, 'the basic word never enters the ledger')
const artStarted = await post(artEnv, 'start')
assert.equal(artStarted.ok, true, 'Start after an article import begins the review')
assert.equal(artEnv.prompts.length, 1)
const artProtocol = artEnv.sections[0].text()
assert.ok(artProtocol.includes('vocab_import_article'), 'the protocol tells the model about the article path')
assert.ok(artProtocol.includes('HIGH-FREQUENCY IN REAL EXAMS'), 'the protocol asks for exam high-frequency words')
assert.ok(artProtocol.includes('🤔'), 'the protocol still documents the three grades')
console.log('PASS article image: basic words dropped, batch capped, loop waits for Start, protocol updated')

// ── 23. Article image: only basic words / only known words ──────────────
const artBasicDir = join(root, 'article-basic')
const artBasicEnv = freshEnv(artBasicDir)
const artBasic = await artBasicEnv.tools.get('vocab_import_article').execute(
  { words: 'the, is, school' },
  { agent: artBasicEnv.agent },
)
assert.equal(artBasic.ok, true)
assert.deepEqual(artBasic.added, [])
assert.equal(artBasic.skippedBasic.length, 3)
assert.ok(artBasic.message.includes('basic words or outside the exam scope'))
assert.equal(loadLedger(artBasicDir).queue.length, 0)
const artKnown = await artBasicEnv.tools.get('vocab_import_article').execute(
  { words: 'theory, the' },
  { agent: artBasicEnv.agent },
)
assert.deepEqual(artKnown.added, ['theory'])
const artAgain = await artBasicEnv.tools.get('vocab_import_article').execute(
  { words: 'theory, cautious' },
  { agent: artBasicEnv.agent },
)
assert.deepEqual(artAgain.added, ['cautious'])
assert.deepEqual(artAgain.existing, ['theory'])
assert.ok(artAgain.message.includes('Already known'))
console.log('PASS article edge cases: all-basic imports explain themselves, known words are reported not re-added')

// ── 24. Exam scope: per-call exam level, :out refused, config default ────
const examDir = join(root, 'exam')
const examEnv = freshEnv(examDir, { articleMaxWords: 10 })
const exam = await examEnv.tools.get('vocab_import_article').execute(
  { words: 'ubiquitous, precarious, quixotic:out, the', exam: 'kaoyan' },
  { agent: examEnv.agent },
)
assert.equal(exam.ok, true)
assert.deepEqual(exam.added, ['ubiquitous', 'precarious'])
assert.deepEqual(exam.notExam, ['quixotic'])
assert.deepEqual(exam.skippedBasic, ['the'])
assert.equal(exam.examLevel, 'kaoyan')
assert.ok(exam.message.includes('考研'), 'the scope line names the requested exam')
const examLedger = loadLedger(examDir)
assert.equal(examLedger.words.ubiquitous.source, 'article')
assert.equal(examLedger.words.quixotic, undefined)
const examDefault = freshEnv(join(root, 'exam-default'), { examLevel: 'gaokao' })
const examGk = await examDefault.tools.get('vocab_import_article').execute(
  { words: 'genuine' },
  { agent: examDefault.agent },
)
assert.equal(examGk.examLevel, 'gaokao', 'the plugin examLevel is the fallback')
assert.ok(examGk.message.includes('高考'))
console.log('PASS exam scope: per-call exam level, :out words refused, configured examLevel as the default')

// ── 25. Ease factor: answers bend the interval (SM-2 style) ──────────────
const easeDir = join(root, 'ease')
const easeEnv = freshEnv(easeDir)
await easeEnv.tools.get('vocab_import').execute({ words: 'abandon' }, { agent: easeEnv.agent })
fireUser(easeEnv, '不知道')
fire(easeEnv, answerText('❌ abandon = 放弃'))
await settle()
let easeLedger = loadLedger(easeDir)
assert.equal(easeLedger.words.abandon.ease, 0.85, 'a wrong answer lowers ease by 0.15')
// The daily wrong pass immediately re-asks a freshly failed word once; answer it
// correctly and its next rung is the 10m consolidation rung.
assert.equal(easeLedger.pendingWord, 'abandon', 'the wrong word is re-asked by the daily wrong pass')
// The 1.5s duplicate-answer guard is measured from the previous answer.
await new Promise((resolve) => setTimeout(resolve, 1_600))
fireUser(easeEnv, '放弃')
fire(easeEnv, answerText('✅ abandon = 放弃'))
await settle()
easeLedger = loadLedger(easeDir)
assert.equal(easeLedger.words.abandon.ease, 0.9, 'a correct answer raises ease by 0.05')
const easeDueIn = easeLedger.words.abandon.dueAt - Date.now()
assert.ok(easeDueIn > 8 * 60_000 && easeDueIn < 10 * 60_000, `the 10m rung scaled by ease 0.9, got ${Math.round(easeDueIn / 60_000)}m`)
console.log('PASS ease: wrong answers shrink intervals, correct answers stretch them, clamped 0.7-1.5')

// ── 26. Export formats: CSV, JSON, Anki TSV ──────────────────────────────
const exportDir = join(root, 'export')
const exportEnv = freshEnv(exportDir)
await exportEnv.tools.get('vocab_import').execute({ words: 'abandon, cautious' }, { agent: exportEnv.agent })
fireUser(exportEnv, '不知道')
fire(exportEnv, answerText('❌ abandon = 放弃'))
await settle()
const jsonExport = await callRoute(exportEnv, 'GET', '/api/dsh-vocab-review/export.json?scope=all')
assert.equal(jsonExport.status, 200)
assert.match(String(jsonExport.headers['content-type']), /application\/json/u)
const jsonRows = Array.isArray(jsonExport.body) ? jsonExport.body : JSON.parse(String(jsonExport.body))
assert.equal(jsonRows.length, 2)
const abandonJson = jsonRows.find((row) => row.word === 'abandon')
assert.equal(abandonJson.errors, 1)
assert.equal(typeof abandonJson.ease, 'number')
assert.match(abandonJson.dueAt, /^\d{4}-\d{2}-\d{2}T/u, 'dueAt is ISO in JSON export')
const ankiExport = await callRoute(exportEnv, 'GET', '/api/dsh-vocab-review/export.anki?scope=weak')
assert.equal(ankiExport.status, 200)
assert.match(String(ankiExport.headers['content-type']), /tab-separated-values/u)
assert.match(String(ankiExport.body), /^abandon\t放弃\tdsh-vocab$/mu)
console.log('PASS export: CSV + JSON (ISO dates) + Anki TSV with the dsh-vocab tag')

// ── 27. Daily history: the previous day is kept for the trend line ───────
const historyDir = join(root, 'history')
const historySeed = freshEnv(historyDir)
await historySeed.tools.get('vocab_import').execute({ words: 'later' }, { agent: historySeed.agent })
const historyLedger = loadLedger(historyDir)
historyLedger.dailyCounters = { date: '2000-01-01', new: 2, review: 3, total: 5, minutes: 9, errors: 2, fuzzy: 1 }
writeFileSync(join(historyDir, 'ledger.json'), JSON.stringify(historyLedger))
const historyEnv = freshEnv(historyDir)
const historyState = await state(historyEnv)
assert.equal(historyState.counters.total, 0, 'counters restart on a new day')
assert.equal(historyState.history.length, 1)
assert.deepEqual(historyState.history[0], { date: '2000-01-01', asked: 5, errors: 2, fuzzy: 1 })
console.log('PASS history: a completed day is appended to the 30-day history before counters reset')

// ── 28. Diagnostics + last import are exposed to the panel ───────────────
const diagState = await state(exportEnv)
assert.equal(typeof diagState.diag.lastSaveMs, 'number')
assert.ok(diagState.diag.ledgerBytes > 0, 'ledger size is measured')
assert.equal(diagState.diag.verifyAnswers, true)
assert.equal(diagState.diag.examLevel, 'cet4')
assert.equal(diagState.lastImport.mode, 'list')
assert.equal(diagState.lastImport.parsed, 2)
assert.equal(diagState.lastImport.added, 2)
const diagArticle = await state(artEnv)
assert.equal(diagArticle.lastImport.mode, 'article')
assert.equal(diagArticle.lastImport.skippedBasic, 3)
console.log('PASS diagnostics: save latency/size, verify config and last import are in the state payload')

// ── 29. Performance: a 1500-word ledger loads and saves quickly ──────────
const perfDir = join(root, 'perf')
mkdirSync(perfDir, { recursive: true })
const perfWords = {}
const perfNow = Date.now()
for (let index = 0; index < 1500; index++) {
  const word = `word${String(index).padStart(4, '0')}`
  perfWords[word] = {
    word, display: word, meaning: '测试', meanings: [], freq: 'normal', stage: index % 6, ease: 1,
    dueAt: perfNow + index * 1000, createdAt: perfNow, lastAskedAt: null,
    lastResultAt: null, lastErrorAt: null, lastFuzzyAt: null, correct: 0, errors: 0, fuzzy: 0,
  }
}
writeFileSync(
  join(perfDir, 'ledger.json'),
  JSON.stringify({ version: 2, plugin: 'dsh-vocab-review', updatedAt: perfNow, loop: 'stopped', words: perfWords }),
)
const perfStart = performance.now()
const perfEnv = freshEnv(perfDir)
const perfLoadMs = performance.now() - perfStart
const perfState = await state(perfEnv)
assert.equal(perfState.total, 1500)
assert.ok(perfLoadMs < 2_000, `1500-word ledger loads in ${Math.round(perfLoadMs)}ms (< 2000ms)`)
assert.ok((await post(perfEnv, 'words/forget', { word: 'word0001' })).ok)
const perfSaveMs = (await state(perfEnv)).diag.lastSaveMs
assert.ok(perfSaveMs < 300, `1500-word save takes ${perfSaveMs}ms (< 300ms)`)
assert.ok((await state(perfEnv)).diag.ledgerBytes > 100_000)
console.log(`PASS performance: 1500 words load=${Math.round(perfLoadMs)}ms save=${perfSaveMs}ms`)

// ── 30. Underlined worksheet also imports exam high-frequency extras ─────
const extrasDir = join(root, 'worksheet-extras')
const extrasEnv = freshEnv(extrasDir, { articleMaxWords: 2 })
const extrasImport = await extrasEnv.tools.get('vocab_import').execute(
  { words: 'alpha, beta', extra: 'abandon, the, alpha, quixotic:out, genuine:high, cautious, promote' },
  { agent: extrasEnv.agent },
)
assert.equal(extrasImport.ok, true)
assert.deepEqual(extrasImport.extras, ['abandon', 'genuine'], 'basic, duplicate, :out and over-cap extras are filtered')
assert.ok(extrasImport.message.includes('Also added 2 exam high-frequency word(s)'))
assert.deepEqual(extrasImport.queue.slice(0, 4), ['genuine', 'alpha', 'beta', 'abandon'], 'high-frequency words come first')
const extrasLedger = loadLedger(extrasDir)
assert.equal(extrasLedger.words.abandon.source, 'exam', 'extras are marked as exam words')
assert.equal(extrasLedger.words.genuine.freq, 'high', 'a :high hint on an extra is kept')
assert.equal(extrasLedger.words.the, undefined, 'basic words are never added as extras')
assert.equal(extrasLedger.words.quixotic, undefined, ':out extras are refused')
assert.equal(extrasLedger.words.cautious, undefined, 'extras respect the articleMaxWords cap')
const extrasState = await state(extrasEnv)
assert.equal(extrasState.lastImport.extra, 2)
console.log('PASS extras: a worksheet import also takes exam high-frequency words (filtered + capped)')

// ── 31. includeHighFreq:false keeps the old underlined-only behaviour ────
const extrasOffDir = join(root, 'worksheet-extras-off')
const extrasOffEnv = freshEnv(extrasOffDir, { includeHighFreq: false })
const extrasOff = await extrasOffEnv.tools.get('vocab_import').execute(
  { words: 'alpha', extra: 'abandon, benefit' },
  { agent: extrasOffEnv.agent },
)
assert.equal(extrasOff.ok, true)
assert.deepEqual(extrasOff.extras, [])
assert.equal(extrasOff.message.includes('Also added'), false)
const extrasOffLedger = loadLedger(extrasOffDir)
assert.equal(extrasOffLedger.words.abandon, undefined)
assert.equal(extrasOffLedger.words.benefit, undefined)
console.log('PASS extras config: includeHighFreq=false imports only the underlined words')

// ── 32. Host connection trust fence guards the HTTP routes ────────────────
const guardDir = join(root, 'guard')
const guardEnv = freshEnv(
  guardDir,
  {},
  {
    connection: {
      requestRejection: (request) => (request.headers['x-untrusted'] === '1' ? 403 : undefined),
    },
  },
)
const rejected = await callRoute(guardEnv, 'GET', '/api/dsh-vocab-review/state', undefined, { 'x-untrusted': '1' })
assert.equal(rejected.status, 403, 'a request the connection rejects gets the rejection status')
assert.equal(rejected.body.ok, false)
const allowed = await callRoute(guardEnv, 'GET', '/api/dsh-vocab-review/state')
assert.equal(allowed.status, 200, 'a trusted request still works')
assert.equal(allowed.body.ok, true)
console.log('PASS access check: routes honour the connection trust fence and pass trusted requests')

// ── 33. The schedule is a curve: a clean ✅ jumps to one day, then 3d/7d; ❌ is a 5m retry ─
const curveDir = join(root, 'curve')
const curveConfig = { maxRepsPerDay: 0 }
const curveSeed = freshEnv(curveDir, curveConfig)
await curveSeed.tools.get('vocab_import').execute({ words: 'gamma' }, { agent: curveSeed.agent })
// Answer once, then force the word due again so the next answer arrives without
// waiting for the real interval.
async function answerCurve(dir, grade) {
  const answerEnv = freshEnv(dir, curveConfig)
  await post(answerEnv, 'start')
  fireUser(answerEnv, 'm')
  fire(answerEnv, answerText(grade))
  await settle()
  const ledgerAfter = loadLedger(dir)
  const word = ledgerAfter.words.gamma
  const gapMin = Math.round((word.dueAt - word.lastResultAt) / 60_000)
  // Re-arm for the next step: due now, and old enough to pass the 1.5s
  // duplicate-answer guard.
  ledgerAfter.words.gamma.dueAt = Date.now() - 1_000
  ledgerAfter.words.gamma.lastResultAt = Date.now() - 6_000
  writeFileSync(join(dir, 'ledger.json'), JSON.stringify(ledgerAfter))
  return { word, gapMin, ledgerAfter }
}
const rung1 = await answerCurve(curveDir, '✅ gamma = m')
assert.equal(rung1.word.stage, 2, 'a clean first ✅ skips the 10m rung and is already two steps up')
assert.ok(rung1.gapMin >= 1400 && rung1.gapMin <= 1500, `a clean first ✅ waits one day, got ${rung1.gapMin}m`)
const rung2 = await answerCurve(curveDir, '✅ gamma = m')
assert.equal(rung2.word.stage, 3)
assert.ok(rung2.gapMin >= 4300 && rung2.gapMin <= 4700, `the second ✅ waits three days, got ${rung2.gapMin}m`)
const rung3 = await answerCurve(curveDir, '✅ gamma = m')
assert.equal(rung3.word.stage, 4)
assert.ok(rung3.gapMin >= 10_000, `the third ✅ waits over a week, got ${rung3.gapMin}m`)
const lapse = await answerCurve(curveDir, '❌ gamma = m')
assert.equal(lapse.word.stage, 0, 'a mistake drops the word to the bottom rung')
assert.equal(lapse.word.lapses, 1, 'a lapse from a graduated word is counted')
assert.ok(lapse.gapMin >= 4 && lapse.gapMin <= 6, `a mistake retries after 5m, got ${lapse.gapMin}m`)
const relearn = await answerCurve(curveDir, '✅ gamma = m')
assert.equal(relearn.word.stage, 1, 'a relearned word takes the 10m consolidation rung')
assert.ok(relearn.gapMin >= 9 && relearn.gapMin <= 12, `a ✅ after a mistake waits 10m, got ${relearn.gapMin}m`)
console.log('PASS curve: a clean ✅ waits 1d → 3d → 7d+, a ❌ retries in 5m, a relearned word takes 10m')

// ── 34. Nothing is asked before it is due ────────────────────────────────
const earlyDir = join(root, 'early')
const earlyEnv = freshEnv(earlyDir)
await earlyEnv.tools.get('vocab_import').execute({ words: 'one' }, { agent: earlyEnv.agent })
fireUser(earlyEnv, 'm')
fire(earlyEnv, answerText('✅ one = m'))
await settle()
const earlyState = await state(earlyEnv)
assert.equal(earlyState.queue.includes('one'), false, 'the answered word leaves the queue')
assert.equal(earlyState.loop, 'idle')
const earlyRestart = await post(freshEnv(earlyDir), 'start')
assert.equal(earlyRestart.ok, false, 'Start has nothing to ask while the word is still in the future')
const earlyLedger = loadLedger(earlyDir)
assert.equal(earlyLedger.loop, 'idle')
assert.equal(earlyLedger.idleReason.kind, 'no-due')
console.log('PASS spacing: Start never pulls a word forward before its dueAt')

// ── 35. DSH reminder boilerplate must not veto a correct answer ──────────
const noiseDir = join(root, 'reminder-answer')
const noiseEnv = freshEnv(noiseDir)
await noiseEnv.tools.get('vocab_import').execute({ words: 'abandon' }, { agent: noiseEnv.agent })
fireUser(
  noiseEnv,
  '放弃\n\n<system-reminder>\nThe following information describes your current session. Time: 2026-11-23.\n</system-reminder>',
)
fire(noiseEnv, answerText('✅ abandon = 放弃'))
await settle()
const noiseLedger = loadLedger(noiseDir)
assert.equal(noiseLedger.words.abandon.correct, 1, 'reminder boilerplate is stripped before the veto check')
assert.equal(noiseLedger.words.abandon.errors, 0, 'a correct answer with a reminder attached is not wrong')
assert.equal(noiseLedger.lastConflict, null, 'no conflict is recorded for reminder noise')
// A reminder-only turn must not erase the answer typed just before it.
const noiseLedger2 = loadLedger(noiseDir)
noiseLedger2.words.abandon.dueAt = Date.now() - 1_000
noiseLedger2.words.abandon.lastResultAt = Date.now() - 6_000
writeFileSync(join(noiseDir, 'ledger.json'), JSON.stringify(noiseLedger2))
const noiseEnv2 = freshEnv(noiseDir)
await post(noiseEnv2, 'start')
fireUser(noiseEnv2, '放弃')
fireUser(noiseEnv2, '<system-reminder>File policy: danger-full-access.</system-reminder>')
fire(noiseEnv2, answerText('✅ abandon = 放弃'))
await settle()
assert.equal(loadLedger(noiseDir).words.abandon.correct, 2, 'a reminder-only turn keeps the earlier typed answer')
console.log('PASS answer capture: system-reminder text is stripped, correct answers are never vetoed by it')

// ── 36. Reset progress: confirm required, glosses kept, all due again ────
const resetEnv = freshEnv(curveDir)
const resetRefused = await post(resetEnv, 'words/reset', {})
assert.equal(resetRefused.ok, false, 'reset needs an explicit confirmation')
assert.equal(resetRefused.error.code, 'confirm-required')
const resetBody = await post(resetEnv, 'words/reset', { confirm: true })
assert.equal(resetBody.ok, true)
assert.ok(resetBody.value.reset.words >= 1)
const resetLedger = loadLedger(curveDir)
const gammaAfterReset = resetLedger.words.gamma
assert.equal(gammaAfterReset.errors, 0)
assert.equal(gammaAfterReset.fuzzy, 0)
assert.equal(gammaAfterReset.stage, 0)
assert.equal(gammaAfterReset.ease, 1)
assert.equal(gammaAfterReset.lapses, 0)
assert.equal(gammaAfterReset.meaning, 'm', 'the stored gloss survives a reset')
assert.ok(gammaAfterReset.dueAt <= Date.now() + 1_000, 'every word is due again after a reset')
assert.deepEqual(resetLedger.queue, [])
assert.equal(gammaAfterReset.reps, 0, 'a reset also clears the per-day repetition counter')
console.log('PASS reset: confirmed reset clears the schedule, keeps the glosses, re-dates every word')

// ── 37. maxRepsPerDay: a word is not ground through the same day ─────────
const capDir = join(root, 'daily-cap')
const capConfig = { maxRepsPerDay: 2 }
const capSeed = freshEnv(capDir, capConfig)
await capSeed.tools.get('vocab_import').execute({ words: 'zulu' }, { agent: capSeed.agent })
fireUser(capSeed, 'x')
fire(capSeed, answerText('❌ zulu = m'))
await settle()
let capLedger = loadLedger(capDir)
assert.equal(capLedger.pendingWord, 'zulu', 'the wrong pass re-asks the failed word once')
assert.equal(capLedger.words.zulu.reps, 2, 'import + the wrong-pass ask are both counted today')
assert.ok(capLedger.words.zulu.dueAt < Date.now() + 10 * 60_000, 'the first miss still retries in 5m')
// That second miss hits maxRepsPerDay=2.
await new Promise((resolve) => setTimeout(resolve, 1_600))
fireUser(capSeed, 'y')
fire(capSeed, answerText('❌ zulu = m'))
await settle()
capLedger = loadLedger(capDir)
assert.equal(capLedger.words.zulu.reps, 2)
assert.equal(capLedger.words.zulu.repsDate, today())
assert.ok(
  capLedger.words.zulu.dueAt > Date.now() + 3_600_000,
  'after the daily cap the word is deferred to the next morning instead of looping',
)
assert.equal(
  new Date(capLedger.words.zulu.dueAt).getDate(),
  new Date(Date.now() + 24 * 3600_000).getDate(),
  'the deferred word lands on the next day',
)
const capState = await state(freshEnv(capDir, capConfig))
assert.equal(capState.queue.includes('zulu'), false, 'a capped word is not re-queued today')
console.log('PASS daily cap: maxRepsPerDay stops the same word from being asked again and again in one day')

// ── 38. Daily phases: new words first, then reviews — never mixed ───────
const mixDir = join(root, 'phases')
const mixConfig = { queueSize: 4, dailyNewLimit: 2 }
const mixEnv = freshEnv(mixDir, mixConfig)
await mixEnv.tools.get('vocab_import').execute({ words: 'one, two, three, four' }, { agent: mixEnv.agent })
assert.deepEqual(loadLedger(mixDir).queue, ['one', 'two'], 'phase 1 asks only new words, up to the daily limit')
const mixPhaseState = await state(mixEnv)
assert.equal(mixPhaseState.phase, 'new')
assert.equal(mixPhaseState.phaseInfo.newLeft, 1, 'one new-word slot is left today (the import counted its first question)')
assert.equal(mixPhaseState.phaseInfo.newWaiting, 4)
// Answer the two new words: the day's new-word budget is used up.
for (let index = 0; index < 2; index++) {
  const pending = loadLedger(mixDir).pendingWord
  fireUser(mixEnv, 'm')
  fire(mixEnv, answerText(`✅ ${pending} = m`))
  await settle()
}
assert.equal((await state(mixEnv)).counters.new, 2)
// Free their reviews and restart: the new quota is done, so phase 3 asks reviews
// and never mixes them back into the new-word phase.
const mixLedger = loadLedger(mixDir)
for (const key of ['one', 'two']) {
  mixLedger.words[key].dueAt = Date.now() - 1_000
  mixLedger.words[key].lastResultAt = Date.now() - 6_000
}
mixLedger.queue = []
mixLedger.loop = 'stopped'
writeFileSync(join(mixDir, 'ledger.json'), JSON.stringify(mixLedger))
const mixEnv2 = freshEnv(mixDir, mixConfig)
const mixStart = await post(mixEnv2, 'start')
assert.equal(mixStart.ok, true)
assert.deepEqual(mixStart.value.queue.slice().sort(), ['one', 'two'], 'once the new quota is done, due reviews are asked')
assert.equal((await state(mixEnv2)).phase, 'review')
// And the new words still waiting (three/four) were never asked in those batches.
assert.equal(loadLedger(mixDir).words.three.lastResultAt, null, 'new words wait for tomorrow instead of mixing in')
console.log('PASS phases: new words first (daily quota), then due reviews; the two never mix')

// ── 39. Ladder config: legacy default upgraded, explicit custom kept ────
const legacyDir = join(root, 'legacy-ladder')
const legacyState = await state(freshEnv(legacyDir, { ladderMinutes: [30, 180, 720, 2880, 10080, 43200] }))
assert.deepEqual(
  legacyState.diag.ladder,
  [10, 1440, 4320, 10080, 20160, 43200],
  'a config still carrying the v2.2 default is upgraded to the v2.3 curve',
)
const customState = await state(freshEnv(join(root, 'custom-ladder'), { ladderMinutes: [60, 120] }))
assert.deepEqual(customState.diag.ladder, [60, 120], 'a custom ladder is kept as-is')
console.log('PASS ladder config: the legacy default is upgraded, explicit custom values are kept')

// ── 40. Three review tracks: wrong / doubtful / correct pace differently ──
const trackDir = join(root, 'tracks')
const trackEnv = freshEnv(trackDir)
await trackEnv.tools.get('vocab_import').execute({ words: 'alpha, beta, gamma' }, { agent: trackEnv.agent })
fireUser(trackEnv, 'x')
fire(trackEnv, answerText('❌ alpha = m'))
await settle()
fireUser(trackEnv, 'y')
fire(trackEnv, answerText('🤔 beta = m'))
await settle()
fireUser(trackEnv, 'z')
fire(trackEnv, answerText('✅ gamma = m'))
await settle()
const trackLedger = loadLedger(trackDir)
assert.equal(trackLedger.words.alpha.tier, 'wrong', 'a ❌ puts the word on the wrong track')
assert.equal(trackLedger.words.beta.tier, 'fuzzy', 'a 🤔 puts the word on the doubtful track')
assert.equal(trackLedger.words.gamma.tier, 'ok', 'a ✅ puts the word on the correct track')
const gapOf = (key) => Math.round((trackLedger.words[key].dueAt - trackLedger.words[key].lastResultAt) / 60_000)
assert.ok(gapOf('alpha') <= 6, `wrong track retries in 5m, got ${gapOf('alpha')}m`)
assert.ok(gapOf('beta') >= 9 && gapOf('beta') <= 11, `doubtful track comes back in 10m, got ${gapOf('beta')}m`)
assert.ok(gapOf('gamma') >= 1300, `correct track waits a day, got ${gapOf('gamma')}m`)
assert.ok(gapOf('alpha') < gapOf('beta') && gapOf('beta') < gapOf('gamma'), 'the three tracks are ordered wrong < doubtful < correct')
const trackState = await state(trackEnv)
assert.equal(trackState.tiers.wrong, 1)
assert.equal(trackState.tiers.fuzzy, 1)
assert.equal(trackState.tiers.ok, 1)
assert.equal(trackState.tiers.new, 0)
// A sequence of doubtful answers climbs the doubtful ladder.
const doubtful = trackLedger.words.beta
doubtful.dueAt = Date.now() - 1_000
doubtful.lastResultAt = Date.now() - 6_000
trackLedger.pendingWord = null
trackLedger.pendingCounted = false
trackLedger.queue = []
trackLedger.loop = 'stopped'
writeFileSync(join(trackDir, 'ledger.json'), JSON.stringify(trackLedger))
// Start a clean review with only the due word (wrongPassPerDay off so the
// freshly-failed alpha is not pulled in first).
const trackEnv2 = freshEnv(trackDir, { wrongPassPerDay: false })
assert.equal((await post(trackEnv2, 'start')).ok, true)
fireUser(trackEnv2, 'y')
fire(trackEnv2, answerText('🤔 beta = m'))
await settle()
const doubtfulAfter = loadLedger(trackDir).words.beta
assert.equal(doubtfulAfter.fuzzyStreak, 2)
const doubtfulGap = Math.round((doubtfulAfter.dueAt - doubtfulAfter.lastResultAt) / 60_000)
assert.ok(doubtfulGap >= 200 && doubtfulGap <= 260, `the doubtful ladder climbs to 4h, got ${doubtfulGap}m`)
console.log('PASS tracks: ❌ 5m, 🤔 10m→4h on its own ladder, ✅ 1d→3d on the correct ladder')

// ── 41. Reviews are never capped; only new words have a daily quota ─────
const noCapDir = join(root, 'no-review-cap')
const noCapSeed = freshEnv(noCapDir)
await noCapSeed.tools.get('vocab_import').execute({ words: 'delta' }, { agent: noCapSeed.agent })
fireUser(noCapSeed, 'm')
fire(noCapSeed, answerText('✅ delta = m'))
await settle()
const noCapLedger = loadLedger(noCapDir)
noCapLedger.words.delta.dueAt = Date.now() - 1_000
noCapLedger.words.delta.lastResultAt = Date.now() - 6_000
noCapLedger.dailyCounters = { ...noCapLedger.dailyCounters, review: 500, new: 900, total: 1_400 }
writeFileSync(join(noCapDir, 'ledger.json'), JSON.stringify(noCapLedger))
const noCapEnv = freshEnv(noCapDir)
const noCapStart = await post(noCapEnv, 'start')
assert.equal(noCapStart.ok, true, 'a huge review counter does not block the review')
assert.equal(noCapStart.value.queue[0], 'delta')
assert.equal(noCapStart.value.quota, null)
// New words keep their own quota: an exhausted new counter only blocks them.
const newQuotaEnv = freshEnv(join(root, 'new-quota'), { dailyNewLimit: 1 })
await newQuotaEnv.tools.get('vocab_import').execute({ words: 'epsilon, zeta' }, { agent: newQuotaEnv.agent })
assert.equal((await state(newQuotaEnv)).counters.new, 1)
const newQuotaAfter = await state(newQuotaEnv)
assert.equal(newQuotaAfter.queue.includes('epsilon'), true)
console.log('PASS quotas: reviews are uncapped, new words keep their own daily budget')

// ── 42. QQ due push: a due review is asked in QQ, throttled ─────────────
const pushDir = join(root, 'due-push')
const pushStatePath = join(root, 'due-push-qq.json')
writeFileSync(
  pushStatePath,
  JSON.stringify({
    version: 1,
    sessionId: 'session-qq',
    ownerOpenId: 'OWNER_OPENID',
    target: { scope: 'c2c', targetId: 'OWNER_OPENID' },
    seenMessageIds: [],
  }),
)
const pushConfig = {
  qqStatePath: pushStatePath,
  qqDuePushCooldownMinutes: 5,
  qqDuePushMaxPerDay: 3,
  qqDuePushFromHour: 0,
  qqDuePushToHour: 24,
}
const pushCtx = {
  sessionId: 'session-web',
  sessions: [
    { sessionId: 'session-web', updatedAt: Date.now(), projections: { values: { title: 'Web chat' } } },
    { sessionId: 'session-qq', updatedAt: Date.now(), projections: { values: { title: 'QQ chat' } } },
  ],
  qqSend: true,
}
const pushSeed = freshEnv(pushDir, pushConfig, pushCtx)
await pushSeed.tools.get('vocab_import').execute({ words: 'omega' }, { agent: pushSeed.agent })
fireUser(pushSeed, 'm')
fire(pushSeed, answerText('✅ omega = m'))
await settle()
const pushLedger = loadLedger(pushDir)
pushLedger.words.omega.dueAt = Date.now() - 1_000
pushLedger.words.omega.lastResultAt = Date.now() - 6_000
pushLedger.loop = 'stopped'
writeFileSync(join(pushDir, 'ledger.json'), JSON.stringify(pushLedger))
const pushEnv = freshEnv(pushDir, pushConfig, pushCtx)
await post(pushEnv, 'select', { sessionId: 'session-qq' })
// The due-push timer is the second interval the plugin registers (the first is
// the reminder).
assert.ok(pushEnv.timerCallbacks.length >= 2, 'the due-push timer is registered')
const dueTick = pushEnv.timerCallbacks[1]
const pushesBefore = pushEnv.qqPushes.length
dueTick()
await new Promise((resolve) => setTimeout(resolve, 60))
assert.equal(pushEnv.qqPushes.length, pushesBefore + 1, 'a due review is pushed to QQ once')
assert.match(pushEnv.qqPushes[pushesBefore], /Q: omega/u, 'the push asks the first question')
assert.match(pushEnv.qqPushes[pushesBefore], /到期/u, 'the push mentions the due count')
const pushState = await state(pushEnv)
assert.equal(pushState.loop, 'running', 'the pushed question starts the loop')
assert.equal(pushState.duePush.countToday, 1)
assert.equal(pushState.duePush.enabled, true)
dueTick()
await new Promise((resolve) => setTimeout(resolve, 40))
assert.equal(pushEnv.qqPushes.length, pushesBefore + 1, 'no second push while the loop is running')
// The panel switch turns it off.
await post(pushEnv, 'settings', { qqDuePush: false })
assert.equal((await state(pushEnv)).settings.qqDuePush, false)
console.log('PASS due push: a due review is asked in QQ once, with a cooldown and an on/off switch')

// ── 43. Weekly coaching: digest → four lines → priority / important ──────
const weeklyDir = join(root, 'weekly')
const weeklyEnv = freshEnv(weeklyDir, { weeklyReview: true })
await weeklyEnv.tools.get('vocab_import').execute(
  { words: 'abandon, benefit, cautious, genuine' },
  { agent: weeklyEnv.agent },
)
fireUser(weeklyEnv, 'x')
fire(weeklyEnv, answerText('❌ abandon = 放弃'))
await settle()
fireUser(weeklyEnv, 'y')
fire(weeklyEnv, answerText('🤔 benefit = 好处'))
await settle()
fireUser(weeklyEnv, 'z')
fire(weeklyEnv, answerText('✅ cautious = 谨慎的'))
await settle()
const weeklyTool = weeklyEnv.tools.get('vocab_weekly_report')
assert.ok(weeklyTool, 'the weekly report tool is registered')
await post(weeklyEnv, 'stop')
const weeklyToolResult = await weeklyTool.execute({}, { agent: weeklyEnv.agent })
const digestText = String(weeklyToolResult.digest || weeklyToolResult.message || '')
assert.match(digestText, /weekly review data|最近 7 天|period/u, 'the digest describes the period')
assert.match(digestText, /candidate new words/u, 'the digest lists candidate new words')
assert.match(digestText, /weak words/u, 'the digest lists weak words')
assert.match(digestText, /FOCUS:/u, 'the digest names the FOCUS format')
assert.equal((await state(weeklyEnv)).weekly.pending, true, 'asking for the report marks it pending')
fire(
  weeklyEnv,
  answerText('LEVEL: CET-4 基础，词汇量约 2500\nFOCUS: genuine, cautious\nIMPORTANT: abandon, benefit\nADVICE: 每天 20 分钟，先过一遍高频词'),
)
await settle()
const weeklyLedger = loadLedger(weeklyDir)
assert.ok(weeklyLedger.weekly.report, 'the four lines are parsed into a stored report')
assert.equal(weeklyLedger.weekly.report.level.includes('CET-4'), true)
assert.deepEqual(weeklyLedger.weekly.report.focus, ['genuine'], 'focus accepts only waiting new words from the offered candidates')
assert.deepEqual(weeklyLedger.weekly.report.important, ['abandon', 'benefit'], 'important words are kept in order')
assert.equal(weeklyLedger.words.genuine.priority, true, 'focus new words get priority')
assert.equal(Boolean(weeklyLedger.words.cautious.priority), false, 'a word that is already on the review track cannot be made a focus new word')
assert.ok(weeklyLedger.words.genuine.priorityUntil > Date.now(), 'priority expires later')
assert.equal(weeklyLedger.words.abandon.important, true, 'weak words can be marked important')
assert.equal(Boolean(weeklyLedger.words.cautious.important), false, 'a clean word cannot be marked important')
const weeklyState = await state(weeklyEnv)
assert.equal(weeklyState.weekly.pending, false)
assert.equal(weeklyState.weekly.priorityCount, 1)
assert.equal(weeklyState.weekly.importantCount, 2)
assert.ok(weeklyState.weekly.lastAt > 0)
assert.equal(weeklyState.weekly.due, false, 'a fresh report is not due again yet')
console.log('PASS weekly coaching: digest → LEVEL/FOCUS/IMPORTANT/ADVICE → priority + important marks')

// ── 44. Important weak words come back sooner ───────────────────────────
const boostDir = join(root, 'important-boost')
const boostSeed = freshEnv(boostDir, { maxRepsPerDay: 0 })
await boostSeed.tools.get('vocab_import').execute({ words: 'zulu' }, { agent: boostSeed.agent })
fireUser(boostSeed, 'm')
fire(boostSeed, answerText('✅ zulu = m'))
await settle()
const boostLedger = loadLedger(boostDir)
const normalGap = Math.round((boostLedger.words.zulu.dueAt - boostLedger.words.zulu.lastResultAt) / 60_000)
// Re-arm the word, mark it important, answer correctly again.
boostLedger.words.zulu.dueAt = Date.now() - 1_000
boostLedger.words.zulu.lastResultAt = Date.now() - 6_000
boostLedger.words.zulu.important = true
boostLedger.words.zulu.importantUntil = Date.now() + 7 * 86400_000
writeFileSync(join(boostDir, 'ledger.json'), JSON.stringify(boostLedger))
const boostEnv = freshEnv(boostDir, { maxRepsPerDay: 0 })
assert.equal((await post(boostEnv, 'start')).ok, true)
fireUser(boostEnv, 'm')
fire(boostEnv, answerText('✅ zulu = m'))
await settle()
const boostedLedger = loadLedger(boostDir)
const boostedGap = Math.round((boostedLedger.words.zulu.dueAt - boostedLedger.words.zulu.lastResultAt) / 60_000)
// Without the important mark the 3-day rung would be 4320 × ease 1.05 ≈ 4536m;
// the important factor 0.6 brings it to ≈ 2722m.
assert.ok(
  boostedGap > 2600 && boostedGap < 2850,
  `an important word's 3-day rung shrinks by the 0.6 factor, got ${boostedGap}m`,
)
console.log(`PASS important boost: normal 1d rung ${normalGap}m, important 3d rung ${boostedGap}m (×0.6)`)

// ── 45. Priority new words are introduced first ─────────────────────────
const prioDir = join(root, 'priority-order')
const prioSeed = freshEnv(prioDir, { queueSize: 4, newWordsPerBatch: 4 })
await prioSeed.tools.get('vocab_import').execute({ words: 'one, two, three' }, { agent: prioSeed.agent })
const prioLedger = loadLedger(prioDir)
prioLedger.queue = []
prioLedger.loop = 'stopped'
prioLedger.words.three.priority = true
prioLedger.words.three.priorityUntil = Date.now() + 7 * 86400_000
writeFileSync(join(prioDir, 'ledger.json'), JSON.stringify(prioLedger))
const prioStart = await post(freshEnv(prioDir, { queueSize: 4, newWordsPerBatch: 4 }), 'start')
assert.equal(prioStart.ok, true)
assert.equal(prioStart.value.queue[0], 'three', 'the priority new word is asked first')
console.log('PASS priority: the weekly focus words are introduced before the rest')

// ── 46. Weekly report fires on the timer once a week ────────────────────
const autoDir = join(root, 'weekly-auto')
const autoSeed = freshEnv(autoDir, { weeklyFromHour: 0, weeklyToHour: 24 })
await autoSeed.tools.get('vocab_import').execute({ words: 'alpha, beta' }, { agent: autoSeed.agent })
const autoLedger = loadLedger(autoDir)
autoLedger.weekly.lastAt = Date.now() - 8 * 86400_000
autoLedger.loop = 'stopped'
writeFileSync(join(autoDir, 'ledger.json'), JSON.stringify(autoLedger))
const autoEnv = freshEnv(autoDir, { weeklyFromHour: 0, weeklyToHour: 24 })
assert.ok(autoEnv.timerCallbacks.length >= 3, 'the weekly timer is registered')
const weeklyTick = autoEnv.timerCallbacks[2]
const promptsBefore = autoEnv.prompts.length
weeklyTick()
await settle()
assert.equal(autoEnv.prompts.length, promptsBefore + 1, 'a due weekly review prompts the model')
assert.match(autoEnv.prompts[promptsBefore].request.content[0].text, /复盘/u)
assert.equal((await state(autoEnv)).weekly.pending, true)
fire(autoEnv, answerText('LEVEL: A2\nFOCUS: alpha\nADVICE: 保持每天复习'))
await settle()
const autoAfter = loadLedger(autoDir)
assert.ok(autoAfter.weekly.report && autoAfter.weekly.report.level === 'A2')
assert.deepEqual(autoAfter.weekly.report.focus, ['alpha'])
assert.equal(autoAfter.words.alpha.priority, true)
// A second tick right after a report must not ask again.
const reportsBefore = autoAfter.weekly.reports.length
weeklyTick()
await settle()
assert.equal(loadLedger(autoDir).weekly.reports.length, reportsBefore, 'no second weekly report in the same week')
console.log('PASS weekly timer: one automatic report per week, then silence')

// ── 47. Wrong-word pass: only the wrong pool, dueAt ignored, no new quota ─
const wrongDir = join(root, 'wrong-pass')
const wrongEnv = freshEnv(wrongDir, { queueSize: 4, newWordsPerBatch: 2 })
await wrongEnv.tools.get('vocab_import').execute(
  { words: 'abandon, benefit, cautious' },
  { agent: wrongEnv.agent },
)
fireUser(wrongEnv, 'x')
fire(wrongEnv, answerText('❌ abandon = 放弃'))
await settle()
fireUser(wrongEnv, 'y')
fire(wrongEnv, answerText('✅ benefit = 好处'))
await settle()
const wrongBefore = loadLedger(wrongDir)
assert.equal(wrongBefore.words.abandon.tier, 'wrong')
assert.ok(wrongBefore.words.abandon.dueAt > Date.now(), 'the wrong word is not due again yet')
await post(wrongEnv, 'stop')
// Re-arm the duplicate-answer guard so the pass can answer immediately.
wrongBefore.words.abandon.lastResultAt = Date.now() - 5_000
writeFileSync(join(wrongDir, 'ledger.json'), JSON.stringify(wrongBefore))
const passEnv = freshEnv(wrongDir, { queueSize: 4, newWordsPerBatch: 2 })
assert.equal((await state(passEnv)).wrongAvailable, 1)
const wrongStart = await post(passEnv, 'review/wrong')
assert.equal(wrongStart.ok, true, 'the wrong pass starts even though the word is not due')
assert.deepEqual(wrongStart.value.queue, ['abandon'], 'only the wrong word is queued, no new words')
assert.equal(wrongStart.value.focus.mode, 'wrong')
const focusState = await state(passEnv)
assert.equal(focusState.focus.mode, 'wrong')
assert.equal(focusState.focus.asked, 1, 'the first asked word is counted in the pass')
// Answering it correctly empties the wrong pool and ends the pass.
fireUser(passEnv, '放弃')
fire(passEnv, answerText('✅ abandon = 放弃'))
await settle()
const wrongAfter = loadLedger(wrongDir)
assert.equal(wrongAfter.loop, 'idle')
assert.equal(wrongAfter.idleReason.kind, 'wrong-done', 'the pass ends with its own idle reason')
assert.equal(wrongAfter.focus, null, 'the focus mode is cleared when the pass finishes')
assert.equal(wrongAfter.dailyCounters.new, wrongBefore.dailyCounters.new, 'the wrong pass asked no new words')
assert.ok(wrongAfter.words.cautious.lastResultAt === null, 'new words stay new during the pass')
console.log('PASS wrong pass: only the wrong pool is asked, dueAt is ignored, new-word quota untouched')

// ── 48. An empty wrong pool refuses the pass instead of asking anything ──
const emptyWrongDir = join(root, 'wrong-empty')
const emptyWrongEnv = freshEnv(emptyWrongDir)
await emptyWrongEnv.tools.get('vocab_import').execute({ words: 'zeta' }, { agent: emptyWrongEnv.agent })
const emptyWrong = await callRoute(emptyWrongEnv, 'POST', '/api/dsh-vocab-review/review/wrong')
assert.equal(emptyWrong.status, 200)
assert.equal(emptyWrong.body.ok, false)
assert.equal(emptyWrong.body.error.code, 'no-wrong')
const wrongTool = emptyWrongEnv.tools.get('vocab_review_wrong')
assert.ok(wrongTool, 'the wrong-review tool is registered')
const wrongToolResult = await wrongTool.execute({}, { agent: emptyWrongEnv.agent })
assert.equal(wrongToolResult.ok, false)
console.log('PASS wrong pass guard: an empty wrong pool explains itself and asks nothing')

// ── 49. Day order: new word first, its miss joins the wrong pass ────────
const orderDir = join(root, 'day-order')
const orderConfig = { dailyNewLimit: 1, queueSize: 4 }
const orderEnv = freshEnv(orderDir, orderConfig)
await orderEnv.tools.get('vocab_import').execute({ words: 'alpha, beta' }, { agent: orderEnv.agent })
assert.equal((await state(orderEnv)).phase, 'new')
assert.equal(loadLedger(orderDir).pendingWord, 'alpha', 'a new word is asked first')
fireUser(orderEnv, 'x')
fire(orderEnv, answerText('❌ alpha = m'))
await settle()
const orderAfterWrong = loadLedger(orderDir)
assert.equal(orderAfterWrong.words.alpha.tier, 'wrong', 'the miss joins the wrong pool')
assert.equal(orderAfterWrong.pendingWord, 'alpha', "the same day's wrong pass re-asks the missed word")
assert.equal((await state(orderEnv)).phase, 'wrong')
assert.equal((await state(orderEnv)).phaseInfo.wrongAskedToday, 1)
// Answer it right: the pass is done and the day stops on the new-word quota.
await new Promise((resolve) => setTimeout(resolve, 1_600))
fireUser(orderEnv, 'm')
fire(orderEnv, answerText('✅ alpha = m'))
await settle()
const orderEnd = loadLedger(orderDir)
assert.equal(orderEnd.words.alpha.tier, 'ok')
assert.equal(orderEnd.loop, 'stopped')
assert.ok(orderEnd.quota && orderEnd.quota.message.includes('new 1/1'), 'the day stops on the new-word quota')
assert.equal(orderEnd.words.beta.lastResultAt, null, 'the second new word waits for tomorrow')
console.log("PASS day order: new word first, its miss joins the wrong pass, then the day stops on the new quota")

// ── 50. Daily new words are asked exam high-frequency first ────────────
const freqDir = join(root, 'freq-order')
const freqEnv = freshEnv(freqDir, { queueSize: 5 })
await freqEnv.tools.get('vocab_import').execute(
  { words: 'alpha, beta, gamma, delta', frequency: 'alpha:low, gamma:high' },
  { agent: freqEnv.agent },
)
const freqQueue = loadLedger(freqDir).queue
assert.equal(freqQueue[0], 'gamma', 'the `:high` word is asked first')
assert.equal(freqQueue[freqQueue.length - 1], 'alpha', 'the `:low` word is asked last')
const freqInfo = (await state(freqEnv)).phaseInfo.newByFreq
assert.deepEqual(freqInfo, { high: 1, normal: 2, low: 1 }, 'the waiting new words are grouped by frequency')
// newWordOrder: 'import' restores the import order.
const importOrderDir = join(root, 'freq-import')
const importOrderEnv = freshEnv(importOrderDir, { newWordOrder: 'import', queueSize: 5 })
await importOrderEnv.tools.get('vocab_import').execute(
  { words: 'alpha, beta, gamma, delta', frequency: 'alpha:low, gamma:high' },
  { agent: importOrderEnv.agent },
)
assert.deepEqual(loadLedger(importOrderDir).queue, ['alpha', 'beta', 'gamma', 'delta'], 'import order is kept when configured')
console.log('PASS frequency order: exam high-frequency new words are asked first (newWordOrder: import reverts)')

// ── 51. Model frequency tagging for the waiting new words ───────────────
const tagDir = join(root, 'freq-tag')
const tagEnv = freshEnv(tagDir)
await tagEnv.tools.get('vocab_import').execute({ words: 'alpha, beta, gamma' }, { agent: tagEnv.agent })
const tagTool = tagEnv.tools.get('vocab_tag_frequency')
assert.ok(tagTool, 'the frequency tagging tool is registered')
const tagResult = await tagTool.execute({}, { agent: tagEnv.agent })
assert.equal(tagResult.words.length, 3, 'a batch of waiting new words is offered')
assert.match(tagResult.message, /FREQ:/u, 'the tool asks for the FREQ line')
fire(tagEnv, answerText('FREQ: gamma:high, alpha:low, beta:normal'))
await settle()
const taggedLedger = loadLedger(tagDir)
assert.equal(taggedLedger.words.gamma.freq, 'high')
assert.equal(taggedLedger.words.alpha.freq, 'low')
assert.equal(taggedLedger.words.beta.freq, 'normal')
assert.equal(taggedLedger.words.gamma.freqTagged, true)
const taggedState = await state(tagEnv)
assert.equal(taggedState.phaseInfo.newByFreq.high, 1)
assert.equal(taggedState.phaseInfo.newByFreq.low, 1)
assert.equal(taggedState.phaseInfo.untaggedNew, 0)
const tagAgain = await tagTool.execute({}, { agent: tagEnv.agent })
assert.match(tagAgain.message, /already has an exam-frequency tag|Nothing to tag/u)
console.log('PASS frequency tagging: the model labels waiting new words and the daily order follows')

// ── 52. Frequency tagging from a chat that is not the review target ─────
const tagOtherDir = join(root, 'freq-tag-other')
const tagOtherEnv = freshEnv(tagOtherDir, {}, {
  sessionId: 'session-web',
  sessions: [
    { sessionId: 'session-other', updatedAt: Date.now(), projections: { values: { title: 'Other' } } },
    { sessionId: 'session-web', updatedAt: Date.now(), projections: { values: { title: 'Web' } } },
  ],
})
await post(tagOtherEnv, 'select', { sessionId: 'session-other' })
await tagOtherEnv.tools.get('vocab_import').execute({ words: 'tango, uniform' }, { agent: tagOtherEnv.agent })
const tagOtherTool = tagOtherEnv.tools.get('vocab_tag_frequency')
const tagOtherResult = await tagOtherTool.execute({}, { agent: tagOtherEnv.agent })
assert.equal(tagOtherResult.words.length, 2)
fire(tagOtherEnv, answerText('FREQ: tango:high, uniform:low'), { id: 'session-web' })
await settle()
const tagOtherLedger = loadLedger(tagOtherDir)
assert.equal(tagOtherLedger.words.tango.freq, 'high', 'tagging works outside the routed review session')
assert.equal(tagOtherLedger.words.uniform.freq, 'low')
console.log('PASS frequency tagging: works from a session that is not the review target')

// ── 53. Tagging batches can be sized with limit ─────────────────────────
const batchDir = join(root, 'freq-batch')
const batchEnv = freshEnv(batchDir)
await batchEnv.tools.get('vocab_import').execute({ words: 'alpha, beta, gamma, delta' }, { agent: batchEnv.agent })
const batchTool = batchEnv.tools.get('vocab_tag_frequency')
const firstBatch = await batchTool.execute({ limit: 2 }, { agent: batchEnv.agent })
assert.equal(firstBatch.words.length, 2, 'limit caps the batch size')
fire(batchEnv, answerText(`FREQ: ${firstBatch.words.map((word) => `${word}:normal`).join(', ')}`))
await settle()
const secondBatch = await batchTool.execute({ limit: 2 }, { agent: batchEnv.agent })
assert.equal(secondBatch.words.length, 2, 'the next batch skips the already tagged words')
const batchLedger = loadLedger(batchDir)
for (const word of firstBatch.words) assert.equal(batchLedger.words[word].freqTagged, true)
console.log('PASS tagging batches: limit sizes the batch and tagged words leave the queue')

// ── 54. Example sentences: source sentences, global uniqueness, fresh fill ──
const exampleDir = join(root, 'examples')
const exampleEnv = freshEnv(exampleDir, { queueSize: 5 })
const exampleImport = await exampleEnv.tools.get('vocab_import').execute(
  {
    words: 'alpha, beta, gamma',
    examples: {
      alpha: 'The alpha wolf leads the pack.',
      beta: 'The alpha wolf leads the pack.',
      gamma: 'Gamma rays are invisible to the human eye.',
    },
  },
  { agent: exampleEnv.agent },
)
assert.equal(exampleImport.exampleAdded, 2, 'two unique sentences were stored')
assert.deepEqual(exampleImport.exampleNeeded, ['beta'], 'the duplicate sentence leaves beta without an example')
assert.equal(exampleImport.exampleRejected[0].word, 'beta')
assert.equal(exampleImport.exampleRejected[0].reason, 'duplicate')
assert.match(exampleImport.message, /vocab_examples/u, 'the tool tells the model how to write a new sentence')
let exampleLedger = loadLedger(exampleDir)
assert.equal(exampleLedger.words.alpha.examples.length, 1)
assert.equal(exampleLedger.words.alpha.examples[0].text, 'The alpha wolf leads the pack.')
assert.equal(exampleLedger.words.beta.examples.length, 0, 'a duplicate is never attached to the second word')
assert.equal(exampleLedger.words.gamma.examples.length, 1)
const exampleState = await state(exampleEnv)
assert.equal(exampleState.examplesCount, 2)
assert.equal(exampleState.examplesMissing, 1)
const exampleContext = exampleEnv.contexts.find((definition) => definition.name === 'vocab-review-queue').text()
assert.match(exampleContext, /QUESTION_LINE:\nQ: alpha\n例: The alpha wolf leads the pack\./u)
const exampleTool = exampleEnv.tools.get('vocab_examples')
assert.ok(exampleTool, 'the example repair tool is registered')
const gapResult = await exampleTool.execute({}, { agent: exampleEnv.agent })
assert.deepEqual(gapResult.words, ['beta'])
assert.match(gapResult.message, /beta/u)
const duplicateFill = await exampleTool.execute(
  { examples: { beta: 'The alpha wolf leads the pack.' } },
  { agent: exampleEnv.agent },
)
assert.equal(duplicateFill.ok, false)
assert.equal(duplicateFill.rejected[0].reason, 'duplicate')
assert.match(duplicateFill.message, /already used for alpha/u)
const missingWordFill = await exampleTool.execute(
  { examples: { beta: 'This sentence does not mention the target at all.' } },
  { agent: exampleEnv.agent },
)
assert.equal(missingWordFill.ok, false)
assert.equal(missingWordFill.rejected[0].reason, 'missing-word')
const fixedFill = await exampleTool.execute(
  { examples: { beta: 'The beta version will be released tomorrow.' } },
  { agent: exampleEnv.agent },
)
assert.equal(fixedFill.ok, true)
exampleLedger = loadLedger(exampleDir)
assert.equal(exampleLedger.words.beta.examples.length, 1)
assert.equal((await state(exampleEnv)).examplesMissing, 0)
// A word can collect several unique sentences, up to maxExamplesPerWord=3.
for (const sentence of ['Alpha particles are positively charged.', 'The alpha test starts on Monday.']) {
  const added = await exampleTool.execute({ examples: { alpha: sentence } }, { agent: exampleEnv.agent })
  assert.equal(added.ok, true)
}
const overLimit = await exampleTool.execute(
  { examples: { alpha: 'Alpha is the first letter of the Greek alphabet.' } },
  { agent: exampleEnv.agent },
)
assert.equal(overLimit.ok, false)
assert.equal(overLimit.rejected[0].reason, 'limit')
exampleLedger = loadLedger(exampleDir)
assert.equal(exampleLedger.words.alpha.examples.length, 3, 'the per-word example limit is enforced')
assert.ok(new Set(exampleLedger.words.alpha.examples.map((item) => item.text.toLowerCase())).size === 3)
const exampleJson = await callRoute(exampleEnv, 'GET', '/api/dsh-vocab-review/export.json?scope=all')
const alphaExport = (Array.isArray(exampleJson.body) ? exampleJson.body : []).find((row) => row.word === 'alpha')
assert.equal(alphaExport.examples.length, 3, 'examples are exported as JSON')
const exampleCsv = await callRoute(exampleEnv, 'GET', '/api/dsh-vocab-review/export.csv?scope=all')
assert.match(String(exampleCsv.body), /examples,spelling_correct,spelling_wrong/u)
assert.match(String(exampleCsv.body), /The alpha wolf leads the pack\./u)
console.log('PASS examples: source sentences stored, duplicates rejected, fresh fill + multiple examples, exported')

// ── 55. Article import carries example sentences too ────────────────────
const articleExampleDir = join(root, 'article-examples')
const articleExampleEnv = freshEnv(articleExampleDir)
const articleExample = await articleExampleEnv.tools.get('vocab_import_article').execute(
  {
    words: 'abandon, benefit',
    examples: {
      abandon: 'They had to abandon the car in the snow.',
      benefit: 'Regular exercise has many benefits for your health.',
    },
  },
  { agent: articleExampleEnv.agent },
)
assert.equal(articleExample.ok, true)
assert.equal(articleExample.exampleAdded, 2)
assert.deepEqual(articleExample.exampleNeeded, [])
assert.equal(loadLedger(articleExampleDir).words.abandon.examples[0].text, 'They had to abandon the car in the snow.')
console.log('PASS examples: article imports record their source sentences as well')

// ── 56. Spelling stage: three clean correct answers graduate a word ──────
const spellDir = join(root, 'spelling')
const spellCfg = { spellingAfterCorrect: 3, queueSize: 1, maxRepsPerDay: 0, wrongPassPerDay: false }
const spellExample = 'He decided to abandon the plan after the storm.'
let spellEnv = freshEnv(spellDir, spellCfg)
await spellEnv.tools.get('vocab_import').execute(
  { words: 'abandon', examples: { abandon: spellExample } },
  { agent: spellEnv.agent },
)
function prepareDue(dir) {
  const data = loadLedger(dir)
  data.words.abandon.dueAt = Date.now() - 1_000
  data.words.abandon.lastResultAt = Date.now() - 5_000
  writeFileSync(join(dir, 'ledger.json'), JSON.stringify(data))
  return freshEnv(dir, spellCfg)
}
for (let round = 1; round <= 3; round++) {
  const before = loadLedger(spellDir)
  assert.equal(before.words.abandon.correct, round - 1)
  assert.equal(before.pendingWord, 'abandon')
  fireUser(spellEnv, '放弃')
  fire(spellEnv, answerText('✅ abandon = 放弃'))
  await settle()
  const after = loadLedger(spellDir)
  assert.equal(after.words.abandon.correct, round)
  if (round < 3) {
    spellEnv = prepareDue(spellDir)
    const started = await post(spellEnv, 'start')
    assert.equal(started.ok, true)
    const stateNow = await state(spellEnv)
    assert.equal(stateNow.pendingWord, 'abandon')
    assert.equal(loadLedger(spellDir).pendingMode, 'meaning', `round ${round + 1} is still meaning recall`)
    const meaningContext = spellEnv.contexts.find((definition) => definition.name === 'vocab-review-queue').text()
    assert.match(meaningContext, /MODE: meaning/u)
    assert.match(meaningContext, new RegExp(`例: ${spellExample.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'))
  }
}
spellEnv = prepareDue(spellDir)
assert.equal((await post(spellEnv, 'start')).ok, true)
assert.equal(loadLedger(spellDir).pendingMode, 'spelling', 'after 3 consecutive correct answers the word is asked in spelling mode')
const spellState = await state(spellEnv)
assert.equal(spellState.spellingReady, 1)
assert.equal(spellState.spellingAfterCorrect, 3)
const spellingContext = spellEnv.contexts.find((definition) => definition.name === 'vocab-review-queue').text()
assert.match(spellingContext, /MODE: spelling/u)
assert.match(spellingContext, /QUESTION_LINE:\nQ: \[拼写\] 放弃/u)
assert.doesNotMatch(spellingContext, /QUESTION_LINE:[\s\S]*例:/u, 'a spelling question never prints an English example')
assert.doesNotMatch(spellingContext, new RegExp(spellExample.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
// Spelling is verified by the plugin; a bare model ✅ with no fresh answer is
// not enough to advance the word.
fire(spellEnv, answerText('✅ abandon = 放弃'))
await settle()
let unverifiedSpell = loadLedger(spellDir)
assert.equal(unverifiedSpell.words.abandon.correct, 3, 'a spelling grade without a fresh typed answer is ignored')
assert.equal(unverifiedSpell.words.abandon.spellingCorrect || 0, 0)
assert.equal(unverifiedSpell.pendingWord, 'abandon')
assert.equal(unverifiedSpell.pendingMode, 'spelling')
// Case and final punctuation are free; the plugin accepts the exact spelling.
fireUser(spellEnv, 'Abandon.')
fire(spellEnv, answerText('✅ abandon = 放弃'))
await settle()
let spellLedger = loadLedger(spellDir)
assert.equal(spellLedger.words.abandon.spellingCorrect, 1)
assert.equal(spellLedger.words.abandon.correct, 4)
assert.equal(spellLedger.words.abandon.streak, 4)
assert.equal(spellLedger.words.abandon.tier, 'ok')
assert.equal(spellLedger.dailyCounters.spelling, 1)
assert.equal(spellLedger.pendingMode, null)
// A misspelling is a mistake even when the model wrongly says ✅.
spellEnv = prepareDue(spellDir)
assert.equal((await post(spellEnv, 'start')).ok, true)
assert.equal(loadLedger(spellDir).pendingMode, 'spelling')
assert.match(spellEnv.contexts.find((definition) => definition.name === 'vocab-review-queue').text(), /Q: \[拼写\] 放弃/u)
fireUser(spellEnv, 'abandn')
fire(spellEnv, answerText('✅ abandon = 放弃'))
await settle()
spellLedger = loadLedger(spellDir)
assert.equal(spellLedger.words.abandon.spellingWrong, 1, 'the misspelling is recorded as a spelling error')
assert.equal(spellLedger.words.abandon.errors, 1, 'the model ✅ is overridden by the spelling check')
assert.equal(spellLedger.words.abandon.tier, 'wrong')
assert.equal(spellLedger.words.abandon.correct, 4, 'a failed spelling does not add a correct answer')
assert.equal(spellLedger.lastConflict && spellLedger.lastConflict.mode, 'spelling')
assert.equal(spellLedger.lastConflict && spellLedger.lastConflict.expected, 'abandon')
assert.equal(spellLedger.dailyCounters.errors, 1)
// Leaving the correct track drops the word back to meaning recall.
spellEnv = prepareDue(spellDir)
assert.equal((await post(spellEnv, 'start')).ok, true)
assert.equal(loadLedger(spellDir).pendingMode, 'meaning', 'a misspelled word returns to meaning recall until it earns the spelling stage again')
const backContext = spellEnv.contexts.find((definition) => definition.name === 'vocab-review-queue').text()
assert.match(backContext, /QUESTION_LINE:\nQ: abandon\n例:/u)
console.log('PASS spelling: 3 consecutive ✅ -> Q: [拼写] 中文; exact spelling accepted, misspelling vetoed and back to meaning recall')

// ── 57. Only the pending word is graded; stale/control grades are ignored ─
const pendingGuardDir = join(root, 'grade-guard')
const pendingGuardEnv = freshEnv(pendingGuardDir, { queueSize: 2, maxRepsPerDay: 0, wrongPassPerDay: false })
await pendingGuardEnv.tools.get('vocab_import').execute({ words: 'alpha, beta' }, { agent: pendingGuardEnv.agent })
fireUser(pendingGuardEnv, '放弃')
// A grade for a word that is NOT currently pending must not score it.
fire(pendingGuardEnv, answerText('✅ beta = 好处'))
await settle()
let pendingGuardLedger = loadLedger(pendingGuardDir)
assert.equal(pendingGuardLedger.words.beta.correct, 0, 'a non-pending word cannot be graded')
assert.equal(pendingGuardLedger.words.beta.lastResultAt, null)
assert.equal(pendingGuardLedger.pendingWord, 'alpha', 'the pending question is unchanged')
assert.equal(pendingGuardLedger.dailyCounters.total, 1)
// The real grade for the pending word still works with the fresh answer.
fire(pendingGuardEnv, answerText('✅ alpha = 放弃'))
await settle()
pendingGuardLedger = loadLedger(pendingGuardDir)
assert.equal(pendingGuardLedger.words.alpha.correct, 1)
assert.equal(pendingGuardLedger.pendingWord, 'beta')
await new Promise((resolve) => setTimeout(resolve, 1_600))
// A late duplicate grade for alpha, long after the 1.5s guard, changes nothing.
fire(pendingGuardEnv, answerText('✅ alpha = 放弃'))
await settle()
pendingGuardLedger = loadLedger(pendingGuardDir)
assert.equal(pendingGuardLedger.words.alpha.correct, 1, 'a late duplicate grade cannot advance alpha twice')
assert.equal(pendingGuardLedger.dailyCounters.total, 2, 'no extra question was counted')
assert.equal(pendingGuardLedger.pendingWord, 'beta')
console.log('PASS grading: only the pending word can be graded; a non-pending or late duplicate line is ignored')

// ── 58. A re-asked word cannot be graded from the previous answer ───────
const staleDir = join(root, 'stale-grade')
const staleEnv = freshEnv(staleDir, { queueSize: 2, maxRepsPerDay: 0, wrongPassPerDay: true })
await staleEnv.tools.get('vocab_import').execute({ words: 'alpha' }, { agent: staleEnv.agent })
fireUser(staleEnv, 'x')
fire(staleEnv, answerText('❌ alpha = 放弃'))
await settle()
let staleLedger = loadLedger(staleDir)
assert.equal(staleLedger.words.alpha.errors, 1)
assert.equal(staleLedger.pendingWord, 'alpha', 'the daily wrong pass re-asks alpha immediately')
assert.equal(staleLedger.dailyCounters.total, 2)
await new Promise((resolve) => setTimeout(resolve, 1_600))
// No new user answer: this is a late grade for the previous ask, not an answer.
fire(staleEnv, answerText('✅ alpha = 放弃'))
await settle()
staleLedger = loadLedger(staleDir)
assert.equal(staleLedger.words.alpha.correct, 0, 'the previous answer cannot be reused for the re-asked word')
assert.equal(staleLedger.words.alpha.errors, 1)
assert.equal(staleLedger.dailyCounters.total, 2)
assert.equal(staleLedger.pendingWord, 'alpha')
// A control phrase is a fresh message too, but it is not an answer.
fireUser(staleEnv, '继续复习')
fire(staleEnv, answerText('✅ alpha = 放弃'))
await settle()
staleLedger = loadLedger(staleDir)
assert.equal(staleLedger.words.alpha.correct, 0, 'a control phrase cannot be graded as an answer')
assert.equal(staleLedger.dailyCounters.total, 2)
assert.equal(staleLedger.pendingWord, 'alpha')
console.log('PASS grading: after a re-ask, the previous answer and control phrases are not graded')

// ── 59. Stop → Start resumes a review word without double-counting ─────
const resumeReviewDir = join(root, 'resume-review')
const resumeReviewCfg = { maxRepsPerDay: 0, wrongPassPerDay: false }
const resumeReviewSeed = freshEnv(resumeReviewDir, resumeReviewCfg)
await resumeReviewSeed.tools.get('vocab_import').execute({ words: 'alpha' }, { agent: resumeReviewSeed.agent })
fireUser(resumeReviewSeed, '放弃')
fire(resumeReviewSeed, answerText('✅ alpha = 放弃'))
await settle()
let resumeReviewLedger = loadLedger(resumeReviewDir)
resumeReviewLedger.words.alpha.dueAt = Date.now() - 1_000
resumeReviewLedger.words.alpha.lastResultAt = Date.now() - 5_000
resumeReviewLedger.queue = []
resumeReviewLedger.pendingWord = null
resumeReviewLedger.pendingCounted = false
resumeReviewLedger.loop = 'stopped'
writeFileSync(join(resumeReviewDir, 'ledger.json'), JSON.stringify(resumeReviewLedger))
const resumeReviewEnv = freshEnv(resumeReviewDir, resumeReviewCfg)
assert.equal((await post(resumeReviewEnv, 'start')).ok, true)
let resumeReviewState = await state(resumeReviewEnv)
assert.equal(resumeReviewState.pendingWord, 'alpha', 'the review word is now pending')
const resumeCount = resumeReviewState.counters.total
assert.equal(resumeCount, 2, 'one new-word question plus one review question')
await post(resumeReviewEnv, 'stop')
assert.equal((await post(resumeReviewEnv, 'start')).ok, true)
resumeReviewState = await state(resumeReviewEnv)
assert.equal(resumeReviewState.pendingWord, 'alpha')
assert.equal(resumeReviewState.counters.total, resumeCount, 'resuming a review word must not count it twice')
assert.equal(loadLedger(resumeReviewDir).words.alpha.correct, 1)
console.log('PASS resume: Stop → Start keeps a pending review question without double-counting')

// ── 60. A wrong word that had today's pass waits for tomorrow's next one ─
const parkedDir = join(root, 'wrong-pass-parked')
const parkedEnv = freshEnv(parkedDir, { queueSize: 2, maxRepsPerDay: 0, wrongPassPerDay: true })
await parkedEnv.tools.get('vocab_import').execute({ words: 'alpha' }, { agent: parkedEnv.agent })
fireUser(parkedEnv, 'x')
fire(parkedEnv, answerText('❌ alpha = 放弃'))
await settle()
let parkedLedger = loadLedger(parkedDir)
assert.equal(parkedLedger.pendingWord, 'alpha', 'the wrong pass re-asks the failed word')
assert.equal(parkedLedger.dailyCounters.total, 2)
await new Promise((resolve) => setTimeout(resolve, 1_600))
fireUser(parkedEnv, 'y')
fire(parkedEnv, answerText('❌ alpha = 放弃'))
await settle()
parkedLedger = loadLedger(parkedDir)
assert.equal(parkedLedger.words.alpha.errors, 2)
assert.equal(parkedLedger.words.alpha.tier, 'wrong')
assert.ok(parkedLedger.words.alpha.dueAt > Date.now() + 5 * 60 * 60_000, 'after its one daily pass the word is parked for tomorrow, not a 5-minute retry')
assert.equal(parkedLedger.pendingWord, null, 'the scheduler does not keep a retry it refuses to serve')
const parkedState = await state(parkedEnv)
assert.equal(parkedState.dueNow, 0, 'the panel no longer shows a due word that Start cannot ask')
assert.equal(parkedState.loop, 'idle')
assert.equal(parkedState.idleReason.kind, 'no-due')
console.log('PASS wrong pass: a word already asked today parks until tomorrow, so due count and Start agree')

// ── 61. Weekly pending survives restart; timeout waits for next week ───
const weeklyFixDir = join(root, 'weekly-fix')
const weeklyFixSeed = freshEnv(weeklyFixDir, { weeklyFromHour: 0, weeklyToHour: 24 })
await weeklyFixSeed.tools.get('vocab_import').execute({ words: 'alpha, beta' }, { agent: weeklyFixSeed.agent })
const weeklyFixLedger = loadLedger(weeklyFixDir)
weeklyFixLedger.weekly.lastAt = Date.now() - 8 * 86400_000
weeklyFixLedger.loop = 'stopped'
writeFileSync(join(weeklyFixDir, 'ledger.json'), JSON.stringify(weeklyFixLedger))
const weeklyFixEnv = freshEnv(weeklyFixDir, { weeklyFromHour: 0, weeklyToHour: 24 })
weeklyFixEnv.timerCallbacks[2]()
await settle()
assert.equal(weeklyFixEnv.prompts.length, 1, 'the weekly timer asks once')
let weeklyFixAfter = loadLedger(weeklyFixDir)
assert.ok(weeklyFixAfter.weekly.pendingAt, 'the request is marked pending')
const weeklyFixEnv2 = freshEnv(weeklyFixDir, { weeklyFromHour: 0, weeklyToHour: 24 })
assert.equal((await state(weeklyFixEnv2)).weekly.pending, true, 'a pending weekly request survives a restart')
assert.equal(weeklyFixEnv2.prompts.length, 0, 'loading the ledger does not immediately re-ask')
// Simulate the 15-minute timeout without waiting 15 minutes.
weeklyFixAfter = loadLedger(weeklyFixDir)
weeklyFixAfter.weekly.pendingAt = Date.now() - 16 * 60_000
writeFileSync(join(weeklyFixDir, 'ledger.json'), JSON.stringify(weeklyFixAfter))
const weeklyFixEnv3 = freshEnv(weeklyFixDir, { weeklyFromHour: 0, weeklyToHour: 24 })
const weeklyPromptsBefore = weeklyFixEnv3.prompts.length
weeklyFixEnv3.timerCallbacks[2]()
await settle()
assert.equal(weeklyFixEnv3.prompts.length, weeklyPromptsBefore, 'a 15-minute timeout must not trigger an immediate retry')
weeklyFixAfter = loadLedger(weeklyFixDir)
assert.equal(weeklyFixAfter.weekly.pendingAt, null, 'the timed-out pending state is cleared')
assert.ok(weeklyFixAfter.weekly.lastAttemptAt > Date.now() - 5_000, 'the attempt time is recorded')
assert.equal((await state(weeklyFixEnv3)).weekly.pending, false)
assert.equal((await state(weeklyFixEnv3)).weekly.due, false, 'after a failed attempt the next automatic try waits for next week')
console.log('PASS weekly retry: pending survives restart; a timeout waits for next week instead of retrying every minute')

// ── 62. Re-importing only known words does not stop/replace the queue ────
const existingOnlyDir = join(root, 'existing-only')
const existingOnlyCfg = { dailyNewLimit: 1, maxRepsPerDay: 0, wrongPassPerDay: false }
const existingOnlyEnv = freshEnv(existingOnlyDir, existingOnlyCfg)
await existingOnlyEnv.tools.get('vocab_import').execute({ words: 'alpha' }, { agent: existingOnlyEnv.agent })
await post(existingOnlyEnv, 'stop')
const existingOnlyBefore = loadLedger(existingOnlyDir)
assert.deepEqual(existingOnlyBefore.queue, ['alpha'])
assert.equal(existingOnlyBefore.pendingWord, 'alpha')
const existingOnlyImport = await existingOnlyEnv.tools.get('vocab_import').execute(
  { words: 'alpha' },
  { agent: existingOnlyEnv.agent },
)
assert.equal(existingOnlyImport.ok, true)
assert.equal(existingOnlyImport.noNew, true, 'no new words were added')
assert.equal(existingOnlyImport.blocked, false, 'a known-word re-import is not a daily-quota stop')
assert.match(existingOnlyImport.message, /already in the library/u)
const existingOnlyAfter = loadLedger(existingOnlyDir)
assert.deepEqual(existingOnlyAfter.queue, ['alpha'], 'the current queue is kept')
assert.equal(existingOnlyAfter.pendingWord, 'alpha', 'the pending question is kept')
assert.equal(existingOnlyAfter.loop, 'stopped', 're-importing a known word does not start/stop the loop')
assert.equal(existingOnlyAfter.dailyCounters.new, 1, 'no new-word quota was consumed')
console.log('PASS import: re-importing known words does not block on quota or clear the current queue')

// ── 63. First import after midnight rolls the daily counters over ────────
const midnightImportDir = join(root, 'midnight-import')
mkdirSync(midnightImportDir, { recursive: true })
writeFileSync(
  join(midnightImportDir, 'ledger.json'),
  JSON.stringify({
    version: 2,
    plugin: 'dsh-vocab-review',
    updatedAt: 0,
    loop: 'stopped',
    queue: [],
    words: {},
    dailyCounters: { date: '2000-01-01', new: 1, review: 0, total: 1, minutes: 0, errors: 0, fuzzy: 0 },
  }),
)
const midnightEnv = freshEnv(midnightImportDir, { dailyNewLimit: 1 })
const midnightImport = await midnightEnv.tools.get('vocab_import').execute(
  { words: 'alpha' },
  { agent: midnightEnv.agent },
)
assert.equal(midnightImport.ok, true)
assert.equal(midnightImport.blocked, false, 'yesterday\'s used quota must not block today\'s import')
assert.deepEqual(midnightImport.queue, ['alpha'])
const midnightLedger = loadLedger(midnightImportDir)
assert.equal(midnightLedger.dailyCounters.date, today(), 'the day rolls over before the quota is computed')
assert.equal(midnightLedger.dailyCounters.new, 1)
assert.equal(midnightLedger.pendingWord, 'alpha')
console.log('PASS import: a first-of-day import rolls the daily counters before applying the new-word quota')

rmSync(root, { recursive: true, force: true })
console.log('\nALL CHECKS PASSED')
