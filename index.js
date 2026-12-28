/**
 * dsh-vocab-review — Host half.
 *
 * The plugin owns the whole loop: it maintains the queue, issues each next
 * question by itself (never by counting timer ticks), records the committed
 * answer line, applies the spaced-repetition ladder, enforces the daily quota,
 * and fires at most N reminders per day. The model only asks the first word of
 * the injected QUEUE.
 *
 * Files (all under <dataDir>, default <DSH_HOME>/vocab-review):
 * - ledger.json   durable words, queue, loop state, dailyCounters
 * - settings.json editable limits + reminder bookkeeping
 *
 * Loop states: `idle` (no session to run), `running`, `stopped`.
 * Stop is loop-level: it issues no further question and never calls agent.cancel
 * or injects a fake transcript message. The queue is kept for resume.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { QqClient } from './qq/client.js'
import { createQqBridge } from './qq/bridge.js'

const PLUGIN = 'dsh-vocab-review'
const API_PREFIX = '/api/dsh-vocab-review'
const REMINDER_TICK_MS = 60_000
const REMINDER_MIN_GAP_MS = 3 * 60 * 60_000
// Bumping this makes a ledger from a newer plugin schema be set aside instead
// of being silently read with the wrong assumptions.
const SCHEMA_VERSION = 2

const DEFAULTS = {
  // Words held in the queue at once. `autoContinue` keeps the loop alive after
  // the queue drains, so this is a batch size, not a session length.
  queueSize: 5,
  autoContinue: true,
  // How many of the most error-prone DUE reviews are pulled to the front of a
  // queue. This orders already-due words; it never pulls a word forward before
  // its dueAt (that would break the spacing the ladder just earned).
  wrongInject: 2,
  // A wrong answer comes back after this fixed retry gap, never on a ladder
  // rung: a mistake is a re-learning step, not progress.
  retryDelayMinutes: 5,
  // New words mixed into every batch. Without this, a backlog of due reviews
  // refills the queue over and over and the user keeps seeing the same handful
  // of words while hundreds of imported words wait forever. 0 = old behaviour
  // (reviews first, new words only when no review is due).
  newWordsPerBatch: 2,
  // Order of the daily new-word phase: 'frequency' asks exam high-frequency
  // words first (model :high hints, then the heuristic), 'import' keeps the
  // import/creation order. The weekly FOCUS priority always comes first.
  newWordOrder: 'frequency',
  // A word is not asked more than this many times in one day; after that its
  // next review is deferred to the next morning. 0 = unlimited.
  maxRepsPerDay: 3,
  // After this many consecutive ✅ answers a word moves from meaning recall to
  // spelling production: the plugin shows the Chinese meaning and the user types
  // the English word. 0 disables the spelling stage.
  spellingAfterCorrect: 3,
  // How many unique example sentences are kept per word. Examples are unique
  // across the whole library, so one sentence never teaches two words.
  maxExamplesPerWord: 3,
  // The plugin re-checks a model `✅` against the meaning it stored last time,
  // but only when the user's typed answer is actually visible as a short reply.
  // A mismatch is scheduled as wrong: the model alone must not decide that a
  // different meaning is an acceptable answer.
  verifyAnswers: true,
  // What to do when the model says ✅ but the gloss comparison says the answer is
  // a different meaning: 'fuzzy' records half-known and learns the wording (a
  // synonym such as 雇佣/雇用 is not a mistake), 'wrong' keeps the old strict veto.
  vetoMode: 'fuzzy',
  // A plain article image yields many candidates; cap how many words one
  // article import may add (basic everyday words are filtered out entirely).
  articleMaxWords: 20,
  // A worksheet image may also contain exam high-frequency words that are not
  // underlined; keep them when the model reports them as `extra`.
  includeHighFreq: true,
  // Which exam's high-frequency words an article import should target:
  // gaokao | cet4 | cet6 | kaoyan | any.
  examLevel: 'cet4',
  // The gap a ✅ earns when the word sits on rung N, i.e. after N successful
  // steps: 10m (consolidate a relearned word) → 1d → 3d → 7d → 14d → 30d.
  // Consecutive correct answers keep doubling the gap — that is the "连续答对
  // 逐渐降低复习频率" track.
  ladderMinutes: [10, 1440, 4320, 10080, 20160, 43200],
  // The doubtful (🤔) track has its own, shorter ladder: a word you only half
  // knew comes back in minutes/hours instead of days, and consecutive doubtful
  // answers climb this ladder.
  fuzzyLadderMinutes: [10, 240, 1440, 4320],
  // Proactive QQ push: when review words are due and nobody is studying, push
  // the first question to the QQ chat that last talked to the bot.
  // Wrong words get their own daily pass (v2.7.0): after the day's new words,
  // the plugin walks the wrong pool once, then the spaced reviews.
  wrongPassPerDay: true,
  qqDuePush: true,
  qqDuePushCooldownMinutes: 60,
  qqDuePushMaxPerDay: 3,
  qqDuePushFromHour: 8,
  qqDuePushToHour: 22,
  // Weekly coaching (v2.5.0): once a week the model reviews the week, evaluates
  // the level, and plans which new words to prioritise and which wrong words to
  // drill more often. The plugin computes the digest, the model only chooses.
  weeklyReview: true,
  weeklyFromHour: 9,
  weeklyToHour: 21,
  weeklyPrompt: '每周复盘',
  weeklyFocusWords: 20,
  weeklyImportantWords: 10,
  priorityDays: 7,
  importantDays: 8,
  // An "important" weak word comes back sooner: its interval is multiplied by
  // this factor while the weekly plan marks it.
  importantIntervalFactor: 0.6,
  highMultiplier: 0.7,
  lowMultiplier: 1.6,
  maxRecentErrors: 5,
  startPrompt: '开始词汇复习',
  continuePrompt: '继续复习',
  dataDir: '',
  // Daily quota defaults; 0 means unlimited. New words have their own quota and
  // reviews are unlimited: reviews must never eat into the new-word budget, and
  // they are not capped at all (they are scheduled by their own track).
  dailyNewLimit: 20,
  dailyTotalLimit: 0,
  dailyMinutesLimit: 0,
  reminderMaxPerDay: 1,
  // QQ channel (dsh-qq-bot): 'auto' delivers on QQ when the selected
  // conversation is the QQ-bound session; 'qq' forces it; 'session' never does.
  channel: 'auto',
  qqStatePath: '',
  // Built-in QQ bot (QQ 开放平台) endpoint; credentials live in settings.json.
  qqApiBase: 'https://api.sgroup.qq.com',
}

const SETTINGS_KEYS = ['dailyNewLimit', 'dailyTotalLimit', 'dailyMinutesLimit', 'reminderMaxPerDay']

/** Base forms that are unambiguously high frequency in everyday English. */
const HIGH_FREQUENCY = new Set((
  'a an the and or but if then than that this these those i you he she it we they me him her us them ' +
  'my your his its our their mine yours ours theirs be am is are was were been being have has had do does did ' +
  'done go goes went gone come comes came get gets got give gives gave take takes took make makes made know knows ' +
  'knew think thinks thought see sees saw look looks looked want wants wanted need needs needed use uses used ' +
  'find finds found tell tells told ask asks asked work works worked seem seems seemed feel feels felt try tries ' +
  'tried leave leaves left call calls called keep keeps kept let lets begin begins began help helps helped talk ' +
  'talks talked turn turns turned start starts started show shows showed hear hears heard play plays played run ' +
  'runs ran move moves moved live lives lived believe believes believed hold holds held bring brings brought ' +
  'happen happens happened write writes wrote provide provides provided sit sits sat stand stands stood lose ' +
  'loses lost pay pays paid meet meets met include includes included continue continues continued set sets learn ' +
  'learns learned change changes changed lead leads led understand understands understood watch watches watched ' +
  'follow follows followed stop stops stopped create creates created speak speaks spoke read reads eat eats ate ' +
  'drink drinks drank sleep sleeps slept walk walks walked open opens opened close closes closed add adds added ' +
  'spend spends spent grow grows grew win wins won offer offers offered remember remembers remembered love loves ' +
  'loved consider considers considered appear appears appeared buy buys bought wait waits waited serve serves ' +
  'served die dies died send sends sent expect expects expected build builds built stay stays stayed fall falls ' +
  'fell cut cuts reach reaches reached kill kills killed remain remains remained suggest suggests suggested ' +
  'raise raises raised pass passes passed sell sells sold require requires required report reports reported ' +
  'decide decides decided pull pulls pulled carry carries carried break breaks broke receive receives received ' +
  'agree agrees agreed support supports supported hit hits produce produces produced eat eats road sky tree ' +
  'book books word words study studies student students teacher school class learn learning question answer ' +
  'morning night day days week month year time people person man woman child water food house home city country ' +
  'world life hand eye eyes head face place point fact case way thing things part number group problem right ' +
  'apple banana orange bread milk coffee tea rice meat fish bird dog cat horse car bus train plane phone computer ' +
  'music film game sport hospital doctor office family friend mother father brother sister son daughter baby ' +
  'summer winter spring autumn weather rain snow sun moon star sea river mountain street room door table chair ' +
  'good bad big small long short high low new old young early late large little own same different important ' +
  'possible likely clear sure easy hard true false free full best better worse well much many more most less ' +
  'least very really quite too also just only even still already again always never often sometimes usually ' +
  'because so however although while before after during between through about above below under over into out ' +
  'up down off on in at by for with without from to of as like than then there here where when why how what ' +
  'who which whose whom not no yes can could will would shall should may might must'
).split(/\s+/))

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function clampNum(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Per-word ease factor (SM-2 style): 0.7 = slower, 1.5 = faster. */
function clampEase(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  return Math.min(1.5, Math.max(0.7, Math.round(n * 100) / 100))
}

/** Which review track a word is on. Older ledgers only stored timestamps. */
function inferTier(value) {
  if (value && (value.tier === 'ok' || value.tier === 'fuzzy' || value.tier === 'wrong')) return value.tier
  if (!value || !Number.isFinite(value.lastResultAt)) return 'new'
  if (value.lastErrorAt === value.lastResultAt) return 'wrong'
  if (value.lastFuzzyAt === value.lastResultAt) return 'fuzzy'
  return 'ok'
}

/** The v2.2 default ladder. Configs still carrying it are treated as "not customised". */
const LEGACY_DEFAULT_LADDER = [30, 180, 720, 2880, 10080, 43200]

function sameLadder(value) {
  if (!Array.isArray(value) || value.length !== LEGACY_DEFAULT_LADDER.length) return false
  return value.every((n, index) => Number(n) === LEGACY_DEFAULT_LADDER[index])
}

function resolveConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const ladder = Array.isArray(raw.ladderMinutes)
    ? raw.ladderMinutes.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : []
  // v2.3.0: a config that still holds the old default is upgraded silently —
  // the old spacing is the reported bug, not a choice a user made.
  const ladderMinutes = ladder.length > 0 && !sameLadder(ladder) ? ladder : DEFAULTS.ladderMinutes.slice()
  const dshHome = process.env.DSH_HOME || process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh')
  return {
    queueSize: clampInt(raw.queueSize, 1, 20, DEFAULTS.queueSize),
    autoContinue: raw.autoContinue === false ? false : DEFAULTS.autoContinue,
    wrongInject: clampInt(raw.wrongInject, 0, 10, DEFAULTS.wrongInject),
    retryDelayMinutes: clampNum(raw.retryDelayMinutes, 0.1, 1440, DEFAULTS.retryDelayMinutes),
    newWordsPerBatch: clampInt(raw.newWordsPerBatch, 0, 20, DEFAULTS.newWordsPerBatch),
    newWordOrder: raw.newWordOrder === 'import' ? 'import' : DEFAULTS.newWordOrder,
    maxRepsPerDay: clampInt(raw.maxRepsPerDay, 0, 20, DEFAULTS.maxRepsPerDay),
    spellingAfterCorrect: clampInt(raw.spellingAfterCorrect, 0, 20, DEFAULTS.spellingAfterCorrect),
    maxExamplesPerWord: clampInt(raw.maxExamplesPerWord, 1, 10, DEFAULTS.maxExamplesPerWord),
    verifyAnswers: raw.verifyAnswers === false ? false : DEFAULTS.verifyAnswers,
    vetoMode: raw.vetoMode === 'wrong' ? 'wrong' : DEFAULTS.vetoMode,
    articleMaxWords: clampInt(raw.articleMaxWords, 1, 100, DEFAULTS.articleMaxWords),
    includeHighFreq: raw.includeHighFreq === false ? false : DEFAULTS.includeHighFreq,
    examLevel: normalizeExamLevel(raw.examLevel, DEFAULTS.examLevel),
    ladderMinutes,
    fuzzyLadderMinutes: (() => {
      const list = Array.isArray(raw.fuzzyLadderMinutes)
        ? raw.fuzzyLadderMinutes.map(Number).filter((n) => Number.isFinite(n) && n > 0)
        : []
      return list.length > 0 ? list : DEFAULTS.fuzzyLadderMinutes.slice()
    })(),
    qqDuePush: raw.qqDuePush === false ? false : DEFAULTS.qqDuePush,
    wrongPassPerDay: raw.wrongPassPerDay === false ? false : DEFAULTS.wrongPassPerDay,
    qqDuePushCooldownMinutes: clampNum(raw.qqDuePushCooldownMinutes, 5, 1440, DEFAULTS.qqDuePushCooldownMinutes),
    qqDuePushMaxPerDay: clampInt(raw.qqDuePushMaxPerDay, 0, 20, DEFAULTS.qqDuePushMaxPerDay),
    qqDuePushFromHour: clampInt(raw.qqDuePushFromHour, 0, 23, DEFAULTS.qqDuePushFromHour),
    qqDuePushToHour: clampInt(raw.qqDuePushToHour, 0, 24, DEFAULTS.qqDuePushToHour),
    weeklyReview: raw.weeklyReview === false ? false : DEFAULTS.weeklyReview,
    weeklyFromHour: clampInt(raw.weeklyFromHour, 0, 23, DEFAULTS.weeklyFromHour),
    weeklyToHour: clampInt(raw.weeklyToHour, 0, 24, DEFAULTS.weeklyToHour),
    weeklyPrompt: typeof raw.weeklyPrompt === 'string' && raw.weeklyPrompt.trim() ? raw.weeklyPrompt.trim() : DEFAULTS.weeklyPrompt,
    weeklyFocusWords: clampInt(raw.weeklyFocusWords, 1, 60, DEFAULTS.weeklyFocusWords),
    weeklyImportantWords: clampInt(raw.weeklyImportantWords, 1, 40, DEFAULTS.weeklyImportantWords),
    priorityDays: clampInt(raw.priorityDays, 1, 30, DEFAULTS.priorityDays),
    importantDays: clampInt(raw.importantDays, 1, 30, DEFAULTS.importantDays),
    importantIntervalFactor: clampNum(raw.importantIntervalFactor, 0.2, 1, DEFAULTS.importantIntervalFactor),
    highMultiplier: clampNum(raw.highMultiplier, 0.1, 3, DEFAULTS.highMultiplier),
    lowMultiplier: clampNum(raw.lowMultiplier, 0.5, 5, DEFAULTS.lowMultiplier),
    maxRecentErrors: clampInt(raw.maxRecentErrors, 1, 20, DEFAULTS.maxRecentErrors),
    startPrompt: typeof raw.startPrompt === 'string' && raw.startPrompt.trim() ? raw.startPrompt.trim() : DEFAULTS.startPrompt,
    continuePrompt: typeof raw.continuePrompt === 'string' && raw.continuePrompt.trim() ? raw.continuePrompt.trim() : DEFAULTS.continuePrompt,
    dataDir: typeof raw.dataDir === 'string' && raw.dataDir.trim() ? raw.dataDir.trim() : join(dshHome, 'vocab-review'),
    dailyNewLimit: clampInt(raw.dailyNewLimit, 0, 10_000, DEFAULTS.dailyNewLimit),
    dailyTotalLimit: clampInt(raw.dailyTotalLimit, 0, 10_000, DEFAULTS.dailyTotalLimit),
    dailyMinutesLimit: clampInt(raw.dailyMinutesLimit, 0, 24 * 60, DEFAULTS.dailyMinutesLimit),
    reminderMaxPerDay: clampInt(raw.reminderMaxPerDay, 0, 10, DEFAULTS.reminderMaxPerDay),
    channel: raw.channel === 'qq' || raw.channel === 'session' ? raw.channel : DEFAULTS.channel,
    qqStatePath: typeof raw.qqStatePath === 'string' && raw.qqStatePath.trim()
      ? raw.qqStatePath.trim()
      : join(dshHome, 'integrations', 'dsh-qq-bot', 'state.json'),
    qqApiBase: typeof raw.qqApiBase === 'string' && raw.qqApiBase.trim()
      ? raw.qqApiBase.trim()
      : DEFAULTS.qqApiBase,
  }
}

function normalizeWord(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/^[\s\d.)、•*\-–—]+/, '')
    .replace(/^[«"'“”‘’(（]+/, '')
    .replace(/[»"'“”‘’()）.。,，;；:：!！?？]+$/, '')
    .trim()
    .toLowerCase()
}

// ── Example sentences ─────────────────────────────────────────────────────
// A word can carry up to maxExamplesPerWord unique sentences. "Unique" is
// library-wide: if the same sentence would be attached to a second word, the
// second one is rejected so the model writes a fresh sentence instead. That is
// the "重复就造新句子" rule, enforced by the plugin rather than trusted to the
// model.
const EXAMPLE_MAX_CHARS = 400

function cleanExampleText(raw) {
  let text = String(raw === undefined || raw === null ? '' : raw).replace(/\s+/gu, ' ').trim()
  text = text.replace(/^["“”'‘’]+|["“”'‘’]+$/gu, '').trim()
  text = text.replace(/^(?:例|例句|example|sentence)\s*[:：]\s*/iu, '').trim()
  if (text.length < 4 || text.length > EXAMPLE_MAX_CHARS) return ''
  return text
}

/** Comparison key: case, spacing and sentence-final punctuation do not matter. */
function exampleKey(raw) {
  return cleanExampleText(raw)
    .toLowerCase()
    .replace(/[’‘]/gu, "'")
    .replace(/\s+/gu, ' ')
    .replace(/[.!?。！？…]+$/u, '')
    .trim()
}

/** Does one token look like the base word or a regular inflection of it? */
function tokenIsWordForm(token, word) {
  let value = String(token || '').toLowerCase().replace(/[’‘]/gu, "'")
  value = value.replace(/['’]s$/iu, '')
  if (value === word) return true
  if (word.length < 3) return false
  const forms = new Set([
    `${word}s`, `${word}es`, `${word}ed`, `${word}ing`, `${word}d`,
    `${word}er`, `${word}est`, `${word}ly`,
  ])
  if (word.endsWith('e')) {
    const stem = word.slice(0, -1)
    forms.add(`${stem}ing`); forms.add(`${stem}ed`); forms.add(`${stem}er`); forms.add(`${stem}est`)
  }
  if (word.endsWith('y')) {
    const stem = word.slice(0, -1)
    forms.add(`${stem}ies`); forms.add(`${stem}ied`); forms.add(`${stem}ier`); forms.add(`${stem}iest`); forms.add(`${stem}ily`)
  }
  if (/[^aeiou][aeiou][^aeiouwxy]$/u.test(word)) {
    forms.add(`${word}${word.slice(-1)}ing`); forms.add(`${word}${word.slice(-1)}ed`)
  }
  return forms.has(value)
}

function sentenceHasWordForm(sentence, word) {
  const tokens = String(sentence || '').match(/[A-Za-z][A-Za-z'’-]*/gu) || []
  return tokens.some((token) => tokenIsWordForm(token, word))
}

/**
 * Parse the `examples` tool argument. Accepts a JSON object/array or compact
 * "word: sentence" lines, so a model that serialises it as a string still works.
 * Returns Map<normalized word, string[]>.
 */
function parseExamplesInput(value) {
  const result = new Map()
  const add = (wordRaw, sentenceRaw) => {
    const word = normalizeWord(String(wordRaw === undefined || wordRaw === null ? '' : wordRaw))
    if (!/^[a-z][a-z'-]*$/u.test(word) || word.length > 40) return
    const items = Array.isArray(sentenceRaw) ? sentenceRaw : [sentenceRaw]
    for (const item of items) {
      const text = cleanExampleText(typeof item === 'string' ? item : item && (item.text || item.sentence))
      if (!text) continue
      const list = result.get(word) || []
      if (!list.some((existing) => exampleKey(existing) === exampleKey(text))) list.push(text)
      result.set(word, list)
    }
  }
  let data = value
  if (typeof data === 'string') {
    const raw = data.trim()
    if (!raw) return result
    try {
      data = JSON.parse(raw)
    } catch {
      for (const line of raw.split(/\r?\n/u)) {
        const match = /^\s*(?:[-*]\s*)?([A-Za-z][A-Za-z'’-]*)\s*(?:[:：=]|->|=>|—|–)\s*(.+)$/u.exec(line)
        if (match) add(match[1], match[2])
      }
      return result
    }
  }
  if (Array.isArray(data)) {
    for (const item of data) {
      if (item && typeof item === 'object') add(item.word, item.sentence || item.example || item.text || item.examples)
    }
    return result
  }
  if (data && typeof data === 'object') {
    for (const [word, sentences] of Object.entries(data)) add(word, sentences)
  }
  return result
}

/** Normalize a typed spelling answer: case, quotes and final punctuation are free. */
function normalizeSpellingAnswer(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/^\s*\[qq\]\s*/iu, '')
    .trim()
    .replace(/^[\s"'“”‘’(（\[]+/u, '')
    .replace(/[\s"'“”‘’).。!！?？,，;；:：\]】]+$/u, '')
    .replace(/[’‘]/gu, "'")
    .replace(/\s+/gu, ' ')
    .toLowerCase()
}

// ── Answer text comparison ────────────────────────────────────────────────
// Meanings arrive from the model as short Chinese (or English) glosses. They
// are compared loosely: case, spaces and punctuation are dropped, a gloss may
// list alternatives ("放弃；抛弃"), and a partial answer ("放弃吧") counts.
function squashText(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .toLowerCase()
    .replace(/\[qq\]/gi, ' ')
    .replace(/[\s\u3000，,。.、；;：:！!？?“”"'‘’《》()（）[\]【】<>~\-—_/\\|]+/gu, '')
}

function meaningTokens(meaning) {
  return String(meaning === undefined || meaning === null ? '' : meaning)
    .split(/[\s\u3000,，、；;：:/|（）()【】[\]《》]+/u)
    .map((token) => squashText(token))
    .filter((token) => token.length >= 2)
}

/** The user hedged ("好像…", "不确定"), which means "recognised, not solid". */
const UNCERTAIN_ANSWER = /(不确定|不清楚|拿不准|记不清|记不太清|记不稳|有点模糊|模糊|好像|似乎|大概是|可能是|猜的|蒙的|maybe|not\s*sure|unsure|guess)/i
/** The user openly did not know: the model must not grade this as correct. */
const NOT_ANSWERED = /^(?:忘了|忘记了|忘了怎么说|不知道|不会|想不起来|不记得|没记住|no\s*idea|don'?t\s*know|idk)[\s!！。.]*$/i
/** Chat control phrases that are not answers to the pending word. */
const CONTROL_ANSWER = /^(?:开始|继续|停止|暂停|统计|状态|查看|导出|开始背单词|开始复习|继续复习|停止复习)[^\s]{0,12}$/i

// Short Chinese answers are often a different wording of the same gloss
// ("真的" for "真正的；真诚的"). Accept when every meaningful character of the
// answer already appears in the gloss; particles are ignored because they carry
// no meaning on their own.
const SHORT_ANSWER_IGNORE = new Set(['的', '地', '得', '了', '着', '儿', '吧', '呢', '啊', '是', '很', '个', '一'])

function shortAnswerSubset(answer, target) {
  if (answer.length > 4 || !/[\u4e00-\u9fff]/u.test(answer)) return false
  const chars = new Set([...target])
  for (const char of answer) {
    if (SHORT_ANSWER_IGNORE.has(char)) continue
    if (!chars.has(char)) return false
  }
  return true
}

// A short Chinese answer that shares a meaningful character with the gloss is
// very likely another wording of the same meaning ("雇佣" for "雇用", "隐藏" for
// "潜伏；潜藏"), not a different meaning. Grading it half-known lets the plugin
// learn the wording instead of scoring a forgotten word.
function sharesMeaningChar(answer, target) {
  if (answer.length < 2 || answer.length > 6) return false
  if (!/[\u4e00-\u9fff]/u.test(answer) || !/[\u4e00-\u9fff]/u.test(target)) return false
  const chars = new Set([...target].filter((char) => !SHORT_ANSWER_IGNORE.has(char)))
  for (const char of answer) {
    if (SHORT_ANSWER_IGNORE.has(char)) continue
    if (chars.has(char)) return true
  }
  return false
}

function splitWords(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\n,;，、]+/)
  const byWord = new Map()
  for (const item of list) {
    let text = String(item)
    let flag = ''
    const flagMatch = /[:=]\s*(high|normal|low|out|rare|skip|basic)\s*$/i.exec(text)
    if (flagMatch) {
      flag = flagMatch[1].toLowerCase()
      text = text.slice(0, flagMatch.index)
    }
    const word = normalizeWord(text)
    if (!/^[a-z][a-z'-]*$/.test(word) || word.length > 40) continue
    const freq = flag === 'high' || flag === 'normal' || flag === 'low' ? flag : ''
    const existing = byWord.get(word)
    if (existing) {
      // "words: alpha, gamma" plus "frequency: alpha:low, gamma:high" must keep
      // the hint even though the word appears twice.
      if (freq && !existing.freq) existing.freq = freq
      if (flag && !existing.flag) existing.flag = flag
      continue
    }
    byWord.set(word, { word, flag, freq })
  }
  return [...byWord.values()]
}

// Exam levels an article import can target. The model knows these word lists;
// the plugin uses the level in messages and as a scope filter for :out words.
const EXAM_LEVELS = {
  gaokao: '高考',
  cet4: 'CET-4',
  cet6: 'CET-6',
  kaoyan: '考研',
  any: '考试',
}

function normalizeExamLevel(raw, fallback) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return EXAM_LEVELS[value] ? value : fallback
}


function classifyFrequency(word, override) {
  if (override === 'high' || override === 'normal' || override === 'low') return override
  if (HIGH_FREQUENCY.has(word)) return 'high'
  if (word.length >= 9) return 'low'
  return 'normal'
}

function frequencyMultiplier(freq, cfg) {
  if (freq === 'high') return cfg.highMultiplier
  if (freq === 'low') return cfg.lowMultiplier
  return 1
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function todayKey(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function endOfToday() {
  const date = new Date()
  date.setHours(23, 59, 59, 999)
  return date.getTime()
}

// Optional services (workspace registry, jobs, subagents, terminals) are read
// with ctx.get() so this plugin still activates in profiles that mount only a
// subset of them.
// DSH 0.4 renamed the timer helper service to `std:timer` (ctx.get('std:timer'));
// older hosts provided it under the name `timer`. The plugin looks up whichever
// exists at call time, so it must not list `timer` as a hard dependency.
export const inject = ['tools', 'systemPrompt', 'webServer', 'sessionController', 'agents']

export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  const ledgerPath = join(cfg.dataDir, 'ledger.json')
  const settingsPath = join(cfg.dataDir, 'settings.json')
  const timerOf = () => {
    try {
      const std = typeof ctx.get === 'function' ? ctx.get('std:timer') : null
      if (std && typeof std.interval === 'function') return std
    } catch {
      /* the service may not be mounted */
    }
    return ctx.timer || null
  }
  // Bind a periodic/one-shot timer through the host helper when available and
  // fall back to the standard timer functions (always unref'ed).
  const scheduleInterval = (callback, ms) => {
    const helper = timerOf()
    if (helper && typeof helper.interval === 'function') return helper.interval(callback, ms)
    const handle = setInterval(callback, ms)
    handle.unref?.()
    return () => clearInterval(handle)
  }
  const scheduleTimeout = (callback, ms) => {
    const helper = timerOf()
    if (helper && typeof helper.timeout === 'function') return helper.timeout(callback, ms)
    const handle = setTimeout(callback, ms)
    handle.unref?.()
    return () => clearTimeout(handle)
  }

  let state = loadLedger()
  let settings = loadSettings()
  let continueToken = 0
  // Built-in QQ bot runtime ({ client, bridge }) when enabled in the panel.
  let qqBuiltin = null
  // Set immediately before the plugin sends a final grade to QQ. The built-in
  // bridge consumes this flag and drops the model's grade line, so the user gets
  // exactly one authoritative result (and a wrong answer gets its example).
  let qqGradeSentAt = 0
  // Set when the current prompt came from a QQ image: the import tools then only
  // store words instead of starting the review loop. Cleared by the next import.
  let qqImageImportUntil = 0
  // Cheap runtime diagnostics for the panel: no extra files, no logging deps.
  const diag = { lastSaveMs: 0, lastSaveAt: null, ledgerBytes: 0 }

  // ── Persistence ──────────────────────────────────────────────────────────
  function freshCounters() {
    return { date: todayKey(), new: 0, review: 0, total: 0, minutes: 0, errors: 0, fuzzy: 0, spelling: 0 }
  }

  function freshState() {
    return {
      version: 2,
      plugin: PLUGIN,
      updatedAt: Date.now(),
      loop: 'idle',
      idleReason: null,
      activeSessionId: null,
      queue: [],
      queueCreatedAt: null,
      pendingWord: null,
      pendingCounted: false,
      pendingMode: null,
      lastTickAt: null,
      dailyCounters: freshCounters(),
      history: [],
      lastImport: null,
      quota: null,
      reminderVersion: 0,
      reminderAt: null,
      reminderDueCount: 0,
      duePushAt: null,
      duePushCount: 0,
      duePushCountDate: '',
      focus: null,
      phase: 'new',
      freqTag: null,
      wrongPass: { date: '', asked: [] },
      weekly: {
        lastAt: null,
        pendingAt: null,
        pendingSessionId: '',
        lastAttemptAt: null,
        report: null,
        reports: [],
      },
      qqLastSendAt: null,
      qqError: '',
      qqTarget: null,
      lastConflict: null,
      conflicts: [],
      words: {},
    }
  }

  function sanitizeWord(key, value) {
    const stage = Number.isFinite(value.stage) ? Math.max(0, Math.trunc(value.stage)) : 0
    const createdAt = Number.isFinite(value.createdAt) ? value.createdAt : Date.now()
    const examples = []
    const seenExamples = new Set()
    const rawExamples = Array.isArray(value.examples)
      ? value.examples
      : value.example
        ? [{ text: value.example, at: createdAt, source: 'legacy' }]
        : []
    for (const entry of rawExamples) {
      const rawText = typeof entry === 'string' ? entry : entry && entry.text
      const text = cleanExampleText(rawText)
      if (!text) continue
      const exampleId = exampleKey(text)
      if (!exampleId || seenExamples.has(exampleId)) continue
      seenExamples.add(exampleId)
      examples.push({
        text,
        at: Number.isFinite(entry && entry.at) ? entry.at : createdAt,
        source: entry && entry.source === 'example-tool' ? 'example-tool' : entry && entry.source === 'import' ? 'import' : 'legacy',
      })
    }
    return {
      word: typeof value.word === 'string' && value.word ? value.word : key,
      display: typeof value.display === 'string' && value.display ? value.display : key,
      meaning: typeof value.meaning === 'string' ? value.meaning : '',
      meanings: Array.isArray(value.meanings)
        ? value.meanings.filter((item) => typeof item === 'string' && item).slice(-4)
        : [],
      examples: examples.slice(0, cfg.maxExamplesPerWord),
      freq: value.freq === 'high' || value.freq === 'low' || value.freq === 'normal' ? value.freq : 'normal',
      stage: Math.min(stage, cfg.ladderMinutes.length - 1),
      ease: clampEase(value.ease),
      dueAt: Number.isFinite(value.dueAt) ? value.dueAt : Date.now(),
      createdAt,
      lastAskedAt: Number.isFinite(value.lastAskedAt) ? value.lastAskedAt : null,
      lastResultAt: Number.isFinite(value.lastResultAt) ? value.lastResultAt : null,
      lastErrorAt: Number.isFinite(value.lastErrorAt) ? value.lastErrorAt : null,
      lastFuzzyAt: Number.isFinite(value.lastFuzzyAt) ? value.lastFuzzyAt : null,
      correct: Number.isFinite(value.correct) ? value.correct : 0,
      errors: Number.isFinite(value.errors) ? value.errors : 0,
      fuzzy: Number.isFinite(value.fuzzy) ? value.fuzzy : 0,
      spellingCorrect: Number.isFinite(value.spellingCorrect) ? value.spellingCorrect : 0,
      spellingWrong: Number.isFinite(value.spellingWrong) ? value.spellingWrong : 0,
      lapses: Number.isFinite(value.lapses) ? value.lapses : 0,
      reps: Number.isFinite(value.reps) ? value.reps : 0,
      repsDate: typeof value.repsDate === 'string' ? value.repsDate : '',
      freqTagged: value.freqTagged === true,
      // Three review tracks: 'ok' (答案对), 'fuzzy' (存疑), 'wrong' (答错).
      // A never-asked word has no track yet ('new').
      tier: inferTier(value),
      streak: Number.isFinite(value.streak) ? value.streak : 0,
      fuzzyStreak: Number.isFinite(value.fuzzyStreak) ? value.fuzzyStreak : 0,
      priority: value.priority === true,
      priorityUntil: Number.isFinite(value.priorityUntil) ? value.priorityUntil : 0,
      important: value.important === true,
      importantUntil: Number.isFinite(value.importantUntil) ? value.importantUntil : 0,
      source: value.source === 'article' ? 'article' : value.source === 'exam' ? 'exam' : 'list',
    }
  }

  function loadLedger() {
    try {
      if (!existsSync(ledgerPath)) return freshState()
      const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'))
      const next = freshState()
      if (!parsed || typeof parsed !== 'object') return next
      if (Number.isFinite(parsed.version) && parsed.version > SCHEMA_VERSION) {
        // A newer plugin wrote this ledger. Keep the words safe by moving the
        // file aside; the running plugin starts from an empty but valid state
        // instead of dropping fields it does not understand.
        try {
          renameSync(ledgerPath, `${ledgerPath}.v${parsed.version}.bak`)
        } catch {
          /* rename may fail if another process holds the file */
        }
        ctx.logger?.warn?.(
          `${PLUGIN}: ledger schema v${parsed.version} is newer than v${SCHEMA_VERSION}; moved it aside and started empty`,
        )
        return next
      }
      if (typeof parsed.activeSessionId === 'string') next.activeSessionId = parsed.activeSessionId
      if (Array.isArray(parsed.queue)) next.queue = parsed.queue.filter((word) => typeof word === 'string')
      if (Number.isFinite(parsed.queueCreatedAt)) next.queueCreatedAt = parsed.queueCreatedAt
      if (parsed.words && typeof parsed.words === 'object') {
        for (const [key, value] of Object.entries(parsed.words)) {
          if (value && typeof value === 'object') next.words[key] = sanitizeWord(key, value)
        }
      }
      next.queue = next.queue.filter((word) => next.words[word] !== undefined)
      if (parsed.version === 2) {
        if (parsed.loop === 'running' || parsed.loop === 'stopped' || parsed.loop === 'idle') next.loop = parsed.loop
        if (typeof parsed.pendingWord === 'string') next.pendingWord = parsed.pendingWord
        if (parsed.pendingCounted === true) next.pendingCounted = true
        if (parsed.pendingMode === 'spelling' || parsed.pendingMode === 'meaning') next.pendingMode = parsed.pendingMode
        if (Number.isFinite(parsed.lastTickAt)) next.lastTickAt = parsed.lastTickAt
        if (parsed.dailyCounters && typeof parsed.dailyCounters === 'object') {
          next.dailyCounters = {
            date: typeof parsed.dailyCounters.date === 'string' ? parsed.dailyCounters.date : todayKey(),
            new: Number.isFinite(parsed.dailyCounters.new) ? parsed.dailyCounters.new : 0,
            review: Number.isFinite(parsed.dailyCounters.review) ? parsed.dailyCounters.review : 0,
            total: Number.isFinite(parsed.dailyCounters.total) ? parsed.dailyCounters.total : 0,
            minutes: Number.isFinite(parsed.dailyCounters.minutes) ? parsed.dailyCounters.minutes : 0,
            errors: Number.isFinite(parsed.dailyCounters.errors) ? parsed.dailyCounters.errors : 0,
            fuzzy: Number.isFinite(parsed.dailyCounters.fuzzy) ? parsed.dailyCounters.fuzzy : 0,
            spelling: Number.isFinite(parsed.dailyCounters.spelling) ? parsed.dailyCounters.spelling : 0,
          }
        }
        if (parsed.quota && typeof parsed.quota === 'object' && typeof parsed.quota.message === 'string') next.quota = parsed.quota
        if (parsed.idleReason && typeof parsed.idleReason === 'object' && typeof parsed.idleReason.kind === 'string') {
          next.idleReason = {
            kind: parsed.idleReason.kind,
            at: Number.isFinite(parsed.idleReason.at) ? parsed.idleReason.at : Date.now(),
            nextDueAt: Number.isFinite(parsed.idleReason.nextDueAt) ? parsed.idleReason.nextDueAt : null,
            count: Number.isFinite(parsed.idleReason.count) ? parsed.idleReason.count : null,
          }
        }
        if (Number.isFinite(parsed.reminderVersion)) next.reminderVersion = parsed.reminderVersion
        if (Number.isFinite(parsed.reminderAt)) next.reminderAt = parsed.reminderAt
        if (Number.isFinite(parsed.reminderDueCount)) next.reminderDueCount = parsed.reminderDueCount
        if (Number.isFinite(parsed.duePushAt)) next.duePushAt = parsed.duePushAt
        if (Number.isFinite(parsed.duePushCount)) next.duePushCount = parsed.duePushCount
        if (typeof parsed.duePushCountDate === 'string') next.duePushCountDate = parsed.duePushCountDate
        if (parsed.wrongPass && typeof parsed.wrongPass === 'object') {
          if (typeof parsed.wrongPass.date === 'string') next.wrongPass.date = parsed.wrongPass.date
          if (Array.isArray(parsed.wrongPass.asked)) next.wrongPass.asked = parsed.wrongPass.asked.filter((item) => typeof item === 'string')
        }
        if (parsed.weekly && typeof parsed.weekly === 'object') {
          if (Number.isFinite(parsed.weekly.lastAt)) next.weekly.lastAt = parsed.weekly.lastAt
          if (Number.isFinite(parsed.weekly.lastAttemptAt)) next.weekly.lastAttemptAt = parsed.weekly.lastAttemptAt
          // A report request waiting for the model must survive a restart;
          // otherwise the next timer tick asks for it again.
          if (Number.isFinite(parsed.weekly.pendingAt)) next.weekly.pendingAt = parsed.weekly.pendingAt
          if (typeof parsed.weekly.pendingSessionId === 'string') next.weekly.pendingSessionId = parsed.weekly.pendingSessionId
          if (parsed.weekly.report && typeof parsed.weekly.report === 'object') next.weekly.report = parsed.weekly.report
          if (Array.isArray(parsed.weekly.reports)) next.weekly.reports = parsed.weekly.reports.slice(-8)
        }
        if (Number.isFinite(parsed.qqLastSendAt)) next.qqLastSendAt = parsed.qqLastSendAt
        if (typeof parsed.qqError === 'string') next.qqError = parsed.qqError
        if (parsed.qqTarget && typeof parsed.qqTarget === 'object' && typeof parsed.qqTarget.id === 'string') {
          next.qqTarget = {
            scope: parsed.qqTarget.scope === 'group' ? 'group' : 'c2c',
            id: parsed.qqTarget.id,
            msgId: typeof parsed.qqTarget.msgId === 'string' ? parsed.qqTarget.msgId : '',
            msgSeq: Number.isFinite(parsed.qqTarget.msgSeq) ? parsed.qqTarget.msgSeq : 0,
            at: Number.isFinite(parsed.qqTarget.at) ? parsed.qqTarget.at : Date.now(),
          }
        }
        if (parsed.lastConflict && typeof parsed.lastConflict === 'object' && typeof parsed.lastConflict.word === 'string') {
          next.lastConflict = {
            word: parsed.lastConflict.word,
            at: Number.isFinite(parsed.lastConflict.at) ? parsed.lastConflict.at : Date.now(),
            answer: typeof parsed.lastConflict.answer === 'string' ? parsed.lastConflict.answer : '',
            expected: typeof parsed.lastConflict.expected === 'string' ? parsed.lastConflict.expected : '',
          }
        }
        if (Array.isArray(parsed.history)) {
          next.history = parsed.history
            .filter((row) => row && typeof row === 'object' && typeof row.date === 'string')
            .slice(-30)
            .map((row) => ({
              date: row.date,
              asked: Number.isFinite(row.asked) ? row.asked : 0,
              errors: Number.isFinite(row.errors) ? row.errors : 0,
              fuzzy: Number.isFinite(row.fuzzy) ? row.fuzzy : 0,
            }))
        }
        if (parsed.lastImport && typeof parsed.lastImport === 'object' && typeof parsed.lastImport.mode === 'string') {
          next.lastImport = {
            mode: parsed.lastImport.mode,
            at: Number.isFinite(parsed.lastImport.at) ? parsed.lastImport.at : Date.now(),
            parsed: Number.isFinite(parsed.lastImport.parsed) ? parsed.lastImport.parsed : 0,
            added: Number.isFinite(parsed.lastImport.added) ? parsed.lastImport.added : 0,
            extra: Number.isFinite(parsed.lastImport.extra) ? parsed.lastImport.extra : 0,
            skippedBasic: Number.isFinite(parsed.lastImport.skippedBasic) ? parsed.lastImport.skippedBasic : 0,
            notExam: Number.isFinite(parsed.lastImport.notExam) ? parsed.lastImport.notExam : 0,
            overLimit: Number.isFinite(parsed.lastImport.overLimit) ? parsed.lastImport.overLimit : 0,
          }
        }
      } else {
        // v1 upgrade: an old "mode: review" queue becomes a stopped loop so the
        // plugin never starts asking questions on its own after an upgrade.
        if (next.queue.length > 0) next.loop = 'stopped'
      }
      if (next.queue.length === 0 && next.loop !== 'stopped') next.loop = 'idle'
      // A fresh process never continues a loop by itself; the user presses
      // Start to resume exactly at the queue head.
      if (next.loop === 'running') next.loop = 'stopped'
      if (next.pendingWord && !next.queue.includes(next.pendingWord)) {
        next.pendingWord = null
        next.pendingCounted = false
        next.pendingMode = null
      }
      // Ledgers written before the spelling stage had no pendingMode; such a
      // pending question was a meaning question, so resume it as one.
      if (next.pendingWord && !next.pendingMode) next.pendingMode = 'meaning'
      return next
    } catch (error) {
      ctx.logger?.warn?.(`${PLUGIN}: could not read ${ledgerPath}: ${String(error)}`)
      return freshState()
    }
  }

  function saveLedger() {
    try {
      mkdirSync(cfg.dataDir, { recursive: true })
      state.updatedAt = Date.now()
      const tmp = `${ledgerPath}.${process.pid}.tmp`
      const payload = `${JSON.stringify(state, null, 2)}\n`
      // Atomic by design: write a temp file, then rename over the real one, so
      // an interrupted write can never truncate the ledger.
      const started = performance.now()
      writeFileSync(tmp, payload, 'utf8')
      renameSync(tmp, ledgerPath)
      diag.lastSaveMs = Math.round((performance.now() - started) * 100) / 100
      diag.lastSaveAt = Date.now()
      diag.ledgerBytes = Buffer.byteLength(payload)
      if (diag.lastSaveMs > 40) {
        ctx.logger?.warn?.(`${PLUGIN}: slow ledger save ${diag.lastSaveMs}ms for ${diag.ledgerBytes} bytes`)
      }
    } catch (error) {
      ctx.logger?.warn?.(`${PLUGIN}: could not write ${ledgerPath}: ${String(error)}`)
    }
  }

  function loadSettings() {
    const next = {
      dailyNewLimit: cfg.dailyNewLimit,
      dailyTotalLimit: cfg.dailyTotalLimit,
      dailyMinutesLimit: cfg.dailyMinutesLimit,
      reminderMaxPerDay: cfg.reminderMaxPerDay,
      // Proactive QQ push switch (panel-editable; tuning lives in the patch).
      qqDuePush: cfg.qqDuePush,
      lastRemindedDate: '',
      remindCountDate: '',
      remindCount: 0,
      lastRemindAt: null,
      selectedSessionId: '',
      previousSessionId: '',
      channel: cfg.channel,
      // Built-in QQ bot credentials + switch (settings.json only; never config).
      qqAppId: '',
      qqAppSecret: '',
      qqApiBase: cfg.qqApiBase,
      qqBuiltinEnabled: false,
    }
    try {
      if (!existsSync(settingsPath)) return next
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return next
      for (const key of SETTINGS_KEYS) {
        if (Number.isFinite(parsed[key])) next[key] = parsed[key]
      }
      if (typeof parsed.qqDuePush === 'boolean') next.qqDuePush = parsed.qqDuePush
      if (typeof parsed.lastRemindedDate === 'string') next.lastRemindedDate = parsed.lastRemindedDate
      if (typeof parsed.remindCountDate === 'string') next.remindCountDate = parsed.remindCountDate
      if (Number.isFinite(parsed.remindCount)) next.remindCount = parsed.remindCount
      if (Number.isFinite(parsed.lastRemindAt)) next.lastRemindAt = parsed.lastRemindAt
      if (typeof parsed.selectedSessionId === 'string') next.selectedSessionId = parsed.selectedSessionId
      if (typeof parsed.previousSessionId === 'string') next.previousSessionId = parsed.previousSessionId
      if (parsed.channel === 'qq' || parsed.channel === 'session' || parsed.channel === 'auto') next.channel = parsed.channel
      if (typeof parsed.qqAppId === 'string') next.qqAppId = parsed.qqAppId
      if (typeof parsed.qqAppSecret === 'string') next.qqAppSecret = parsed.qqAppSecret
      if (typeof parsed.qqApiBase === 'string' && parsed.qqApiBase.trim()) next.qqApiBase = parsed.qqApiBase.trim()
      if (parsed.qqBuiltinEnabled === true) next.qqBuiltinEnabled = true
      return next
    } catch (error) {
      ctx.logger?.warn?.(`${PLUGIN}: could not read ${settingsPath}: ${String(error)}`)
      return next
    }
  }

  function saveSettings() {
    try {
      mkdirSync(cfg.dataDir, { recursive: true })
      const tmp = `${settingsPath}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
      renameSync(tmp, settingsPath)
    } catch (error) {
      ctx.logger?.warn?.(`${PLUGIN}: could not write ${settingsPath}: ${String(error)}`)
    }
  }

  // Persist defaults once so the sidebar settings are editable from a real file.
  saveSettings()

  // ── Selected conversation (req. 7) ──────────────────────────────────────
  // The selected session is the ONLY place vocabulary prompts are delivered
  // and the only session whose QUEUE/protocol is injected.
  let sessionCache = { at: 0, rows: [] }

  function selectedSessionId() {
    return typeof settings.selectedSessionId === 'string' && settings.selectedSessionId ? settings.selectedSessionId : ''
  }

  function rememberSelected(sessionId) {
    settings.selectedSessionId = typeof sessionId === 'string' ? sessionId : ''
    saveSettings()
  }

  async function listSessionOptions(force = false) {
    if (!force && Date.now() - sessionCache.at < 4_000) return sessionCache.rows
    let items = []
    try {
      const value = await ctx.sessionController.list({}, new AbortController().signal)
      items = value && Array.isArray(value.items) ? value.items : []
    } catch (error) {
      ctx.logger?.warn?.(`${PLUGIN}: could not list sessions: ${String(error)}`)
      return sessionCache.rows
    }
    let archived = new Set()
    try {
      const registry = ctx.get('workspaceRegistry')
      archived = new Set((registry && registry.archivedSessionIds) || [])
    } catch {
      archived = new Set()
    }
    const rows = []
    for (const item of items) {
      if (!item || typeof item.sessionId !== 'string') continue
      if (item.origin === 'subagent' || item.parentSessionId) continue
      if (archived.has(item.sessionId)) continue
      const values = item.projections && item.projections.values ? item.projections.values : {}
      const title = typeof values.title === 'string' && values.title.trim()
        ? values.title.trim()
        : item.blank
          ? 'New session'
          : 'Untitled'
      rows.push({
        sessionId: item.sessionId,
        title,
        updatedAt: item.updatedAt,
        running: Boolean(item.running),
      })
    }
    sessionCache = { at: Date.now(), rows }
    return rows
  }

  async function ensureSelectedSession() {
    if (qqBuiltinConnected()) {
      const current = selectedSessionId()
      if (current) return current
      const rows = await listSessionOptions()
      if (rows.length > 0) {
        rememberSelected(rows[0].sessionId)
        return rows[0].sessionId
      }
      return ''
    }
    if (settings.channel === 'qq') {
      const binding = qqBinding()
      if (binding.available && binding.sessionId) return binding.sessionId
    }
    const rows = await listSessionOptions()
    const current = selectedSessionId()
    if (current) {
      if (rows.length === 0 || rows.some((row) => row.sessionId === current)) return current
      // The selected conversation was archived or deleted.
      rememberSelected('')
    }
    if (rows.length > 0) {
      rememberSelected(rows[0].sessionId)
      return rows[0].sessionId
    }
    return ''
  }

  function routedSessionId() {
    // Built-in QQ bot: no bot-side session binding; use the selected DSH chat.
    if (qqBuiltinConnected()) return selectedSessionId() || state.activeSessionId || ''
    const binding = qqBinding()
    if (binding.available && binding.sessionId) {
      if (settings.channel === 'qq') return binding.sessionId
      if (settings.channel === 'auto' && selectedSessionId() === binding.sessionId) return binding.sessionId
    }
    return selectedSessionId() || state.activeSessionId || ''
  }

  // ── QQ channel (dsh-qq-bot bridge) ───────────────────────────────────────
  // The official QQ bot keeps its single session binding and its last chat
  // target in its own state file; this plugin only reads that file. Delivery
  // reuses the bot's `send_qq_message` tool, so no AppID/secret, socket, or
  // second bot connection is duplicated here. Answers typed in QQ reach the
  // bound DSH session through the bot's normal inbound path, and the plugin
  // grades them from the same session events it already watches.
  let qqCache = { at: 0, value: null }

  function qqBinding(force = false) {
    if (!force && qqCache.value !== null && Date.now() - qqCache.at < 2_000) return qqCache.value
    const value = {
      available: false,
      sessionId: '',
      target: null,
      ownerOpenId: '',
      path: cfg.qqStatePath,
      error: '',
    }
    try {
      if (existsSync(cfg.qqStatePath)) {
        const doc = JSON.parse(readFileSync(cfg.qqStatePath, 'utf8'))
        value.available = true
        if (typeof doc.sessionId === 'string') value.sessionId = doc.sessionId
        if (doc.target && typeof doc.target.targetId === 'string' && doc.target.targetId) value.target = doc.target
        if (typeof doc.ownerOpenId === 'string') value.ownerOpenId = doc.ownerOpenId
      }
    } catch (error) {
      value.error = String(error && error.message ? error.message : error)
    }
    qqCache = { at: Date.now(), value }
    return value
  }

  function qqTool() {
    try {
      const tools = ctx.get('tools')
      if (!tools || typeof tools.get !== 'function') return null
      const definition = tools.get('send_qq_message')
      return definition && typeof definition.execute === 'function' ? definition : null
    } catch {
      return null
    }
  }

  function qqSendText(text) {
    const body = String(text === undefined || text === null ? '' : text).trim()
    if (!body) return Promise.resolve({ ok: false, error: 'empty QQ message' })
    // Built-in QQ bot: talk to the QQ platform directly (no third-party plugin).
    if (qqBuiltinConnected() && state.qqTarget) {
      const target = { ...state.qqTarget }
      return qqBuiltin.client
        .sendText(target, body)
        .then(() => {
          if (state.qqTarget && state.qqTarget.id === target.id && state.qqTarget.msgId === target.msgId) {
            state.qqTarget.msgSeq = Number(target.msgSeq) || 0
            saveLedger()
          }
          return { ok: true }
        })
        .catch((error) => ({ ok: false, error: String(error && error.message ? error.message : error) }))
    }
    if (qqBuiltinConnected()) {
      return Promise.resolve({ ok: false, error: '还没有 QQ 聊天目标：先在 QQ 里给机器人发一条消息' })
    }
    const definition = qqTool()
    if (!definition) {
      return Promise.resolve({ ok: false, error: 'QQ 通道未就绪：内置 QQ 未连接，也没有可用的 send_qq_message 工具' })
    }
    const args = { text: body }
    const execution = {
      callId: `vocab-review-qq-${randomUUID()}`,
      name: 'send_qq_message',
      arguments: args,
      signal: new AbortController().signal,
    }
    return Promise.resolve()
      .then(() => definition.execute(args, execution))
      .then((value) => ({ ok: true, value }))
      .catch((error) => ({ ok: false, error: String(error && error.message ? error.message : error) }))
  }

  // Fire-and-forget push; the outcome is persisted so the panel can show it.
  function qqPushText(text) {
    const body = String(text === undefined || text === null ? '' : text).trim()
    if (!body) return
    void qqSendText(body).then((result) => {
      state.qqLastSendAt = Date.now()
      state.qqError = result.ok ? '' : result.error
      if (!result.ok) ctx.logger?.warn?.(`${PLUGIN}: QQ delivery failed: ${result.error}`)
      saveLedger()
    })
  }

  /**
   * Send the final grade for a recorded answer through the plugin's own QQ
   * send path. This keeps the user-visible result consistent with what the
   * plugin actually recorded (including vetoes/spelling checks), and a wrong
   * answer always comes with its meaning and example instead of disappearing
   * when the model's reply is not relayed. Only the built-in bot is handled
   * here; the bridge relays model text as before.
   */
  function sendQqGrade(word, verdict, mode) {
    if (!qqBuiltinConnected() || !qqMode() || !state.qqTarget || !word) return false
    const mark = verdict === 'correct' ? '✅' : verdict === 'fuzzy' ? '🤔' : '❌'
    const lines = [`${mark} ${word.word} = ${word.meaning || '—'}`]
    if (verdict !== 'correct') {
      for (const example of wordExamples(word).slice(0, 2)) lines.push(`例: ${example}`)
      if (mode === 'spelling' && verdict === 'wrong') lines.push(`正确拼写：${word.word}`)
    }
    qqPushText(lines.join('\n'))
    qqGradeSentAt = Date.now()
    return true
  }

  // ── Built-in QQ bot lifecycle ───────────────────────────────────────────
  function qqBuiltinConnected() {
    return Boolean(qqBuiltin && qqBuiltin.client && qqBuiltin.client.state === 'connected')
  }

  function maskId(value) {
    const id = String(value || '')
    if (!id) return ''
    if (id.length <= 8) return `${id.slice(0, 2)}…`
    return `${id.slice(0, 4)}…${id.slice(-4)}`
  }

  function qqBuiltinStatus() {
    const status = qqBuiltin ? qqBuiltin.client.status() : null
    return {
      configured: Boolean(settings.qqAppId && settings.qqAppSecret),
      enabled: Boolean(settings.qqBuiltinEnabled),
      appId: maskId(settings.qqAppId),
      secretSet: Boolean(settings.qqAppSecret),
      apiBase: settings.qqApiBase || cfg.qqApiBase,
      state: status ? status.state : 'idle',
      error: status ? status.error : '',
      connectedAt: status ? status.connectedAt : null,
      lastMessageAt: status ? status.lastMessageAt : null,
      attempt: status ? status.attempt : 0,
      nextRetryAt: status ? status.nextRetryAt : null,
      rateLimitedUntil: status ? status.rateLimitedUntil : null,
      panel: status ? status.panel : null,
      target: state.qqTarget ? { scope: state.qqTarget.scope, at: state.qqTarget.at } : null,
    }
  }

  function sendToQqChat(message, text) {
    if (!qqBuiltin) return Promise.resolve()
    const target = { scope: message.scope, id: message.targetId, msgId: message.messageId, msgSeq: 0 }
    return qqBuiltin.client
      .sendText(target, text)
      .then(() => {
        if (state.qqTarget && state.qqTarget.id === target.id && state.qqTarget.msgId === target.msgId) {
          state.qqTarget.msgSeq = Number(target.msgSeq) || 0
          saveLedger()
        }
      })
      .catch((error) => {
        ctx.logger?.warn?.(`${PLUGIN}: [qq] reply failed: ${String(error && error.message ? error.message : error)}`)
      })
  }

  const QQ_START = /^(?:开始|继续|开启|开背|开始背单词|开启复习|开始复习|继续复习|start|continue)[\s!！。.]*$/iu
  const QQ_STOP = /^(?:停止|暂停|结束|stop|pause)[\s!！。.]*$/iu
  const QQ_STATS = /^(?:统计|状态|进度|stats|status)[\s!！。.]*$/iu
  const QQ_RESET = /^(?:重置进度|重置复习|重置|清除进度|reset)[\s!！。.]*$/iu
  const QQ_WEEKLY = /^(?:周报|周复盘|复盘|weekly|report)[\s!！。.]*$/iu
  const QQ_WRONG = /^(?:复习错词|错词复习|错词专项|错词|wrong)[\s!！。.]*$/iu

  async function handleQqCommand(text, message) {
    const raw = String(text || '').trim()
    // QQ's slash-command panel fills the box with "/start" etc.; the Chinese
    // phrases keep working exactly like before.
    const command = raw.startsWith('/') ? raw.replace(/^\/+/u, '').trim() : raw
    if (!command) return false
    if (QQ_START.test(command)) {
      const target = routedSessionId() || selectedSessionId() || ''
      if (!target) {
        await sendToQqChat(message, '还没有可用的对话：请先在 DSH 网页里打开或新建一个会话。')
        return true
      }
      if (!selectedSessionId()) rememberSelected(target)
      const result = startLoop(target)
      if (!result.ok) {
        const reason =
          result.error === 'quota'
            ? result.quota && result.quota.message
            : result.error === 'no-due'
              ? `现在没有到期的单词${Number.isFinite(result.nextDueAt) ? `，下一个 ${clockText(result.nextDueAt)} 到期` : ''}。`
              : '词库还是空的：先在 DSH 网页里上传单词表或文章图片导入。'
        await sendToQqChat(message, reason || '暂时无法开始')
        return true
      }
      const head = state.words[state.queue[0]]
      if (head) await sendToQqChat(message, questionLine(head))
      return true
    }
    if (QQ_STOP.test(command)) {
      stopLoop()
      await sendToQqChat(message, '已停止，队列保留。回「开始背单词」继续。')
      return true
    }
    if (QQ_STATS.test(command)) {
      const summary = publicState()
      const next = summary.nextDueAt ? `，下一个到期 ${clockText(summary.nextDueAt)}` : ''
      await sendToQqChat(
        message,
        `到期 ${summary.dueNow} 个 · 错词 ${summary.wrongCount} · 模糊 ${summary.fuzzyCount} · 共 ${summary.total} 词${next}。今日 ${summary.counters.total} 题。`,
      )
      return true
    }
    if (QQ_RESET.test(command)) {
      const result = resetProgress()
      await sendToQqChat(
        message,
        `已重置 ${result.words} 个词的复习进度：错误次数与阶梯清零，词义保留，全部回到今天到期。回「开始背单词」重新排期。`,
      )
      return true
    }
    if (QQ_WEEKLY.test(command)) {
      const result = requestWeeklyReport(true)
      const reason =
        result.error === 'review-running'
          ? '先回「停止」结束当前复习，再生成周报。'
          : result.error === 'no-session'
            ? '还没有可用的对话，先在 DSH 网页里选一个会话。'
            : result.error === 'pending'
              ? '周报正在生成，稍等一下。'
              : '暂时无法生成周报。'
      await sendToQqChat(message, result.ok ? '📊 正在生成本周复盘，稍后把结果推给你。' : reason)
      return true
    }
    if (QQ_WRONG.test(command)) {
      const target = routedSessionId() || selectedSessionId() || ''
      if (!target) {
        await sendToQqChat(message, '还没有可用的对话：请先在 DSH 网页里打开或新建一个会话。')
        return true
      }
      const pool = entries().filter((word) => word.tier === 'wrong' && !isNewWord(word)).length
      const result = startWrongReview(target)
      if (!result.ok) {
        const text =
          result.error === 'no-wrong'
            ? '错词池是空的：先正常复习一轮，答错的词会自动进来。'
            : result.error === 'no-session'
              ? '还没有可用的对话，先在 DSH 网页里选一个会话。'
              : result.quota && result.quota.message
                ? result.quota.message
                : '暂时无法开始错词复习。'
        await sendToQqChat(message, text)
        return true
      }
      const head = state.words[state.queue[0]]
      if (head) {
        await sendToQqChat(message, `🔁 错词专项开始：过一遍 ${pool} 个错词（不占新词额度）。第一题：\n${questionLine(head)}`)
      }
      return true
    }
    if (/^(?:help|\?|命令|帮助)$/iu.test(command)) {
      await sendToQqChat(
        message,
        '可用命令：/start 开始背单词 · /wrong 复习错词 · /stats 统计 · /stop 停止 · /weekly 本周复盘 · /reset 重置进度 · /help 帮助。也可以直接发图片导入单词，发中文「开始背单词 / 统计 / 停止 / 周报 / 复习错词」同样有效。',
      )
      return true
    }
    return false
  }

  function startQqBuiltin() {
    if (qqBuiltin) return
    if (!settings.qqBuiltinEnabled || !settings.qqAppId || !settings.qqAppSecret) return
    const client = new QqClient({
      appId: settings.qqAppId,
      appSecret: settings.qqAppSecret,
      apiBase: settings.qqApiBase || cfg.qqApiBase,
      logger: ctx.logger,
    })
    const bridge = createQqBridge({
      ctx,
      logger: ctx.logger,
      client,
      resolveSession: () => selectedSessionId() || state.activeSessionId || '',
      onCommand: handleQqCommand,
      onImage: () => {
        qqImageImportUntil = Date.now() + 180_000
      },
      send: sendToQqChat,
      takeGradeHandled: () => {
        const handled = qqGradeSentAt > 0 && Date.now() - qqGradeSentAt < 15_000
        qqGradeSentAt = 0
        return handled
      },
    })
    client.onMessage = (message) => {
      state.qqTarget = {
        scope: message.scope,
        id: message.targetId,
        msgId: message.messageId,
        msgSeq: 0,
        at: Date.now(),
      }
      saveLedger()
      bridge.accept(message)
    }
    qqBuiltin = { client, bridge }
    ctx.logger?.info?.(`${PLUGIN}: [qq] starting built-in QQ bot (${maskId(settings.qqAppId)})`)
    void client.start()
  }

  function stopQqBuiltin() {
    if (!qqBuiltin) return
    const current = qqBuiltin
    qqBuiltin = null
    void current.client.close()
  }

  function restartQqBuiltin() {
    stopQqBuiltin()
    startQqBuiltin()
  }

  function qqMode() {
    if (qqBuiltinConnected()) return settings.channel !== 'session'
    const binding = qqBinding()
    if (!binding.available || !binding.sessionId) return false
    if (settings.channel === 'session') return false
    if (settings.channel === 'qq') return true
    return selectedSessionId() === binding.sessionId
  }

  // In meaning mode the word plus its unique example sentence(s) are shown. In
  // spelling mode only the Chinese meaning is shown: printing an English example
  // would give the spelling away.
  function questionLine(word, mode) {
    if (!word) return 'Q: '
    if ((mode || activeMode(word)) === 'spelling') return `Q: [拼写] ${word.meaning || ''}`
    const lines = [`Q: ${typeof word.word === 'string' ? word.word : ''}`]
    for (const example of wordExamples(word)) lines.push(`例: ${example}`)
    return lines.join('\n')
  }

  function askFirstInstruction(word) {
    return `Ask only the first question now:\n${questionLine(word)}`
  }

  // A pushed question must not overtake the graded answer the QQ bot is still
  // delivering for the turn that produced it: wait for that turn to end, then
  // give the bot's own send a short head start.
  const QQ_NEXT_DELAY_MS = 1_500
  const QQ_NEXT_FALLBACK_MS = 8_000
  let qqNextPush = null
  let qqNextToken = 0

  function queueQqPush(text) {
    cancelQqPush()
    const token = ++qqNextToken
    const timer = setTimeout(() => {
      if (token !== qqNextToken) return
      qqNextPush = null
      qqPushText(text)
    }, QQ_NEXT_FALLBACK_MS)
    timer.unref?.()
    qqNextPush = { text: String(text), sessionId: routedSessionId(), timer }
  }

  function armQqPush(sessionId) {
    const pending = qqNextPush
    if (!pending || !sessionId || pending.sessionId !== sessionId) return
    qqNextPush = null
    if (pending.timer) clearTimeout(pending.timer)
    const token = ++qqNextToken
    const timer = setTimeout(() => {
      if (token !== qqNextToken) return
      qqPushText(pending.text)
    }, QQ_NEXT_DELAY_MS)
    timer.unref?.()
  }

  function cancelQqPush() {
    qqNextToken += 1
    if (!qqNextPush) return
    if (qqNextPush.timer) clearTimeout(qqNextPush.timer)
    qqNextPush = null
  }

  // ── Date rollover + quota ────────────────────────────────────────────────
  function ensureDay() {
    const today = todayKey()
    if (state.dailyCounters.date === today) return false
    const previous = state.dailyCounters
    // Keep a small per-day history so the panel can show a 7-day trend without
    // another data file.
    if (previous && (previous.total > 0 || previous.errors > 0 || previous.fuzzy > 0)) {
      state.history = [
        ...(Array.isArray(state.history) ? state.history : []),
        {
          date: previous.date,
          asked: previous.total,
          errors: previous.errors || 0,
          fuzzy: previous.fuzzy || 0,
        },
      ].slice(-30)
      ctx.logger?.info?.(
        `${PLUGIN}: [day] rolled over from ${previous.date} asked=${previous.total} wrong=${previous.errors || 0} fuzzy=${previous.fuzzy || 0}`,
      )
    }
    state.dailyCounters = freshCounters()
    // A new day restarts the phase order and the wrong-word pass.
    state.phase = 'new'
    state.wrongPass = { date: today, asked: [] }
    state.quota = null
    state.lastTickAt = Date.now()
    saveLedger()
    return true
  }

  function isNewWord(word) {
    return word.lastResultAt === null
  }

  // ── Example sentences + spelling-stage helpers ───────────────────────────
  function wordExamples(word) {
    if (!word) return []
    return (Array.isArray(word.examples) ? word.examples : [])
      .map((entry) => cleanExampleText(typeof entry === 'string' ? entry : entry && entry.text))
      .filter(Boolean)
  }

  /** sentence key -> owning word, for the library-wide uniqueness rule. */
  function exampleOwners() {
    const owners = new Map()
    for (const word of entries()) {
      for (const text of wordExamples(word)) {
        const key = exampleKey(text)
        if (key && !owners.has(key)) owners.set(key, word.word)
      }
    }
    return owners
  }

  /**
   * Attach one sentence if it is new, unique, uses the word and the word still
   * has room. Returns { status: 'added'|'existing'|'duplicate'|'no-word'|'full' }.
   */
  function attachExample(word, rawSentence, source, owners) {
    if (!word) return { status: 'unknown-word' }
    const text = cleanExampleText(rawSentence)
    if (!text) return { status: 'invalid' }
    const key = exampleKey(text)
    const owner = owners.get(key)
    if (owner === word.word) return { status: 'existing' }
    if (owner) return { status: 'duplicate', owner }
    if (!sentenceHasWordForm(text, word.word)) return { status: 'no-word' }
    const current = Array.isArray(word.examples) ? word.examples : []
    if (current.length >= cfg.maxExamplesPerWord) return { status: 'full' }
    word.examples = [...current, { text, at: Date.now(), source: source || 'manual' }]
    owners.set(key, word.word)
    return { status: 'added' }
  }

  /**
   * Attach examples from an import. Duplicates (including the same sentence
   * offered for two words at once) are rejected, and any included word left
   * without a sentence is reported in `exampleNeeded` so the model can write a
   * fresh one.
   */
  function importExamples(exampleMap, keys) {
    const owners = exampleOwners()
    const added = []
    const rejected = []
    const included = new Set(keys)
    for (const [wordKey, sentences] of exampleMap) {
      if (!included.has(wordKey)) continue
      const word = state.words[wordKey]
      if (!word) continue
      for (const sentence of sentences) {
        const outcome = attachExample(word, sentence, 'import', owners)
        if (outcome.status === 'added') added.push({ word: wordKey, sentence })
        else if (outcome.status === 'duplicate') rejected.push({ word: wordKey, sentence, reason: 'duplicate', owner: outcome.owner })
        else if (outcome.status === 'no-word') rejected.push({ word: wordKey, sentence, reason: 'missing-word' })
        else if (outcome.status === 'full') rejected.push({ word: wordKey, sentence, reason: 'limit' })
      }
    }
    const exampleNeeded = keys.filter((wordKey) => state.words[wordKey] && wordExamples(state.words[wordKey]).length === 0)
    return { added, rejected, exampleNeeded }
  }

  /**
   * After `spellingAfterCorrect` consecutive correct answers (and never while a
   * word is new/wrong/doubtful) a word graduates from Chinese-meaning recall to
   * spelling production. A wrong or doubtful answer resets the streak, so the
   * word goes back to meaning recall until it earns the spelling stage again.
   */
  function questionMode(word) {
    if (!word || cfg.spellingAfterCorrect <= 0) return 'meaning'
    if (isNewWord(word) || word.tier !== 'ok') return 'meaning'
    if (typeof word.meaning !== 'string' || !word.meaning.trim()) return 'meaning'
    const threshold = cfg.spellingAfterCorrect
    return (word.streak || 0) >= threshold && (word.correct || 0) >= threshold ? 'spelling' : 'meaning'
  }

  /** The mode of the question actually pending, so resume never changes it. */
  function activeMode(word) {
    if (word && state.pendingWord === word.word && (state.pendingMode === 'spelling' || state.pendingMode === 'meaning')) {
      return state.pendingMode
    }
    return questionMode(word)
  }

  /** The mode used to grade a word; the pending question's mode wins. */
  function answerMode(key) {
    const word = state.words[key]
    if (!word) return 'meaning'
    if (state.pendingWord === key && (state.pendingMode === 'spelling' || state.pendingMode === 'meaning')) {
      return state.pendingMode
    }
    return questionMode(word)
  }

  /** How many new words may still be asked today (0 = no daily cap). */
  function newWordsLeft() {
    const remainingNew = entries().filter((word) => isNewWord(word)).length
    const limit = settings.dailyNewLimit
    if (limit <= 0) return remainingNew
    return Math.min(remainingNew, Math.max(0, limit - (state.dailyCounters.new || 0)))
  }

  /** The day's wrong-word pass bookkeeping (each wrong word once a day). */
  function wrongPassState() {
    const today = todayKey()
    if (!state.wrongPass || state.wrongPass.date !== today) {
      state.wrongPass = { date: today, asked: [] }
    }
    if (!Array.isArray(state.wrongPass.asked)) state.wrongPass.asked = []
    return state.wrongPass
  }

  function blockFor(word) {
    const counters = state.dailyCounters
    if (settings.dailyTotalLimit > 0 && counters.total >= settings.dailyTotalLimit) {
      return { kind: 'total', used: counters.total, limit: settings.dailyTotalLimit }
    }
    // Only NEW words have a daily quota. Reviews are scheduled by their own
    // track (ok / fuzzy / wrong) and are never capped, so a review backlog can
    // never eat into the new-word budget.
    if (isNewWord(word) && settings.dailyNewLimit > 0 && counters.new >= settings.dailyNewLimit) {
      return { kind: 'new', used: counters.new, limit: settings.dailyNewLimit }
    }
    if (settings.dailyMinutesLimit > 0 && counters.minutes >= settings.dailyMinutesLimit) {
      return { kind: 'minutes', used: Math.round(counters.minutes), limit: settings.dailyMinutesLimit }
    }
    return null
  }

  function quotaMessage(block) {
    return `今日已达上限 (${block.kind} ${block.used}/${block.limit})`
  }

  function markTick() {
    const now = Date.now()
    ensureDay()
    if (state.lastTickAt !== null && now > state.lastTickAt) {
      const minutes = Math.min((now - state.lastTickAt) / 60_000, 5)
      state.dailyCounters.minutes = Math.round((state.dailyCounters.minutes + minutes) * 100) / 100
    }
    state.lastTickAt = now
  }

  function countQuestion(word) {
    ensureDay()
    if (isNewWord(word)) state.dailyCounters.new += 1
    else state.dailyCounters.review += 1
    state.dailyCounters.total += 1
    // Per-day repetition counter, used by maxRepsPerDay to stop grinding one
    // word inside a single day. It resets when the local date changes.
    const day = todayKey()
    if (word.repsDate !== day) {
      word.repsDate = day
      word.reps = 0
    }
    word.reps = (word.reps || 0) + 1
    if (state.focus && state.focus.mode === 'wrong') {
      if (!Array.isArray(state.focus.asked)) state.focus.asked = []
      if (!state.focus.asked.includes(word.word)) state.focus.asked.push(word.word)
    }
    // The daily wrong pass counts a word as "done for today" even when the user
    // starts it manually: the automatic pass must not ask it again.
    if (state.phase === 'wrong' || state.phase === 'wrong-focus') {
      const pass = wrongPassState()
      if (!pass.asked.includes(word.word)) pass.asked.push(word.word)
    }
    word.lastAskedAt = Date.now()
    state.pendingWord = word.word
    state.pendingCounted = true
    state.pendingMode = questionMode(word)
    pendingAskedUserSeq = userMessageSeq
    state.lastTickAt = Date.now()
    saveLedger()
  }

  function setQuotaStopped(block) {
    cancelQqPush()
    state.loop = 'stopped'
    state.quota = { ...block, message: quotaMessage(block), at: Date.now() }
    state.lastTickAt = Date.now()
    saveLedger()
    return state.quota
  }

  function clockText(ms) {
    const date = new Date(ms)
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }

  // The loop stops by itself only when there is nothing left to ask. Say why
  // out loud instead of going quiet: the panel reads `idleReason` and the QQ
  // channel gets one short message.
  function goIdle(reason, options = {}) {
    cancelQqPush()
    const meta = reason && typeof reason === 'object' ? reason : {}
    state.loop = 'idle'
    state.pendingWord = null
    state.pendingCounted = false
    state.pendingMode = null
    state.idleReason = {
      kind: typeof meta.kind === 'string' ? meta.kind : 'empty',
      at: Date.now(),
      nextDueAt: Number.isFinite(meta.nextDueAt) ? meta.nextDueAt : nextDueAt(),
      count: Number.isFinite(meta.count) ? meta.count : null,
    }
    markTick()
    saveLedger()
    if (options.silent !== true) notifyIdle(state.idleReason)
    return state.idleReason
  }

  function notifyIdle(reason) {
    if (!qqMode()) return
    const done = state.dailyCounters.total
    let text = ''
    if (reason.kind === 'no-due') {
      const next = Number.isFinite(reason.nextDueAt) ? `，下一个 ${clockText(reason.nextDueAt)} 到期` : ''
      text = `✅ 今天到期的单词都复习完了（今日 ${done} 个${next}）。想继续就回「开始背单词」。`
    } else if (reason.kind === 'empty') {
      text = '复习已结束：词库里还没有单词。先导入单词表，再回「开始背单词」。'
    }
    if (text) qqPushText(text)
  }

  function clearQuotaIfDateChanged() {
    ensureDay()
  }

  // ── Scheduling (all arithmetic stays here, never in the model) ───────────
  function entries() {
    return Object.values(state.words)
  }

  function dueNowList(now = Date.now()) {
    return entries().filter((word) => word.dueAt <= now)
  }

  function nextDueAt(now = Date.now()) {
    let best = null
    for (const word of entries()) {
      if (word.dueAt <= now) continue
      if (best === null || word.dueAt < best) best = word.dueAt
    }
    return best
  }

  // The weekly plan marks a few words: "important" weak words come back sooner
  // (interval × importantIntervalFactor) and "priority" new words are introduced
  // before the rest of their batch.
  function isImportant(word, now = Date.now()) {
    return word.important === true && Number(word.importantUntil) > now
  }

  function isPriority(word, now = Date.now()) {
    return word.priority === true && Number(word.priorityUntil) > now
  }

  function intervalAt(ladder, index, word) {
    const rung = Math.min(Math.max(0, Math.trunc(Number.isFinite(index) ? index : 0)), ladder.length - 1)
    const boost = isImportant(word) ? cfg.importantIntervalFactor : 1
    const minutes = ladder[rung] * frequencyMultiplier(word.freq, cfg) * clampEase(word.ease) * boost
    return Math.max(60_000, Math.round(minutes * 60_000))
  }

  /** Correct track: rung N means N consecutive good answers. */
  function intervalOf(word, stageOverride) {
    const stage = Number.isFinite(stageOverride) ? stageOverride : word.stage
    return intervalAt(cfg.ladderMinutes, stage, word)
  }

  // ── Three review tracks ──────────────────────────────────────────────────
  // ok    : consecutive ✅ answers climb the days ladder (1d → 3d → 7d → 14d → 30d)
  // fuzzy : 🤔 answers have their own short ladder (10m → 4h → 1d → 3d)
  // wrong : ❌ retries after retryDelayMinutes, then re-learns through the ok track
  function fuzzyIntervalOf(word, factor = 1) {
    const base = intervalAt(cfg.fuzzyLadderMinutes, word.fuzzyStreak || 0, word)
    const scaled = Math.round(base * factor)
    const floor = Math.round(cfg.retryDelayMinutes * 60_000)
    return Math.min(Math.max(floor, scaled), base)
  }

  // A word is not asked more than cfg.maxRepsPerDay times in one day: after the
  // cap, the next review waits for the next morning. Repeated asks inside one
  // session are what make the loop feel like "the same five words again".
  function applyDailyCap(word) {
    if (!(cfg.maxRepsPerDay > 0)) return
    if ((word.reps || 0) < cfg.maxRepsPerDay) return
    const next = nextDayStart()
    if (word.dueAt < next) word.dueAt = next
  }

  function nextDayStart(now = Date.now()) {
    const date = new Date(now)
    date.setDate(date.getDate() + 1)
    date.setHours(8, 0, 0, 0)
    // Spread the morning batch a little so every word does not land on 08:00.
    return date.getTime() + Math.floor(Math.random() * 90) * 60_000
  }

  // A word is never asked before it is due: `dueAt` is the whole schedule.
  // Inside the due set the three tracks are ordered weakest-first (wrong →
  // fuzzy → ok), and the new-word slots are put at the FRONT of the batch so a
  // review backlog can never silently eat a beginner's new-word budget.
  function hitDailyCap(word, now = Date.now()) {
    if (!(cfg.maxRepsPerDay > 0)) return false
    return word.repsDate === todayKey() && (word.reps || 0) >= cfg.maxRepsPerDay
  }

  // 错词专项 (v2.6.0): a dedicated pass over the wrong-word pool. It ignores
  // `dueAt` for the first pass (the user asked to drill the mistakes now), never
  // touches new words, and remembers within the session which words it already
  // asked so one wrong answer cannot make the same word repeat forever.
  function buildWrongQueue(now = Date.now()) {
    const asked = new Set(Array.isArray(state.focus && state.focus.asked) ? state.focus.asked : [])
    const candidates = entries()
      .filter((word) => word.tier === 'wrong' && !isNewWord(word) && !asked.has(word.word) && !hitDailyCap(word, now))
      .sort((a, b) => (b.errors || 0) - (a.errors || 0) || (b.lastErrorAt || 0) - (a.lastErrorAt || 0))
    const picked = []
    for (const word of candidates) {
      if (picked.length >= cfg.queueSize) break
      if (blockFor(word)) continue
      picked.push(word.word)
    }
    return picked
  }

  const FREQ_RANK = { high: 3, normal: 2, low: 1 }

  // New-word order: the weekly FOCUS words first, then (by default) exam
  // high-frequency words (model `:high` hints / the heuristic), then the older
  // imports. `newWordOrder: 'import'` keeps the import order instead.
  function newWordComparator(a, b) {
    const pa = isPriority(a) ? 1 : 0
    const pb = isPriority(b) ? 1 : 0
    if (pa !== pb) return pb - pa
    if (cfg.newWordOrder === 'frequency') {
      const fa = FREQ_RANK[a.freq] || 2
      const fb = FREQ_RANK[b.freq] || 2
      if (fa !== fb) return fb - fa
    }
    return (a.createdAt || 0) - (b.createdAt || 0) || (a.dueAt || 0) - (b.dueAt || 0)
  }

  // ── Daily phases (v2.7.0) ────────────────────────────────────────────────
  // The user's model of a study day:
  //   1. new   — the words read from images: up to dailyNewLimit a day;
  //   2. wrong — whatever was answered wrong joins the wrong pool, which is
  //              walked once per day right after the new words;
  //   3. review— the due spaced reviews of the correct / doubtful tracks.
  // Phases never mix in one batch any more, so "new words" and "reviews" stay
  // clearly separated and a review backlog cannot eat the new-word budget.
  function buildPhaseQueue(now = Date.now()) {
    // Phase 1: today's new words (priority ones first).
    const newLeft = newWordsLeft()
    if (newLeft > 0) {
      const fresh = entries()
        .filter((word) => isNewWord(word))
        .sort(newWordComparator)
        .slice(0, Math.min(newLeft, cfg.queueSize))
      if (fresh.length > 0) return { phase: 'new', queue: fresh.map((word) => word.word) }
    }
    // Phase 2: the daily wrong-word pass (each wrong word once a day).
    if (cfg.wrongPassPerDay !== false) {
      const pass = wrongPassState()
      const askedSet = new Set(pass.asked)
      const wrongWords = entries()
        .filter((word) => word.tier === 'wrong' && !isNewWord(word) && !askedSet.has(word.word) && !hitDailyCap(word, now))
        .sort((a, b) => (b.errors || 0) - (a.errors || 0) || (b.lastErrorAt || 0) - (a.lastErrorAt || 0))
        .slice(0, cfg.queueSize)
      if (wrongWords.length > 0) return { phase: 'wrong', queue: wrongWords.map((word) => word.word) }
    }
    // Phase 3: the due spaced reviews (weakest track first). Wrong words that
    // already had their pass today are not asked again by the schedule.
    const pass = wrongPassState()
    const askedSet = new Set(pass.asked)
    const due = dueNowList(now).filter((word) => !isNewWord(word))
    const reviewsByTier = { wrong: [], fuzzy: [], ok: [] }
    for (const word of due) {
      if (word.tier === 'wrong' && askedSet.has(word.word)) continue
      const tier = word.tier === 'wrong' || word.tier === 'fuzzy' ? word.tier : 'ok'
      reviewsByTier[tier].push(word)
    }
    for (const tier of ['wrong', 'fuzzy', 'ok']) {
      reviewsByTier[tier].sort(
        (a, b) => Number(isImportant(b)) - Number(isImportant(a)) || a.dueAt - b.dueAt || (b.errors || 0) - (a.errors || 0),
      )
    }
    const reviews = [...reviewsByTier.wrong, ...reviewsByTier.fuzzy, ...reviewsByTier.ok]
    return { phase: 'review', queue: reviews.slice(0, cfg.queueSize).map((word) => word.word) }
  }

  function buildQueue(now = Date.now()) {
    // The manual wrong pass (v2.6.0) bypasses the phases on purpose.
    if (state.focus && state.focus.mode === 'wrong') {
      state.phase = 'wrong-focus'
      return buildWrongQueue(now)
    }
    const built = buildPhaseQueue(now)
    state.phase = built.phase
    return built.queue
  }

  // Pick the next word in queue order; a word whose daily quota is exhausted is
  // skipped so the rest of the batch can still be asked.
  function pickEligible() {
    for (const key of state.queue) {
      const word = state.words[key]
      if (!word) continue
      if (!blockFor(word)) return word
    }
    return null
  }

  function beginQuestion() {
    if (state.loop !== 'running') return { ok: false, reason: 'not-running' }
    ensureDay()
    if (state.queue.length === 0 && cfg.autoContinue) {
      // Continuous review: refill with words that are due now and keep asking.
      // This is what makes a session run past one queueSize batch.
      const refilled = buildQueue(Date.now())
      if (refilled.length > 0) {
        state.queue = refilled
        state.queueCreatedAt = Date.now()
        markTick()
      }
    }
    if (state.queue.length === 0) {
      if (state.focus && state.focus.mode === 'wrong') {
        const done = finishWrongSession()
        goIdle({ kind: 'wrong-done', count: done.asked, remaining: done.remaining })
        return { ok: false, reason: 'empty' }
      }
      // New words are waiting but today's new-word quota is used up: that is the
      // quota stop, not "nothing to do".
      if (
        settings.dailyNewLimit > 0
        && newWordsLeft() === 0
        && entries().some((word) => isNewWord(word))
      ) {
        setQuotaStopped({ kind: 'new', used: state.dailyCounters.new, limit: settings.dailyNewLimit })
        return { ok: false, reason: 'quota', quota: state.quota }
      }
      goIdle({ kind: entries().length === 0 ? 'empty' : 'no-due', count: 0 })
      return { ok: false, reason: 'empty' }
    }
    const headKey = state.queue[0]
    const head = state.words[headKey]
    // Resuming the exact question that was already counted (e.g. Stop then
    // Start) must not count it twice or reorder the queue.
    // Any tracked word (new or a due review) can be pending here as long as its
    // answer has not been recorded — recordAnswer clears pendingWord. Restricting
    // this to new words made Stop → Start count a review question a second time.
    if (head && state.pendingWord === headKey && state.pendingCounted) {
      markTick()
      saveLedger()
      return { ok: true, word: head, resumed: true }
    }
    const picked = pickEligible()
    if (!picked) {
      const block = (head && blockFor(head)) || blockFor(head || entries()[0] || { lastResultAt: null })
      if (block) setQuotaStopped(block)
      return { ok: false, reason: 'quota', quota: state.quota }
    }
    if (picked.word !== state.queue[0]) {
      state.queue = [picked.word, ...state.queue.filter((key) => key !== picked.word)]
    }
    markTick()
    countQuestion(picked)
    return { ok: true, word: picked, resumed: false }
  }

  function issueContinue(sessionId) {
    const target = routedSessionId() || sessionId
    if (!target) return
    if (qqMode()) {
      const head = state.words[state.queue[0]]
      if (head) qqPushText(questionLine(head))
      return
    }
    const token = ++continueToken
    void Promise.resolve()
      .then(() => {
        if (token !== continueToken) return
        return ctx.sessionController.prompt(
          {
            requestId: `vocab-review-${randomUUID()}`,
            sessionId: target,
            mode: 'queue',
            content: [{ type: 'text', text: cfg.continuePrompt }],
          },
          new AbortController().signal,
        )
      })
      .catch((error) => {
        ctx.logger?.warn?.(`${PLUGIN}: could not queue the next question: ${String(error && error.message ? error.message : error)}`)
      })
  }

  function advanceAfterAnswer(sessionId, modelAsked = '') {
    if (state.loop !== 'running') {
      saveLedger()
      return
    }
    // beginQuestion refills the queue from due words (autoContinue) and goes
    // idle with a reason when nothing is left to ask.
    const next = beginQuestion()
    if (!next.ok) {
      saveLedger()
      return
    }
    if (qqMode()) {
      // If the model (against protocol) already printed the next Q line, the
      // bot delivered that line; pushing again would ask the same word twice.
      if (modelAsked && next.word && modelAsked === next.word.word) return
      queueQqPush(questionLine(next.word))
      return
    }
    issueContinue(sessionId)
  }

  function startLoop(sessionId) {
    const target = sessionId || selectedSessionId()
    if (target && selectedSessionId() !== target) rememberSelected(target)
    ensureDay()
    if (state.queue.length === 0) {
      state.queue = buildQueue()
      state.queueCreatedAt = Date.now()
      if (state.queue.length === 0) {
        // Words exist but none is due: that is "come back later", not an empty
        // library. The next due time makes the difference visible.
        const total = entries().length
        const next = nextDueAt()
        goIdle(
          total === 0 ? { kind: 'empty', nextDueAt: null } : { kind: 'no-due', nextDueAt: next },
          { silent: true },
        )
        return { ok: false, error: total === 0 ? 'no-words' : 'no-due', nextDueAt: next }
      }
    }
    if (state.pendingWord && !state.queue.includes(state.pendingWord)) {
      state.pendingWord = null
      state.pendingCounted = false
      state.pendingMode = null
    }
    state.loop = 'running'
    state.quota = null
    state.idleReason = null
    if (typeof target === 'string' && target) state.activeSessionId = target
    const question = beginQuestion()
    if (!question.ok) {
      return { ok: false, error: question.reason === 'quota' ? 'quota' : 'no-words', quota: state.quota, queue: state.queue.slice() }
    }
    return { ok: true, word: question.word, resumed: question.resumed, queue: state.queue.slice() }
  }

  function stopLoop() {
    cancelQqPush()
    markTick()
    state.loop = 'stopped'
    // Stopping ends the wrong-only pass too; Start returns to the normal queue.
    state.focus = null
    saveLedger()
  }

  function finishWrongSession() {
    const focus = state.focus
    const asked = focus && Array.isArray(focus.asked) ? focus.asked.length : 0
    const remaining = entries().filter((word) => word.tier === 'wrong' && !isNewWord(word)).length
    state.focus = null
    saveLedger()
    const text =
      remaining > 0
        ? `错词专项完成：过了一遍 ${asked} 个错词，还剩 ${remaining} 个（今天的次数已到上限，明天再练）。`
        : `错词专项完成：过了一遍 ${asked} 个错词，错词池已清空 👏`
    if (qqMode()) qqPushText(text)
    ctx.logger?.info?.(`${PLUGIN}: [wrong] session done asked=${asked} remaining=${remaining}`)
    return { asked, remaining }
  }

  // Start a wrong-words-only session in the selected conversation.
  function startWrongReview(sessionId) {
    const target = sessionId || selectedSessionId() || routedSessionId()
    const available = entries().filter((word) => word.tier === 'wrong' && !isNewWord(word))
    if (available.length === 0) return { ok: false, error: 'no-wrong' }
    if (!target) return { ok: false, error: 'no-session' }
    state.focus = { mode: 'wrong', at: Date.now(), asked: [] }
    state.queue = []
    state.pendingWord = null
    state.pendingCounted = false
    state.pendingMode = null
    saveLedger()
    const result = startLoop(target)
    if (!result.ok) {
      state.focus = null
      saveLedger()
      if (result.error === 'no-due' || result.error === 'no-words') return { ok: false, error: 'no-wrong' }
      return { ok: false, error: result.error, quota: result.quota }
    }
    return { ok: true, word: result.word, queue: result.queue, available: available.length }
  }

  // ── The user's own answer, kept for the plugin-side verdict check ────────
  // The model prints the grade line, but it does not get the last word: the
  // pending word's stored meaning is compared with what the user actually
  // typed. The last user message is kept in memory only; a fresh process has
  // no answer to re-check.
  let lastUserMessage = { text: '', at: 0, sessionId: '', seq: 0, consumed: false }
  // Monotonic user-turn sequence. The answer for a question must be a user
  // message that arrived AFTER that question was counted — timestamps alone
  // cannot tell two events in the same millisecond apart, and reusing the
  // previous answer for a re-asked word was a real double-advance bug.
  let userMessageSeq = 0
  let pendingAskedUserSeq = 0

  // DSH attaches `<system-reminder>…</system-reminder>` blocks (session facts,
  // file policy, …) to the user turn. They are not the answer: stripping them
  // is what keeps a correct reply from being vetoed by reminder boilerplate —
  // before this, every turn that carried a reminder was recorded as wrong.
  const INJECTED_BLOCK = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu
  const INJECTED_TAG = /<\/?(?:system-reminder|system|reminder)\b[^>]*>/giu

  function stripInjected(text) {
    return String(text === undefined || text === null ? '' : text)
      .replace(INJECTED_BLOCK, ' ')
      .replace(INJECTED_TAG, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  // A message only counts as an answer when it still looks like one after the
  // reminder blocks are gone: markup, a pasted paragraph or a bracket-tagged
  // prompt is not what a learner types for a vocabulary question. When it
  // does not look like an answer the plugin keeps the model's verdict instead
  // of guessing (a false veto is worse than trusting a ✅).
  function looksLikeAnswer(text) {
    if (!text) return false
    if (text.length > 120) return false
    if (/[<>]/u.test(text)) return false
    if (/^\[[a-z]+\]/iu.test(text)) return false
    return true
  }

  function rememberUserText(text, sessionId) {
    const clean = stripInjected(text)
    // A reminder-only turn must not erase the answer typed a moment earlier.
    if (!clean) return
    lastUserMessage = {
      text: clean,
      at: Date.now(),
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      seq: ++userMessageSeq,
      consumed: false,
    }
  }

  /**
   * Classify the last user turn for grading the pending question:
   * - answer: a plausible reply typed after this question was asked;
   * - blocked: a stale turn (asked earlier) or a control phrase (开始/继续/停止).
   *   An assistant grade then cannot belong to the pending question — accepting
   *   it would score a late/repeated grade, or grade without any new answer;
   * - none: no user turn is visible (e.g. a channel that does not surface it);
   *   keep the old behaviour of trusting the model there.
   */
  function readUserAnswer(sessionId, key) {
    if (!lastUserMessage.text) return { has: false, answer: null, blocked: false }
    if (Date.now() - lastUserMessage.at > 5 * 60_000) return { has: false, answer: null, blocked: false }
    if (lastUserMessage.consumed) return { has: true, answer: null, blocked: true }
    if (sessionId && lastUserMessage.sessionId && sessionId !== lastUserMessage.sessionId) {
      return { has: true, answer: null, blocked: true }
    }
    if (lastUserMessage.seq <= pendingAskedUserSeq) {
      return { has: true, answer: null, blocked: true }
    }
    const text = stripInjected(lastUserMessage.text.replace(/^\s*\[qq\]\s*/i, ''))
    if (!looksLikeAnswer(text)) return { has: true, answer: null, blocked: false }
    if (text === cfg.startPrompt || text === cfg.continuePrompt || STOP_WORDS.test(text) || CONTROL_ANSWER.test(text)) {
      return { has: true, answer: null, blocked: true }
    }
    return { has: true, answer: text, blocked: false }
  }

  // A stored meaning is a short gloss, possibly listing alternatives. Matching
  // reports a quality instead of a boolean:
  // - "full"    — the gloss (or one of its glosses/tokens) is essentially what
  //               the user said;
  // - "partial" — the answer overlaps a stored gloss but is not one of its
  //               wordings ("真的" for "真正的"): half-known, not wrong;
  // - "none"    — a different meaning; the model's ✅ is vetoed.
  function answerQuality(answerText, word) {
    const bank = [word.meaning, ...(Array.isArray(word.meanings) ? word.meanings : [])].filter(Boolean)
    if (bank.length === 0) return 'full' // no reference yet: the first answer defines it
    const answer = squashText(answerText)
    if (answer.length < 2) return 'full' // too short to judge ("嗯", "嗯…")
    let partial = false
    for (const meaning of bank) {
      const target = squashText(meaning)
      if (!target) continue
      if (target === answer || target.includes(answer) || answer.includes(target)) return 'full'
      for (const token of meaningTokens(meaning)) {
        if (token === answer || answer.includes(token) || token.includes(answer)) return 'full'
      }
      if (shortAnswerSubset(answer, target) || sharesMeaningChar(answer, target)) partial = true
    }
    return partial ? 'partial' : 'none'
  }

  // Three outcomes: correct / fuzzy (recognised, not solid) / wrong. The model
  // proposes one; the plugin may only downgrade it, never upgrade an explicit
  // ❌ into a ✅. `fuzzyFactor` puts a gradient inside the fuzzy grade.
  // When the model says ✅ but the plugin's gloss comparison disagrees, the
  // default `vetoMode: 'fuzzy'` records HALF-KNOWN and learns the user's wording
  // — a synonym ("雇佣" for "雇用") is not a mistake. `vetoMode: 'wrong'` keeps
  // the old strict veto.
  function gradeAnswer(key, modelVerdict, meaning, sessionId) {
    const word = state.words[key]
    if (!word) return false
    // Only the pending question can be graded. Any other line (an old grade, a
    // word from the wrong pool, a word mentioned in chat) is ignored.
    if (!state.pendingWord || state.pendingWord !== key) return false
    const mode = answerMode(key)
    const user = readUserAnswer(sessionId, key)
    if (user.blocked || (mode === 'spelling' && !user.answer)) {
      ctx.logger?.info?.(
        `${PLUGIN}: [grade] ignored ${user.blocked ? 'stale/control' : 'unverified spelling'} grade for word=${key}`,
      )
      return false
    }
    const answerText = user.answer || ''
    let verdict = modelVerdict
    let fuzzyFactor = 0.5
    let extraMeaning = ''
    if (mode === 'spelling' && answerText) {
      // The user was asked for the English spelling of a Chinese meaning. The
      // plugin is authoritative here: a misspelling is wrong even if the model
      // accepted it, and an exact spelling is right even if the model hesitated.
      const expected = normalizeSpellingAnswer(word.word)
      const actual = normalizeSpellingAnswer(answerText)
      const exact = Boolean(expected) && actual === expected
      if (verdict === 'correct' && !exact) {
        const conflict = {
          word: key,
          at: Date.now(),
          answer: answerText.slice(0, 80),
          expected: word.word.slice(0, 80),
          mode: 'spelling',
        }
        state.lastConflict = conflict
        state.conflicts = [...(Array.isArray(state.conflicts) ? state.conflicts : []), conflict].slice(-20)
        ctx.logger?.info?.(`${PLUGIN}: [grade] spelling veto word=${key} answer=${JSON.stringify(answerText.slice(0, 40))}`)
      }
      verdict = exact ? 'correct' : 'wrong'
      fuzzyFactor = 0.5
      extraMeaning = ''
    } else if (verdict === 'correct' && answerText) {
      if (NOT_ANSWERED.test(answerText.trim())) {
        verdict = 'wrong'
      } else {
        const quality = cfg.verifyAnswers ? answerQuality(answerText, word) : 'full'
        if (quality === 'none') {
          const conflict = {
            word: key,
            at: Date.now(),
            answer: answerText.slice(0, 80),
            expected: [word.meaning, ...(word.meanings || [])].filter(Boolean).join(' / ').slice(0, 80),
            mode: cfg.vetoMode,
          }
          state.lastConflict = conflict
          // Keep a short audit trail: a verdict that keeps overriding the model
          // is visible in the panel instead of hiding in one field.
          state.conflicts = [...(Array.isArray(state.conflicts) ? state.conflicts : []), conflict].slice(-20)
          if (cfg.vetoMode === 'wrong') {
            verdict = 'wrong'
          } else {
            verdict = 'fuzzy'
            fuzzyFactor = 0.35
            // The model judged it right, so keep this wording as an accepted
            // alternative: the next answer with the same phrasing is "known".
            extraMeaning = answerText.slice(0, 60)
          }
        } else if (quality === 'partial') {
          // Only part of the gloss: half-known, and remember the user's own
          // wording so the same phrasing is not punished twice.
          verdict = 'fuzzy'
          fuzzyFactor = 0.35
          extraMeaning = answerText.slice(0, 60)
        } else if (UNCERTAIN_ANSWER.test(answerText)) {
          verdict = 'fuzzy'
        }
      }
    }
    const recorded = recordAnswer(key, verdict, meaning, sessionId, { fuzzyFactor, extraMeaning, mode })
    if (recorded) {
      // Built-in QQ: the plugin, not the model relay, is the single source of
      // the user-visible grade. Wrong/fuzzy answers also carry their example.
      sendQqGrade(word, verdict, mode)
      // One answer authorises exactly one grade. A late duplicate line for a
      // re-asked word (even in the same millisecond) can no longer reuse it.
      if (lastUserMessage.text) lastUserMessage = { ...lastUserMessage, consumed: true }
      ctx.logger?.info?.(
        `${PLUGIN}: [grade] word=${key} mode=${mode} verdict=${verdict}${verdict === 'fuzzy' ? ` factor=${fuzzyFactor}` : ''}${extraMeaning ? ' partial=1' : ''}`,
      )
    }
    return recorded
  }

  function recordAnswer(key, verdict, meaning, sessionId, options = {}) {
    const word = state.words[key]
    if (!word) return false
    const now = Date.now()
    if (word.lastResultAt !== null && now - word.lastResultAt < 1500) return false
    const cleanMeaning = typeof meaning === 'string' ? meaning.trim().replace(/^[=:：\-–—\s]+/, '').slice(0, 120) : ''
    if (cleanMeaning) {
      // Keep the previous gloss as an accepted alternative ("放弃" / "抛弃").
      if (word.meaning && word.meaning !== cleanMeaning) {
        const bank = Array.isArray(word.meanings) ? word.meanings.filter((item) => item !== cleanMeaning) : []
        word.meanings = [...bank, word.meaning].slice(-4)
      }
      word.meaning = cleanMeaning
    }
    // A partially matching answer joins the accepted-gloss pool, so the user's
    // phrasing is learnt instead of being rejected on every review.
    const extra = typeof options.extraMeaning === 'string' ? options.extraMeaning.trim() : ''
    if (extra && extra !== word.meaning) {
      const bank = [word.meaning, ...(Array.isArray(word.meanings) ? word.meanings : [])].filter(Boolean)
      if (!bank.includes(extra)) word.meanings = [...(word.meanings || []), extra].slice(-4)
    }
    word.lastResultAt = now
    const mode = options.mode === 'spelling' ? 'spelling' : 'meaning'
    const previousTier = word.tier === 'wrong' || word.tier === 'fuzzy' ? word.tier : 'ok'
    if (verdict === 'fuzzy') {
      // Doubtful track: its own short ladder (10m → 4h → 1d → 3d) while the
      // word stays "存疑". A sequence of doubtful answers climbs that ladder.
      word.fuzzy += 1
      word.lastFuzzyAt = now
      word.tier = 'fuzzy'
      word.streak = 0
      word.ease = clampEase(clampEase(word.ease) - 0.05)
      word.dueAt = now + fuzzyIntervalOf(word, options.fuzzyFactor === 0.35 ? 0.35 : 1)
      word.fuzzyStreak = Math.min((word.fuzzyStreak || 0) + 1, cfg.fuzzyLadderMinutes.length - 1)
      state.dailyCounters.fuzzy = (state.dailyCounters.fuzzy || 0) + 1
    } else if (verdict === 'correct') {
      // Correct track. The interval belongs to the rung the word is on NOW; the
      // ladder only steps up afterwards, so consecutive ✅ answers keep widening
      // the gap. A clean first try skips the 10-minute consolidation rung; a
      // word that was wrong starts from the bottom rung again; a word that was
      // only doubtful resumes at one day.
      word.correct += 1
      const cleanFirstTry =
        word.correct === 1 && word.errors === 0 && word.fuzzy === 0 && (word.lapses || 0) === 0
      let stage
      if (cleanFirstTry) stage = Math.min(1, cfg.ladderMinutes.length - 1)
      else if (previousTier === 'wrong') stage = 0
      else if (previousTier === 'fuzzy') stage = Math.min(1, cfg.ladderMinutes.length - 1)
      else stage = Math.min(word.stage, cfg.ladderMinutes.length - 1)
      word.dueAt = now + intervalOf(word, stage)
      word.stage = Math.min(stage + 1, cfg.ladderMinutes.length - 1)
      word.tier = 'ok'
      word.streak = previousTier === 'wrong' ? 1 : (word.streak || 0) + 1
      word.fuzzyStreak = 0
      word.ease = clampEase(clampEase(word.ease) + 0.05)
    } else {
      word.errors += 1
      word.lastErrorAt = now
      // A lapse from a graduated word is counted separately: it is what the
      // panel shows as "forgotten again".
      if (word.stage > 0) word.lapses = (word.lapses || 0) + 1
      word.stage = 0
      word.streak = 0
      word.fuzzyStreak = 0
      word.tier = 'wrong'
      word.ease = clampEase(clampEase(word.ease) - 0.15)
      // A mistake is followed by a short retry, never by a ladder rung.
      word.dueAt = now + Math.round(cfg.retryDelayMinutes * 60_000)
      state.dailyCounters.errors = (state.dailyCounters.errors || 0) + 1
    }
    if (mode === 'spelling') {
      state.dailyCounters.spelling = (state.dailyCounters.spelling || 0) + 1
      if (verdict === 'correct') word.spellingCorrect = (word.spellingCorrect || 0) + 1
      else if (verdict === 'wrong') word.spellingWrong = (word.spellingWrong || 0) + 1
    }
    // A wrong word that already had its once-a-day wrong-pool pass must not keep
    // a 5-minute retry that the scheduler will then refuse to serve (it would
    // show as due while Start reports "nothing is due"). Park it at tomorrow's
    // start instead; the word still gets its next pass tomorrow.
    if (verdict === 'wrong' && cfg.wrongPassPerDay !== false) {
      const pass = wrongPassState()
      if (pass.asked.includes(word.word)) word.dueAt = Math.max(word.dueAt, nextDayStart(now))
    }
    // Stop asking the same word over and over inside one day.
    applyDailyCap(word)
    const queued = state.queue.indexOf(key)
    if (queued >= 0) state.queue.splice(queued, 1)
    if (state.pendingWord === key) {
      state.pendingWord = null
      state.pendingCounted = false
      state.pendingMode = null
    }
    if (typeof sessionId === 'string' && sessionId) state.activeSessionId = sessionId
    markTick()
    saveLedger()
    return true
  }

  // ── Image ingestion (the model reads the image; the plugin keeps words) ──
  // Two entry points share this:
  // - a worksheet image with underlined words (every word is wanted);
  // - a plain article image (only exam high-frequency words, :out and basic
  //   words dropped, the batch capped, and the loop does NOT auto-start so the
  //   user can see the picked list first).
  function importWords(raw, sessionId, options = {}) {
    // An import can be the first action of a new day: roll the counters over
    // before computing today's new-word budget.
    ensureDay()
    const article = options.article === true
    const examLevel = normalizeExamLevel(options.examLevel, cfg.examLevel)
    // A QQ image import only fills the ledger: the user starts the review from
    // QQ with 「开始背单词」 instead of being quizzed in the web chat.
    const fromQqImage = Date.now() < qqImageImportUntil
    if (fromQqImage) qqImageImportUntil = 0
    // Extra exam high-frequency words seen in the same worksheet image. The
    // model passes them as `extra`; the underlined list stays the main queue.
    const extrasRaw = typeof options.extras === 'string' ? options.extras : ''
    const includeExtras = !article && cfg.includeHighFreq && extrasRaw.trim() !== ''
    const extrasList = includeExtras ? splitWords(extrasRaw) : []
    const parsed = splitWords(raw)
    if (parsed.length === 0) return { ok: false, error: 'no-words', words: [], queue: [] }
    const now = Date.now()
    const seen = new Set()
    const candidates = []
    const byWord = new Map()
    for (const item of parsed) {
      const existing = byWord.get(item.word)
      if (!existing) {
        byWord.set(item.word, item)
        continue
      }
      // A frequency/scope hint passed after the plain word still counts
      // ("words: alpha, gamma" + "frequency: alpha:low" must keep the hints).
      if (item.freq && !existing.freq) existing.freq = item.freq
      if (item.flag && !existing.flag) existing.flag = item.flag
    }
    for (const item of byWord.values()) {
      if (seen.has(item.word)) continue
      seen.add(item.word)
      candidates.push(item)
    }
    const skippedBasic = []
    const notExam = []
    const existingKeys = []
    const fresh = []
    for (const item of candidates) {
      // The model may mark words it considered but rejected for scope reasons.
      if (article && (item.flag === 'out' || item.flag === 'rare' || item.flag === 'skip' || item.flag === 'basic')) {
        notExam.push(item.word)
        continue
      }
      if (article && HIGH_FREQUENCY.has(item.word)) {
        skippedBasic.push(item.word)
        continue
      }
      const existing = state.words[item.word]
      if (existing) {
        existing.freq = classifyFrequency(item.word, item.freq || existing.freq)
        if (item.freq) existing.freqTagged = true
        existing.display = item.word
        if (article) existing.source = 'article'
        existingKeys.push(item.word)
        continue
      }
      fresh.push(item)
    }
    const cap = article ? cfg.articleMaxWords : Number.POSITIVE_INFINITY
    const accepted = fresh.slice(0, cap)
    const overLimit = fresh.slice(cap).map((item) => item.word)
    for (const item of accepted) {
      state.words[item.word] = {
        word: item.word,
        display: item.word,
        meaning: '',
        meanings: [],
        examples: [],
        freq: classifyFrequency(item.word, item.freq),
        freqTagged: Boolean(item.freq),
        stage: 0,
        ease: 1,
        dueAt: now,
        createdAt: now,
        lastAskedAt: null,
        lastResultAt: null,
        lastErrorAt: null,
        lastFuzzyAt: null,
        correct: 0,
        errors: 0,
        fuzzy: 0,
        spellingCorrect: 0,
        spellingWrong: 0,
        lapses: 0,
        reps: 0,
        repsDate: '',
        tier: 'new',
        streak: 0,
        fuzzyStreak: 0,
        priority: false,
        priorityUntil: 0,
        important: false,
        importantUntil: 0,
        source: article ? 'article' : 'list',
      }
    }
    const included = new Set([...existingKeys, ...accepted.map((item) => item.word)])
    const baseKeys = candidates.map((item) => item.word).filter((word) => included.has(word))
    // ── Exam high-frequency extras from the same worksheet image ────────────
    const extraSkipped = []
    const extraNotExam = []
    const extraExisting = []
    const extraOverLimit = []
    const extraAccepted = []
    if (includeExtras) {
      const seenWords = new Set([...candidates.map((item) => item.word), ...accepted.map((item) => item.word), ...existingKeys])
      for (const item of extrasList) {
        if (seenWords.has(item.word)) continue
        seenWords.add(item.word)
        if (item.flag === 'out' || item.flag === 'rare' || item.flag === 'skip' || item.flag === 'basic') {
          extraNotExam.push(item.word)
          continue
        }
        if (HIGH_FREQUENCY.has(item.word)) {
          extraSkipped.push(item.word)
          continue
        }
        const existing = state.words[item.word]
        if (existing) {
          existing.freq = classifyFrequency(item.word, item.freq || existing.freq)
          extraExisting.push(item.word)
          continue
        }
        extraAccepted.push(item)
      }
      const cap = cfg.articleMaxWords
      for (const item of extraAccepted.splice(cap)) extraOverLimit.push(item.word)
      for (const item of extraAccepted) {
        state.words[item.word] = {
          word: item.word,
          display: item.word,
          meaning: '',
          meanings: [],
          examples: [],
          freq: classifyFrequency(item.word, item.freq),
          freqTagged: Boolean(item.freq),
          stage: 0,
          ease: 1,
          dueAt: now,
          createdAt: now,
          lastAskedAt: null,
          lastResultAt: null,
          lastErrorAt: null,
          lastFuzzyAt: null,
          correct: 0,
          errors: 0,
          fuzzy: 0,
          spellingCorrect: 0,
          spellingWrong: 0,
          lapses: 0,
          reps: 0,
          repsDate: '',
          tier: 'new',
          streak: 0,
          fuzzyStreak: 0,
          priority: false,
          priorityUntil: 0,
          important: false,
          importantUntil: 0,
          source: 'exam',
        }
      }
    }
    const extraIncluded = new Set([...extraExisting, ...extraAccepted.map((item) => item.word)])
    const extraKeys = extrasList.map((item) => item.word).filter((word) => extraIncluded.has(word))
    // Underlined words first, then the exam high-frequency extras.
    const keys = [...baseKeys, ...extraKeys.filter((word) => !baseKeys.includes(word))]
    // Example sentences supplied with this import: the source sentence where one
    // exists, otherwise a fresh sentence written by the model. A duplicate
    // (already used here, or offered for two words) is rejected; the result lists
    // words that still need a unique example.
    const exampleResult = importExamples(parseExamplesInput(options.examples), keys)
    const meta = {
      skippedBasic,
      notExam,
      overLimit,
      existing: existingKeys,
      parsed: candidates.length,
      examLevel,
      qqPending: fromQqImage,
      extras: extraAccepted.map((item) => item.word),
      extraSkipped,
      extraNotExam,
      extraOverLimit,
      extraExisting,
      includeHighFreq: cfg.includeHighFreq,
      exampleAdded: exampleResult.added.length,
      exampleNeeded: exampleResult.exampleNeeded,
      exampleRejected: exampleResult.rejected,
    }
    // Remember what the last import looked like so the panel can warn when an
    // image probably lost words ("可能是识别不完整").
    state.lastImport = {
      mode: article ? 'article' : 'list',
      at: now,
      parsed: candidates.length,
      added: accepted.length,
      extra: extraAccepted.length,
      skippedBasic: skippedBasic.length,
      notExam: notExam.length,
      overLimit: overLimit.length,
      examples: exampleResult.added.length,
    }
    ctx.logger?.info?.(
      `${PLUGIN}: [import] mode=${article ? 'article' : 'list'} parsed=${candidates.length} added=${accepted.length} extras=${extraAccepted.length} basic=${skippedBasic.length} out=${notExam.length} capped=${overLimit.length} examples=${exampleResult.added.length} exampleGaps=${exampleResult.exampleNeeded.length}`,
    )
    // New words from this import: the underlined list plus any accepted
    // exam-high-frequency extras. Re-importing only known words changes
    // nothing about the schedule. Do not
    // discard the current queue or report a quota stop just because there were
    // no new words to start.
    const acceptedAll = [...accepted, ...extraAccepted]
    if (acceptedAll.length === 0) {
      saveLedger()
      return {
        ok: true,
        noNew: true,
        blocked: false,
        deferred: false,
        article,
        qqPending: fromQqImage,
        words: keys,
        added: [],
        existing: existingKeys,
        queue: state.queue.slice(),
        routed: selectedSessionId(),
        ...meta,
      }
    }
    if (typeof sessionId === 'string' && sessionId) state.activeSessionId = sessionId
    // Route the review to the selected conversation. When the words were
    // imported from a different session, the queue waits for Start there.
    if (!selectedSessionId() && typeof sessionId === 'string' && sessionId) rememberSelected(sessionId)
    const routed = selectedSessionId()
    // Phase 1 is capped by the daily new-word budget: an import after the day's
    // 20 new words must not ask more of them today.
    const allowedToday = newWordsLeft()
    // Only the words newly accepted by this import enter the new-word queue;
    // re-imported existing words keep their own schedule. Daily budget applies
    // to these new words only.
    const startable = acceptedAll
      .map((item) => state.words[item.word])
      .filter(Boolean)
      .sort(newWordComparator)
      .slice(0, Math.min(cfg.queueSize, allowedToday))
      .map((word) => word.word)
    state.queue = startable
    state.queueCreatedAt = now
    state.pendingWord = null
    state.pendingCounted = false
    state.pendingMode = null
    state.quota = null
    state.idleReason = null
    const sameSession = Boolean(sessionId) && routed === sessionId
    // An article import never starts the loop: the user should see which words
    // were picked (and which basic ones were dropped) before being quizzed.
    // A QQ image import never starts it either: the user starts from QQ.
    if (article || fromQqImage) {
      state.loop = 'stopped'
      saveLedger()
      return {
        ok: true,
        blocked: false,
        deferred: !sameSession,
        article,
        words: keys,
        added: accepted.map((item) => item.word),
        queue: state.queue.slice(),
        routed,
        ...meta,
      }
    }
    if (startable.length === 0) {
      // Today's new-word budget is already spent: keep the words for tomorrow.
      const block = { kind: 'new', used: state.dailyCounters.new, limit: settings.dailyNewLimit }
      state.loop = 'stopped'
      state.quota = { ...block, message: quotaMessage(block), at: Date.now() }
      saveLedger()
      return {
        ok: true,
        blocked: true,
        added: accepted.map((item) => item.word),
        words: keys,
        queue: [],
        quota: state.quota,
        routed,
        ...meta,
      }
    }
    if (!sameSession) {
      state.loop = 'stopped'
      saveLedger()
      return { ok: true, blocked: false, deferred: true, words: keys, queue: state.queue.slice(), routed, ...meta }
    }
    state.loop = 'running'
    ensureDay()
    const question = beginQuestion()
    if (!question.ok) {
      return { ok: true, blocked: true, words: keys, queue: state.queue.slice(), quota: state.quota, ...meta }
    }
    return { ok: true, blocked: false, words: keys, queue: state.queue.slice(), first: question.word.word, ...meta }
  }

  // ── Per-agent prompt injection ───────────────────────────────────────────
  const IMPORT_SECTION = [
    '[Vocabulary review plugin]',
    'When the user uploads an English worksheet/word-list image WITH underlined words, read the image, extract every underlined English word (base form only), and call vocab_import once with the words comma-separated. When the same image also contains exam high-frequency words that are not underlined, pass them in the same call as `extra` (base form, comma-separated; `:out` for words outside the target exam) — never invent words that are not in the image. Never repeat or store the image; the plugin keeps only the word list. If you can tell which underlined words are high-frequency in the target exam, pass exam-frequency hints in `frequency` (e.g. `abandon:high, benefit:low`) — the daily new words are asked high-frequency-first, so these hints decide the order.',
    'When the user uploads a plain article / reading-passage / news image with NO underlines, call vocab_import_article instead: pick the words in the text that are HIGH-FREQUENCY IN REAL EXAMS for the target level (default CET-4; 高考/四级/六级/考研 when the user says so — pass exam: gaokao|cet4|cet6|kaoyan). Do NOT pick a word merely because it repeats in this article, and never pass every word. Skip proper nouns and rare/literary words (or mark them :out), mark core high-frequency items :high. The plugin filters basic words, caps the batch, and does not start the loop.',
    'When the user pastes an article as text, extract its exam-high-frequency words the same way and call vocab_import_article; a plain word list still goes to vocab_import.',
    'Always pass `examples` with vocab_import / vocab_import_article: a JSON object mapping every word you import to ONE natural sentence that contains it. Use the sentence in the image/article when the word appears in one, keeping its wording; if no sentence is visible, or two words would share the same sentence, write a fresh natural sentence for that word (base form when possible). Never reuse an existing example from the library. Example: {"abandon":"He decided to abandon the plan."}. The plugin rejects duplicates and sentences that do not contain the word; if a tool result lists `exampleNeeded` words, call vocab_examples with fresh sentences for them before asking the first question. When the user asks for another example ("补例句" / "加个例句"), call vocab_examples for that word with a new sentence.',
    'When the user asks to start/continue vocabulary review, call vocab_start instead of inventing words.',
    'When the user asks to rank the waiting new words by exam frequency (e.g. 「按考试频率排一下新词」「标一下高频词」), call vocab_tag_frequency, reply with exactly the FREQ line it asks for, and tell the user how many words were tagged.',
  ].join('\n')

  const REVIEW_PROTOCOL = [
    '[Vocabulary review is ACTIVE]',
    'Output protocol — follow it strictly, with no explanations, encouragement, tables, or extra lines:',
    '1. The injected context lists QUEUE, MODE and QUESTION_LINE for the first word. When it is your turn to ask, print the injected QUESTION_LINE exactly and nothing else: in meaning mode it is `Q: {word}` followed by zero or more `例: {sentence}` lines copied verbatim from the context; in spelling mode it is `Q: [拼写] {Chinese meaning}`. Never rewrite or invent an example sentence.',
    '2. When the user replies, judge it and reply with exactly one line, choosing exactly one of three gradings: `✅ {word} = {meaning}` (correct), `🤔 {word} = {meaning}` (right, but the user hedged/asked back/only gave part of the meaning), `❌ {word} = {meaning}` (wrong, "不知道", or no answer). In spelling mode the user typed the English word for the shown Chinese meaning: use ✅ only if the spelling is exact, otherwise ❌. Keep the meaning short (Chinese is fine). Never add anything after that line.',
    '2a. In meaning mode the plugin re-checks every ✅ against the stored meaning; a different meaning is scheduled as wrong even if you accepted it. In spelling mode the plugin compares the typed English with the expected spelling itself (case, surrounding quotes and final punctuation are free) and overrides your grade. Grade strictly, do not be encouraging.',
    '3. The plugin then sends the continuation "继续复习" automatically. On that continuation your next message must be the next question: print the injected QUESTION_LINE exactly, using the MODE shown. Do not add any other lines.',
    '4. The plugin records and schedules everything. Never calculate due words, error counts, quota, or scheduling yourself; use only the injected QUEUE.',
    '5. If the user asks to stop, call vocab_stop. Stop is handled by the plugin, not by you.',
  ].join('\n')

  // QQ variant: the plugin pushes each question itself, so the model must not
  // repeat it. A [QQ] message is the answer the model has to grade.
  const QQ_REVIEW_PROTOCOL = [
    '[Vocabulary review is ACTIVE — QQ channel]',
    'The plugin sends every `Q: {word}` line to QQ directly. Follow this strictly:',
    '1. Never print a `Q:` or `例:` line on your own — except when a tool result explicitly gives the exact question lines to print. In that case reply with those lines only. The plugin normally pushes questions itself.',
    '2. A user message that starts with `[QQ]` is the user answering the pending word — the injected PENDING/QUEUE-first word. Judge it and reply with exactly one line, choosing exactly one of three gradings: `✅ {word} = {meaning}` (correct), `🤔 {word} = {meaning}` (right, but the user hedged/asked back/only gave part of the meaning), `❌ {word} = {meaning}` (wrong, "不知道", or no answer). In spelling mode (MODE: spelling) the question showed only the Chinese meaning and the reply should be the English word: use ✅ only if the spelling is exact, otherwise ❌. Keep the meaning short (Chinese is fine). The plugin records this line and sends the user-facing grade (and, for a wrong/half-known answer, its example) to QQ itself — still output exactly the one grade line and nothing else.',
    '2a. In meaning mode the plugin re-checks every ✅ against the meaning it stored; in spelling mode it compares the typed English with the expected spelling itself and overrides your grade. Grade strictly, do not be encouraging.',
    '3. If that message is clearly not an answer (e.g. 开始/继续/停止/统计 or a pasted word list), use the matching tool instead: vocab_start, vocab_stop, vocab_stats, vocab_import.',
    '4. The plugin records answers and schedules the next question; never calculate due words, quota, or timing yourself. The next `Q:` line arrives from the plugin.',
    '5. Keep replies to QQ short: one line unless a tool result asks otherwise.',
  ].join('\n')

  // QQ idle: the loop is not running, but this chat still speaks vocabulary.
  const QQ_IDLE_PROTOCOL = [
    '[Vocabulary review on QQ]',
    'This QQ conversation can run the vocabulary review. When the user asks to start or continue reviewing, call vocab_start (never invent words). To stop, call vocab_stop; for a summary, call vocab_stats; when the user pastes or lists English words, call vocab_import with them; when the user pastes an article, call vocab_import_article with the exam-high-frequency words in it.',
  ].join('\n')

  function reviewActiveFor(agentId) {
    return state.loop === 'running'
      && state.queue.length > 0
      && typeof agentId === 'string'
      && agentId === routedSessionId()
  }

  function protocolText(agentId) {
    const active = reviewActiveFor(agentId)
    const onQq = typeof agentId === 'string' && agentId !== '' && agentId === qqBinding().sessionId
    if (active) return `${IMPORT_SECTION}\n\n${onQq ? QQ_REVIEW_PROTOCOL : REVIEW_PROTOCOL}`
    if (onQq) return `${IMPORT_SECTION}\n\n${QQ_IDLE_PROTOCOL}`
    return ''
  }

  function queueText(agentId) {
    if (!reviewActiveFor(agentId)) return ''
    const now = Date.now()
    const due = dueNowList(now).length
    const wrong = entries().filter((word) => word.errors > 0).length
    const lines = [`QUEUE: ${state.queue.join(', ')}`, `DUE: ${due} due now · ${wrong} wrong · ${entries().length} words`]
    const head = state.words[state.queue[0]]
    lines.push(`MODE: ${head ? activeMode(head) : 'meaning'}`)
    lines.push(`QUESTION_LINE:\n${head ? questionLine(head) : '(none)'}`)
    if (qqMode()) {
      lines.push(`PENDING: ${head ? head.word : ''}`)
    }
    return lines.join('\n')
  }

  const agentScopes = new Map()

  function installAgent(agent) {
    if (!agent || typeof agent.id !== 'string' || agentScopes.has(agent.id)) return
    const scoped = agent.ctx
    if (!scoped || typeof scoped.effect !== 'function') return
    const systemPrompt = typeof scoped.get === 'function' ? scoped.get('systemPrompt') : scoped.systemPrompt
    if (!systemPrompt) return
    const dispose = scoped.effect(() => {
      const disposeSection = systemPrompt.section({
        name: 'vocab-review-protocol',
        order: 900,
        text: () => protocolText(agent.id),
      })
      const disposeContext = systemPrompt.context({
        name: 'vocab-review-queue',
        order: 900,
        required: false,
        text: () => queueText(agent.id),
      })
      const disposeWeekly = systemPrompt.context({
        name: 'vocab-review-weekly',
        order: 901,
        required: false,
        text: () => weeklyText(agent.id),
      })
      return () => {
        disposeWeekly()
        disposeContext()
        disposeSection()
      }
    })
    agentScopes.set(agent.id, dispose)
  }

  function removeAgent(agentId) {
    const dispose = agentScopes.get(agentId)
    if (!dispose) return
    agentScopes.delete(agentId)
    try {
      dispose()
    } catch {
      /* the agent context may already be torn down */
    }
  }

  for (const liveAgent of ctx.agents.list()) installAgent(liveAgent)
  ctx.on('agent/created', (payload) => installAgent(payload && payload.agent))
  ctx.on('agent/disposed', (payload) => removeAgent(payload && payload.agent && payload.agent.id))
  ctx.effect(() => () => {
    for (const agentId of [...agentScopes.keys()]) removeAgent(agentId)
  }, `${PLUGIN}: agent prompt scopes`)

  // ── Observe the committed answer lines ───────────────────────────────────
  function sessionIdOfAgent(agent) {
    return agent && agent.session && typeof agent.session.id === 'string' ? agent.session.id : undefined
  }

  function parseGradeLine(line) {
    const trimmed = String(line || '').trim()
    if (!trimmed) return null
    const mark = /^(✅|✔️?|☑️?|🤔|❔|❓|⁉️?|❌|✖️?|✗)\s*/u.exec(trimmed)
    if (!mark) return null
    const pair = /^(.+?)\s*=\s*(.+)$/u.exec(trimmed.slice(mark[0].length))
    if (!pair) return null
    const symbol = mark[1]
    const verdict = symbol.startsWith('🤔') || symbol.startsWith('❔') || symbol.startsWith('❓') || symbol.startsWith('⁉')
      ? 'fuzzy'
      : symbol.startsWith('❌') || symbol.startsWith('✖') || symbol.startsWith('✗')
        ? 'wrong'
        : 'correct'
    return { verdict, word: pair[1], meaning: pair[2] }
  }

  // Exam-frequency tagging pass: the model labels waiting new words so the daily
  // new-word phase can ask them high-frequency-first. The plugin only accepts
  // the words it offered in the same batch.
  function parseFreqTags(text, allowed) {
    const match = /^\s*FREQ\s*[:：]\s*(.+)$/im.exec(text)
    if (!match) return null
    const set = new Set(Array.isArray(allowed) ? allowed : [])
    const tags = []
    for (const piece of match[1].split(/[,，、;；]+/)) {
      const pair = /^\s*([A-Za-z][A-Za-z'’-]*)\s*[:：]\s*(high|normal|low)\s*$/iu.exec(piece)
      if (!pair) continue
      const key = normalizeWord(pair[1])
      if (!set.has(key)) continue
      tags.push({ key, freq: pair[2].toLowerCase() })
    }
    return tags.length > 0 ? tags : null
  }

  function applyFreqTags(tags) {
    let applied = 0
    for (const { key, freq } of tags) {
      const word = state.words[key]
      if (!word) continue
      word.freq = freq
      word.freqTagged = true
      applied += 1
    }
    state.freqTag = null
    markTick()
    saveLedger()
    ctx.logger?.info?.(`${PLUGIN}: [freq] model tagged ${applied} waiting new word(s)`)
    return applied
  }

  function handleAssistantText(text, session) {
    if (!text) return
    const sessionId = session && typeof session.id === 'string' ? session.id : undefined
    // A pending frequency-tagging batch is answered with a FREQ line. This is
    // checked BEFORE the routing filter: the tool can be called from the chat
    // the user is writing in, which is not necessarily the review conversation.
    if (state.freqTag && sessionId === state.freqTag.sessionId) {
      const tags = parseFreqTags(text, state.freqTag.words)
      if (tags) {
        applyFreqTags(tags)
        return
      }
    }
    const routed = routedSessionId()
    if (routed && sessionId && sessionId !== routed) return
    // A pending weekly report is answered in prose, not with grade lines.
    if (state.weekly.pendingAt && sessionId && sessionId === state.weekly.pendingSessionId) {
      const weekly = parseWeeklyReport(text)
      if (weekly) {
        applyWeeklyReport(weekly, sessionId)
        return
      }
    }
    let recorded = false
    for (const line of text.split(/\r?\n/)) {
      const grade = parseGradeLine(line)
      if (!grade) continue
      const key = normalizeWord(grade.word)
      if (!state.words[key]) continue
      // One assistant message grades at most one question, and it must be the
      // one currently pending. This is what stops a repeated/late grade line
      // from advancing the same word twice.
      if (state.pendingWord !== key) continue
      if (gradeAnswer(key, grade.verdict, grade.meaning, sessionId)) {
        recorded = true
        break
      }
    }
    if (!recorded) return
    // The next `Q:` line usually comes from the plugin, but a model replying
    // with both the grade and the next question must not make the plugin ask it
    // a second time.
    const asked = /(?:^|\n)\s*Q:\s*([A-Za-z][A-Za-z'-]*)/u.exec(text)
    advanceAfterAnswer(sessionId, asked ? normalizeWord(asked[1]) : '')
  }

  function textOfEvent(event) {
    if (!event || !event.data) return ''
    if (event.type === 'assistant/message') return messageText(event.data.message)
    if (event.type === 'user/message') return messageText(event.data)
    return ''
  }

  const STOP_WORDS = /^(?:stop|quit|pause|结束|停止|暂停|不练了|不学了)[\s!！。.]*$/i

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return
    if (event.type === 'turn/end') {
      // Deliver the queued next question only after the graded answer's own
      // turn finished, so the bot's reply is not overtaken by the next Q line.
      const endedId = session && typeof session.id === 'string' ? session.id : ''
      if (endedId) armQqPush(endedId)
      return
    }
    if (event.type === 'assistant/message') {
      handleAssistantText(textOfEvent(event), session)
      return
    }
    if (event.type === 'user/message') {
      const text = textOfEvent(event).trim()
      if (!text) return
      const sessionId = session && typeof session.id === 'string' ? session.id : ''
      rememberUserText(text, sessionId)
      if (STOP_WORDS.test(text)) stopLoop()
    }
  })

  // ── Agent tools ──────────────────────────────────────────────────────────
  const toolOutput = {
    schema: { type: 'object' },
    render(_args, value) {
      const text = value && typeof value.message === 'string' ? value.message : 'ok'
      return [{ type: 'text', text }]
    },
  }

  /** What the model should do about example sentences after an import. */
  function exampleAdvice(result) {
    const parts = []
    if (result.exampleAdded > 0) parts.push(`Recorded ${result.exampleAdded} unique example sentence(s).`)
    if (Array.isArray(result.exampleRejected) && result.exampleRejected.length > 0) {
      const sample = result.exampleRejected
        .slice(0, 6)
        .map((item) => `${item.word}: ${item.reason}`)
        .join('; ')
      parts.push(`Rejected ${result.exampleRejected.length} example(s) (${sample}${result.exampleRejected.length > 6 ? '…' : ''}); write a fresh sentence for each rejected word that still has no example.`)
    }
    if (Array.isArray(result.exampleNeeded) && result.exampleNeeded.length > 0) {
      parts.push(`No unique example yet for: ${result.exampleNeeded.join(', ')}. Write a fresh, natural sentence for each (it must contain the word and must not duplicate any sentence already in the library), then call vocab_examples with {"examples":{...}} to attach them.`)
    }
    return parts.join(' ')
  }

  /**
   * The first question after a tool call. On QQ the plugin must push it itself
   * (the model's Q lines are stripped by the bridge), so do that here and tell
   * the model not to repeat it. On the web the model prints the exact lines.
   */
  function questionHandoff(word) {
    if (!word) return ''
    if (qqMode() && qqCanPush()) {
      qqPushText(questionLine(word))
      return 'The first question has been pushed to QQ by the plugin. Do NOT print any Q: or 例: line; the plugin sends the next question itself.'
    }
    return askFirstInstruction(word)
  }

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_import',
      description:
        'Import the underlined English words from the worksheet image the user just uploaded, or a word list they typed. Pass base-form words only, comma-separated. Always pass `examples`: a JSON object mapping each imported word to one natural sentence containing it — the sentence from the image when available, otherwise a fresh sentence. If two words would share one sentence, keep it for one and write a new sentence for the other; never reuse an example already in the library. When the same image also contains exam high-frequency words that are not underlined, pass them in `extra` (base form; append :out to words outside the target exam). The plugin stores only the word list and sentences, never the image. Starts a review session and returns the queue (or the daily-quota stop message).',
      parameters: {
        type: 'object',
        properties: {
          words: {
            type: 'string',
            description: 'Comma-separated English words in base form, e.g. "abandon, benefit, cautious".',
          },
          frequency: {
            type: 'string',
            description:
              'Optional exam-frequency hints: "high", "low", "normal", or comma-separated word:high pairs. The daily new words are asked high-frequency-first, so tag the words that are high-frequency in the target exam.',
          },
          extra: {
            type: 'string',
            description: 'Optional: exam high-frequency words visible in the same worksheet image but not underlined (base form, comma-separated; :out for words outside the target exam). Basic words and duplicates are filtered by the plugin.',
          },
          examples: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'One sentence per word, a JSON object mapping each word to a sentence containing it, e.g. {"abandon":"He decided to abandon the plan.","cautious":"Be cautious when you cross the road."}. Use the source sentence when present; otherwise write a fresh natural sentence. Do not reuse a sentence for two words or an example already in the library.',
          },
        },
        required: ['words'],
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args, exec) {
        const raw = [args && args.words ? args.words : '', args && args.frequency ? args.frequency : ''].filter(Boolean).join(',')
        const result = importWords(raw, sessionIdOfAgent(exec && exec.agent), {
          extras: args && typeof args.extra === 'string' ? args.extra : '',
          examples: args && args.examples,
        })
        const examplesNote = result.ok ? exampleAdvice(result) : ''
        const extraNote =
          result.extras && result.extras.length > 0
            ? ` Also added ${result.extras.length} exam high-frequency word(s) from the same image: ${result.extras.join(', ')}.`
            : ''
        if (!result.ok) {
          return { ok: false, message: 'No valid English words were found. Ask the user for a clearer worksheet image.', words: [], queue: [] }
        }
        if (result.noNew) {
          return {
            ok: true,
            noNew: true,
            blocked: false,
            message: `All ${result.words.length} supplied word(s) are already in the library; nothing new was added and the current review queue/schedule is unchanged.${extraNote} ${examplesNote} Do not start a review or print a Q: line.`,
            words: result.words,
            extras: result.extras,
            queue: result.queue,
            existing: result.existing,
            exampleAdded: result.exampleAdded,
            exampleNeeded: result.exampleNeeded,
            exampleRejected: result.exampleRejected,
          }
        }
        if (result.qqPending) {
          return {
            ok: true,
            qqPending: true,
            message: `Imported ${result.words.length} word(s) from the QQ image; the review is NOT started.${extraNote} ${examplesNote} Do NOT output any Q: line. Reply with one short line and tell the user to send 「开始背单词」 in QQ when they are ready. QUEUE: ${result.queue.join(', ') || '(empty)'}`,
            words: result.words,
            extras: result.extras,
            queue: result.queue,
          }
        }
        if (result.blocked) {
          return {
            ok: true,
            blocked: true,
            message: `${result.quota && result.quota.message ? result.quota.message : '今日已达上限'}. Imported ${result.words.length} words.${extraNote} ${examplesNote} The queue is kept for the next review day.`,
            words: result.words,
            extras: result.extras,
            queue: result.queue,
          }
        }
        if (result.deferred) {
          return {
            ok: true,
            deferred: true,
            message: `Imported ${result.words.length} words.${extraNote} ${examplesNote} The review routes to the selected conversation; open the Vocabulary review panel and press Start (or call vocab_start there) to ask the first question.`,
            words: result.words,
            extras: result.extras,
            queue: result.queue,
          }
        }
        const firstWord = state.words[result.first] || state.words[state.queue[0]]
        let handoff
        if (Array.isArray(result.exampleNeeded) && result.exampleNeeded.length > 0) {
          if (qqMode() && qqCanPush()) {
            qqPushText(questionLine(firstWord))
            handoff = 'The first question has been pushed to QQ by the plugin. Do NOT print any Q: or 例: line. You may call vocab_examples now to fill the missing examples, then grade the user\'s answer normally.'
          } else {
            handoff = `First call vocab_examples with fresh sentences for the exampleNeeded words, then ask only the first question now:\n${questionLine(firstWord)}`
          }
        } else {
          handoff = questionHandoff(firstWord)
        }
        return {
          ok: true,
          blocked: false,
          message: `Imported ${result.words.length} words.${extraNote} ${examplesNote} QUEUE: ${result.queue.join(', ')}. ${handoff}`,
          words: result.words,
          extras: result.extras,
          queue: result.queue,
          exampleAdded: result.exampleAdded,
          exampleNeeded: result.exampleNeeded,
          exampleRejected: result.exampleRejected,
        }
      },
    }),
    `${PLUGIN}: vocab_import tool`,
  )

  // Article images have no underlines, so the model has to choose the words.
  // The plugin keeps the choice honest: it drops basic everyday words, caps the
  // batch, and never starts the loop on its own — the user sees the list first.
  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_import_article',
      description:
        'Add the EXAM-HIGH-FREQUENCY words that occur in a plain article / reading-passage / news image (NO underlines) to the vocabulary ledger. Read the image and pass comma-separated base-form words that are high-frequency in the target exam (gaokao / CET-4 / CET-6 / kaoyan, default from the plugin config) — words a candidate is likely to meet again, NOT words that merely repeat in this article. Skip proper nouns, rare/literary words and basic everyday words; append :high to core high-frequency items and :out to words you considered but rejected as out of scope. Always pass `examples`: a JSON object mapping each picked word to a unique natural sentence containing it — use the article sentence when available; if two picked words share one sentence, keep it for one and write a fresh sentence for the other; if no sentence is visible, write one. Never reuse an example already in the library. The plugin drops its built-in basic words, removes :out/rare words, deduplicates, rejects duplicate examples, caps the batch at articleMaxWords, and does NOT start a review loop — reply with the picked list briefly, then let the user press Start (or say 开始背单词). Never repeat or store the image.',
      parameters: {
        type: 'object',
        properties: {
          words: {
            type: 'string',
            description: 'Comma-separated base-form exam high-frequency words from the article, e.g. "abandon:cet4, benefit:high, quixotic:out".',
          },
          frequency: {
            type: 'string',
            description: 'Optional extra hints: "high", "low", "normal", or comma-separated word:high pairs.',
          },
          exam: {
            type: 'string',
            description: 'Target exam level: "gaokao" | "cet4" | "cet6" | "kaoyan" | "any". Defaults to the plugin examLevel (CET-4).',
          },
          examples: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'One unique sentence per picked word, a JSON object mapping each word to a sentence containing it. Use the article sentence when available; otherwise (or when two words share a sentence) write a fresh natural sentence. Never reuse an example already in the library.',
          },
        },
        required: ['words'],
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args, exec) {
        const raw = [args && args.words ? args.words : '', args && args.frequency ? args.frequency : ''].filter(Boolean).join(',')
        const examLevel = normalizeExamLevel(args && args.exam, cfg.examLevel)
        const result = importWords(raw, sessionIdOfAgent(exec && exec.agent), {
          article: true,
          examLevel,
          examples: args && args.examples,
        })
        if (!result.ok) {
          return {
            ok: false,
            message: 'No English words were recognised in that image. Ask for a clearer photo, or for the article text pasted into the chat.',
            words: [],
            queue: [],
          }
        }
        const lines = [`Scope: high-frequency words for the ${EXAM_LEVELS[examLevel]} exam.`]
        if (result.added.length > 0) {
          lines.push(`Added ${result.added.length} article word(s) to the vocabulary ledger: ${result.added.join(', ')}.`)
        } else if (result.existing.length > 0) {
          lines.push('Those words are already in the vocabulary ledger; nothing new was added.')
        } else {
          lines.push('Nothing worth adding: the candidates were basic words or outside the exam scope.')
        }
        if (result.skippedBasic.length > 0) {
          const shown = result.skippedBasic.slice(0, 12).join(', ')
          lines.push(`Filtered out ${result.skippedBasic.length} basic word(s): ${shown}${result.skippedBasic.length > 12 ? '…' : ''}.`)
        }
        if (result.notExam.length > 0) {
          const shown = result.notExam.slice(0, 12).join(', ')
          lines.push(`Skipped ${result.notExam.length} word(s) you marked out of scope: ${shown}${result.notExam.length > 12 ? '…' : ''}.`)
        }
        if (result.overLimit.length > 0) {
          const shown = result.overLimit.slice(0, 8).join(', ')
          lines.push(`${result.overLimit.length} word(s) exceeded the per-article cap (${cfg.articleMaxWords}) and were skipped: ${shown}${result.overLimit.length > 8 ? '…' : ''}.`)
        }
        if (result.existing.length > 0 && result.added.length > 0) {
          lines.push(`Already known: ${result.existing.slice(0, 10).join(', ')}.`)
        }
        const examplesNote = exampleAdvice(result)
        if (examplesNote) {
          lines.push(examplesNote)
          if (Array.isArray(result.exampleNeeded) && result.exampleNeeded.length > 0) {
            lines.push('Call vocab_examples now with a fresh sentence for each missing word, then reply with the picked list.')
          }
        }
        lines.push(
          result.qqPending
            ? `The review is NOT running and must not start now. Reply with the picked list in one or two short lines, then tell the user to send 「开始背单词」 in QQ when they want to start. QUEUE: ${result.queue.join(', ') || '(empty)'}`
            : `The review is NOT running. Reply with the picked list in one or two short lines, then tell the user to press Start in the Vocabulary review panel or say 「开始背单词」. QUEUE: ${result.queue.join(', ') || '(empty)'}`,
        )
        return {
          ok: true,
          message: lines.join(' '),
          words: result.words,
          added: result.added,
          skippedBasic: result.skippedBasic,
          notExam: result.notExam,
          overLimit: result.overLimit,
          existing: result.existing,
          examLevel,
          queue: result.queue,
          exampleAdded: result.exampleAdded,
          exampleNeeded: result.exampleNeeded,
          exampleRejected: result.exampleRejected,
        }
      },
    }),
    `${PLUGIN}: vocab_import_article tool`,
  )

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_examples',
      description:
        'Example-sentence pass. Call with NO `examples` to list the words that still have no example sentence. Then call again with `examples`: a JSON object mapping each of those words (or any word the user wants another example for) to ONE fresh, natural sentence that contains it. New sentences are appended (up to the per-word limit); a sentence already used by any word is rejected, so always write a new sentence when the result reports a duplicate. Use this to repair `exampleNeeded` after an import, when the user says 「补例句」/「加个例句」, or to let the model write a sentence for a word that came from a bare word list.',
      parameters: {
        type: 'object',
        properties: {
          examples: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional JSON object mapping words to new sentences, e.g. {"abandon":"They had to abandon the car in the snow."}. Omit it to get the list of words with no example yet.',
          },
        },
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args) {
        const map = parseExamplesInput(args && args.examples)
        if (map.size === 0) {
          const missing = entries()
            .filter((word) => wordExamples(word).length === 0)
            .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
            .slice(0, 50)
          if (missing.length === 0) {
            return {
              ok: true,
              message: 'Every word already has at least one example sentence. To add another example, call vocab_examples with examples: {"word":"fresh sentence"}.',
              words: [],
            }
          }
          return {
            ok: true,
            message: `${missing.length} word(s) have no example sentence yet: ${missing.map((word) => word.word).join(', ')}. Write one fresh, natural English sentence for each (it must contain the word; base form when possible; it must not duplicate any existing example), then call vocab_examples with {"examples":{...}}.`,
            words: missing.map((word) => word.word),
          }
        }
        const owners = exampleOwners()
        const added = []
        const rejected = []
        const unknown = []
        let existing = 0
        for (const [wordKey, sentences] of map) {
          const word = state.words[wordKey]
          if (!word) {
            unknown.push(wordKey)
            continue
          }
          for (const sentence of sentences) {
            const outcome = attachExample(word, sentence, 'example-tool', owners)
            if (outcome.status === 'added') added.push({ word: wordKey, sentence })
            else if (outcome.status === 'existing') existing += 1
            else if (outcome.status === 'duplicate') rejected.push({ word: wordKey, sentence, reason: 'duplicate', owner: outcome.owner })
            else if (outcome.status === 'no-word') rejected.push({ word: wordKey, sentence, reason: 'missing-word' })
            else if (outcome.status === 'full') rejected.push({ word: wordKey, sentence, reason: 'limit' })
          }
        }
        const parts = []
        if (added.length > 0) parts.push(`Attached ${added.length} new example sentence(s) to ${new Set(added.map((item) => item.word)).size} word(s).`)
        else parts.push('No new example sentence was attached.')
        if (existing > 0) parts.push(`${existing} sentence(s) were already attached to that word.`)
        if (rejected.length > 0) {
          const why = (item) =>
            item.reason === 'duplicate'
              ? `already used for ${item.owner}`
              : item.reason === 'missing-word'
                ? 'it does not contain the word'
                : 'the word already has the maximum number of examples'
          parts.push(`Rejected ${rejected.length} sentence(s): ${rejected.slice(0, 6).map((item) => `${item.word} (${why(item)})`).join('; ')}${rejected.length > 6 ? '…' : ''}.`)
          parts.push(`Write a fresh, natural sentence for each rejected word that uses the word and duplicates nothing, then call vocab_examples again: ${[...new Set(rejected.map((item) => item.word))].join(', ')}.`)
        }
        if (unknown.length > 0) parts.push(`Not in the library (ignored): ${[...new Set(unknown)].join(', ')}.`)
        if (added.length > 0) {
          markTick()
          saveLedger()
          ctx.logger?.info?.(`${PLUGIN}: [examples] added ${added.length} unique example(s)`)
        }
        return {
          ok: added.length > 0,
          message: parts.join(' '),
          added: added.map((item) => item.word),
          rejected: rejected.map((item) => ({ word: item.word, reason: item.reason })),
          unknown: [...new Set(unknown)],
        }
      },
    }),
    `${PLUGIN}: vocab_examples tool`,
  )

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_start',
      description: 'Start or resume a vocabulary review session from the saved queue. Use when the user asks to start/continue reviewing vocabulary.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOutput,
      async execute(_args, exec) {
        const callerId = sessionIdOfAgent(exec && exec.agent)
        const result = startLoop(callerId)
        if (!result.ok) {
          if (result.error === 'quota') {
            return { ok: false, message: `${result.quota && result.quota.message ? result.quota.message : '今日已达上限'}. Queue kept: ${result.queue.join(', ')}` }
          }
          if (result.error === 'no-due') {
            const next = Number.isFinite(result.nextDueAt) ? ` The next word is due at ${clockText(result.nextDueAt)}.` : ''
            return { ok: false, message: `Nothing is due right now — every word is scheduled in the future.${next}` }
          }
          return { ok: false, message: 'There are no words in the review ledger yet. Upload a worksheet image and call vocab_import, or an article image and call vocab_import_article.' }
        }
        const routed = routedSessionId()
        if (routed && callerId && routed !== callerId) {
          issueContinue(routed)
          return {
            ok: true,
            message: `Review running in the selected conversation (${routed}). Queue: ${result.queue.join(', ')}.`,
            queue: result.queue,
          }
        }
        return {
          ok: true,
          message: `Review running. QUEUE: ${result.queue.join(', ')}. ${questionHandoff(result.word)}`,
          queue: result.queue,
        }
      },
    }),
    `${PLUGIN}: vocab_start tool`,
  )

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_stop',
      description: 'Stop the active vocabulary review loop. Keeps the ledger and the queue; no further question is issued and no message is added to the transcript. Use only when the user asks to stop.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOutput,
      async execute() {
        stopLoop()
        return { ok: true, message: 'Review loop stopped. The queue is kept; press Start in the panel (or call vocab_start) to resume.' }
      },
    }),
    `${PLUGIN}: vocab_stop tool`,
  )

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_stats',
      description: 'Read a compact vocabulary review summary: due count, wrong-word count, fuzzy-word count, total words, current queue, loop state, daily quota counters, example-sentence coverage and how many words are ready for the spelling stage.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOutput,
      async execute() {
        const summary = publicState()
        const next = summary.idleReason && Number.isFinite(summary.idleReason.nextDueAt)
          ? ` · next due ${clockText(summary.idleReason.nextDueAt)}`
          : summary.nextDueAt
            ? ` · next due ${clockText(summary.nextDueAt)}`
            : ''
        const examplesMissing = summary.examplesMissing > 0
          ? ` · ${summary.examplesMissing} without example (${(summary.examplesMissingWords || []).slice(0, 12).join(', ')}${summary.examplesMissing > 12 ? '…' : ''})`
          : ''
        return {
          ok: true,
          message: `DUE: ${summary.dueNow} due now · ${summary.wrongCount} wrong · ${summary.fuzzyCount} fuzzy · ${summary.total} words · loop ${summary.loop}${next} · today ${summary.counters.total} questions (${summary.counters.spelling || 0} spelling) · examples ${summary.examplesCount}${examplesMissing} · spelling stage: ${summary.spellingReady} ready. QUEUE: ${summary.queue.join(', ') || '(empty)'}`,
          ...summary,
        }
      },
    }),
    `${PLUGIN}: vocab_stats tool`,
  )

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_weekly_report',
      description:
        'Weekly coaching: returns the last-7-days digest plus the candidate lists for next week (FOCUS = new words worth learning first, IMPORTANT = weak words to drill more often). Call it when the user asks for a weekly review, a level evaluation or a study plan. After the tool result, reply with exactly four lines and nothing else: "LEVEL: ...", "FOCUS: word, word", "IMPORTANT: word, word", "ADVICE: ..." — only words from the candidate lists. The plugin parses those lines, marks the words (priority / important) and pushes the report.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOutput,
      async execute(_args, exec) {
        if (state.loop === 'running') {
          return { ok: false, message: 'The review loop is running: stop it first, then ask for the weekly report.' }
        }
        const target = routedSessionId() || selectedSessionId() || sessionIdOfAgent(exec && exec.agent) || ''
        if (!state.weekly.pendingAt) {
          state.weekly.pendingAt = Date.now()
          state.weekly.pendingSessionId = target
          saveLedger()
        }
        const digest = weeklyDigest()
        return {
          ok: true,
          message: `${digest}\n\nNow reply with exactly the four lines above (LEVEL / FOCUS / IMPORTANT / ADVICE).`,
          digest,
        }
      },
    }),
    `${PLUGIN}: vocab_weekly_report tool`,
  )

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_review_wrong',
      description:
        'Start a wrong-words-only review pass in the selected conversation: every word that is currently on the wrong track is asked once (highest error count first), without touching the new-word budget. Use when the user asks to review mistakes / wrong words. The plugin schedules and pushes the questions; answer grading follows the normal protocol.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOutput,
      async execute(_args, exec) {
        const callerId = sessionIdOfAgent(exec && exec.agent)
        const result = startWrongReview(callerId || '')
        if (!result.ok) {
          const message =
            result.error === 'no-wrong'
              ? 'The wrong-word pool is empty: run a normal review first, failed words join it automatically.'
              : result.error === 'no-session'
                ? 'Select a conversation first.'
                : result.error === 'quota'
                  ? `${result.quota && result.quota.message ? result.quota.message : 'Daily limit reached'}.`
                  : 'Could not start the wrong-word review.'
          return { ok: false, message }
        }
        const head = state.words[state.queue[0]]
        return {
          ok: true,
          message: `Wrong-words review started for ${result.available} word(s). ${questionHandoff(head)}`,
          queue: result.queue,
        }
      },
    }),
    `${PLUGIN}: vocab_review_wrong tool`,
  )

  ctx.effect(
    () => ctx.tools.register({
      name: 'vocab_tag_frequency',
      description:
        'Exam-frequency tagging pass for the waiting new words. Returns up to `limit` (default 40, max 200) never-asked words that have no model frequency tag yet; reply with exactly one line "FREQ: word:high, word:normal, word:low, …" using only the listed words. Tagging lets the daily new-word phase ask exam high-frequency words first. Call it again for the next batch if the user wants all waiting words tagged.',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: 'How many words to tag in this batch (1–200, default 40). Use a larger batch to tag a big backlog in fewer calls.',
          },
        },
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args, exec) {
        const callerId = sessionIdOfAgent(exec && exec.agent) || ''
        const requested = Number(args && args.limit)
        const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, Math.trunc(requested))) : 40
        const words = entries()
          .filter((word) => isNewWord(word) && word.freqTagged !== true)
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
          .slice(0, limit)
        if (words.length === 0) {
          return { ok: true, message: 'Every waiting new word already has an exam-frequency tag. Nothing to tag.' }
        }
        state.freqTag = { at: Date.now(), sessionId: callerId, words: words.map((word) => word.word) }
        saveLedger()
        return {
          ok: true,
          message: `Tag these ${words.length} waiting new words by exam frequency. Reply with exactly one line and nothing else: "FREQ: word:high, word:normal, word:low, …" — only these words.\nwords: ${words.map((word) => `${word.word}(${word.freq})`).join(', ')}`,
          words: words.map((word) => word.word),
        }
      },
    }),
    `${PLUGIN}: vocab_tag_frequency tool`,
  )

  // ── Reminders (timestamp comparison, at most N per day) ──────────────────
  function checkReminder() {
    if (settings.reminderMaxPerDay <= 0) return
    const today = todayKey()
    if (settings.remindCountDate !== today) {
      settings.remindCountDate = today
      settings.remindCount = 0
      saveSettings()
    }
    if (settings.lastRemindedDate === today && settings.remindCount >= settings.reminderMaxPerDay) return
    const all = entries()
    if (all.length === 0) return
    const earliest = all.reduce((min, word) => Math.min(min, word.dueAt), Number.POSITIVE_INFINITY)
    const now = Date.now()
    if (now < earliest) return
    if (settings.remindCount > 0 && settings.lastRemindAt !== null && now - settings.lastRemindAt < REMINDER_MIN_GAP_MS) return
    settings.remindCount += 1
    settings.remindCountDate = today
    settings.lastRemindedDate = today
    settings.lastRemindAt = now
    saveSettings()
    state.reminderVersion += 1
    state.reminderAt = now
    state.reminderDueCount = dueNowList(now).length
    saveLedger()
    ctx.logger?.info?.(`${PLUGIN}: reminder #${settings.remindCount} today for ${state.reminderDueCount} due words`)
    if (state.loop !== 'running') {
      const binding = qqBinding()
      if (qqMode() && binding.target) {
        qqPushText(`⏰ 词汇复习提醒：今天有 ${state.reminderDueCount} 个单词到期。回复「开始背单词」继续复习。`)
      }
    }
  }

  ctx.effect(() => scheduleInterval(checkReminder, REMINDER_TICK_MS), `${PLUGIN}: reminder timer`)
  ctx.effect(() => scheduleTimeout(checkReminder, 2_000), `${PLUGIN}: reminder startup check`)

  // ── Proactive QQ question push (req: 复习词到期时自动推送提问) ────────────
  // A reminder line is passive; this actually asks the first due review word in
  // the QQ chat once it is due, and starts the loop so the answer gets graded.
  // Throttled three ways: cooldown between pushes, a daily cap, and a daytime
  // window — otherwise a backlog of 20 due words would turn into 20 pushes.
  function qqCanPush() {
    if (qqBuiltinConnected()) return Boolean(state.qqTarget)
    const binding = qqBinding()
    return Boolean(binding.available && binding.target)
  }

  function checkDuePush() {
    if (settings.qqDuePush === false || cfg.qqDuePush !== true) return
    if (cfg.qqDuePushMaxPerDay <= 0) return
    if (state.loop === 'running') return
    // The day's new words come first; pushing reviews must not jump that queue.
    if (newWordsLeft() > 0) return
    const now = Date.now()
    const hour = new Date(now).getHours()
    if (cfg.qqDuePushToHour > cfg.qqDuePushFromHour) {
      if (hour < cfg.qqDuePushFromHour || hour >= cfg.qqDuePushToHour) return
    }
    const today = todayKey()
    if (state.duePushCountDate !== today) {
      state.duePushCountDate = today
      state.duePushCount = 0
    }
    if (state.duePushCount >= cfg.qqDuePushMaxPerDay) return
    if (Number.isFinite(state.duePushAt) && now - state.duePushAt < cfg.qqDuePushCooldownMinutes * 60_000) return
    if (!qqMode() || !qqCanPush()) return
    const target = routedSessionId() || selectedSessionId() || ''
    if (!target) return
    const due = dueNowList(now).filter((word) => !isNewWord(word))
    if (due.length === 0) return
    const started = startLoop(target)
    if (!started.ok) return
    state.duePushAt = now
    state.duePushCount += 1
    saveLedger()
    const head = state.words[state.queue[0]]
    const wrongCount = due.filter((word) => word.tier === 'wrong').length
    const fuzzyCount = due.filter((word) => word.tier === 'fuzzy').length
    if (head) {
      qqPushText(`⏰ 有 ${due.length} 个复习词到期（错 ${wrongCount} · 存疑 ${fuzzyCount}）。开始复习，第一题：\n${questionLine(head)}`)
    }
    ctx.logger?.info?.(`${PLUGIN}: [qq] due push #${state.duePushCount} today (${due.length} due reviews)`)
  }

  ctx.effect(() => scheduleInterval(checkDuePush, REMINDER_TICK_MS), `${PLUGIN}: due-push timer`)

  // ── Weekly coaching (v2.5.0) ─────────────────────────────────────────────
  // Once a week the plugin hands the model a deterministic digest of the last
  // seven days plus candidate lists, and the model answers with four lines:
  // LEVEL / FOCUS / IMPORTANT / ADVICE. The plugin validates the words, marks
  // them, and pushes the report to QQ. The model never sees raw ledger control:
  // it can only choose among words the plugin offers.
  const WEEKLY_INTERVAL_MS = 7 * 86400_000
  const WEEKLY_PENDING_TIMEOUT_MS = 15 * 60_000
  let weeklyPromptToken = 0

  function weeklyPeriodStats() {
    const days = []
    const history = Array.isArray(state.history) ? state.history : []
    // History holds completed days only; together with today this makes seven.
    for (const day of history.slice(-6)) {
      days.push({ date: day.date, asked: day.asked || 0, errors: day.errors || 0, fuzzy: day.fuzzy || 0 })
    }
    days.push({
      date: todayKey(),
      asked: state.dailyCounters.total || 0,
      errors: state.dailyCounters.errors || 0,
      fuzzy: state.dailyCounters.fuzzy || 0,
    })
    const asked = days.reduce((sum, day) => sum + day.asked, 0)
    const errors = days.reduce((sum, day) => sum + day.errors, 0)
    const fuzzy = days.reduce((sum, day) => sum + day.fuzzy, 0)
    const activeDays = days.filter((day) => day.asked > 0).length
    return { days, asked, errors, fuzzy, activeDays }
  }

  function weeklyCandidates() {
    const all = entries()
    const freshWords = all
      .filter((word) => isNewWord(word))
      .sort((a, b) => {
        const weight = (word) => (word.freq === 'high' ? 2 : word.source === 'exam' ? 1 : 0)
        return weight(b) - weight(a) || a.createdAt - b.createdAt
      })
      .slice(0, 30)
    const weakWords = all
      .filter((word) => word.errors > 0 || word.fuzzy > 0)
      .sort((a, b) => b.errors - a.errors || b.fuzzy - a.fuzzy || (b.lastErrorAt || 0) - (a.lastErrorAt || 0))
      .slice(0, 25)
    return {
      fresh: freshWords.map((word) => word.word),
      weak: weakWords.map((word) => `${word.word}${word.meaning ? `(${word.meaning})` : ''}`),
      freshKeys: new Set(freshWords.map((word) => word.word)),
      weakKeys: new Set(weakWords.map((word) => word.word)),
    }
  }

  function weeklyDigest() {
    const stats = weeklyPeriodStats()
    const all = entries()
    const tiers = { wrong: 0, fuzzy: 0, ok: 0, new: 0 }
    for (const word of all) {
      const tier = isNewWord(word) ? 'new' : word.tier === 'wrong' || word.tier === 'fuzzy' ? word.tier : 'ok'
      tiers[tier] += 1
    }
    const { fresh, weak } = weeklyCandidates()
    const accuracy = stats.asked > 0 ? Math.round(((stats.asked - stats.errors - stats.fuzzy) / stats.asked) * 100) : 0
    return [
      '[weekly review data]',
      `period: last 7 days — ${stats.asked} questions, ${stats.errors} wrong, ${stats.fuzzy} doubtful, ${stats.activeDays} active days, accuracy ≈ ${accuracy}%`,
      `daily: ${stats.days.map((day) => `${day.date}:${day.asked}/${day.errors}`).join(' ')}`,
      `ledger: ${all.length} words — new ${tiers.new}, correct track ${tiers.ok}, doubtful ${tiers.fuzzy}, wrong ${tiers.wrong}`,
      `due now: ${dueNowList().length}`,
      `candidate new words: ${fresh.join(', ') || '(none)'}`,
      `weak words (errors/fuzzy): ${weak.join(', ') || '(none)'}`,
      'Write the weekly report in the user\'s language as exactly these four lines and nothing else:',
      'LEVEL: <one short evaluation of the current English level and what is weakest>',
      `FOCUS: <up to ${cfg.weeklyFocusWords} words from the candidate list, comma separated>`,
      `IMPORTANT: <up to ${cfg.weeklyImportantWords} words from the weak list that deserve more frequent review, comma separated>`,
      'ADVICE: <one or two concrete sentences for next week>',
    ].join('\n')
  }

  function weeklyActiveFor(agentId) {
    return Boolean(state.weekly.pendingAt)
      && typeof agentId === 'string'
      && agentId !== ''
      && agentId === state.weekly.pendingSessionId
  }

  function weeklyText(agentId) {
    return weeklyActiveFor(agentId) ? weeklyDigest() : ''
  }

  function parseWeeklyReport(text) {
    const pick = (re) => {
      const match = re.exec(text)
      return match && match[1] ? String(match[1]).trim() : ''
    }
    const level = pick(/^\s*LEVEL\s*[:：]\s*(.+)$/im)
    const focusRaw = pick(/^\s*FOCUS\s*[:：]\s*(.+)$/im)
    const importantRaw = pick(/^\s*IMPORTANT\s*[:：]\s*(.+)$/im)
    const advice = pick(/^\s*ADVICE\s*[:：]\s*(.+)$/im)
    if (!level && !focusRaw && !importantRaw) return null
    const split = (raw) =>
      raw
        .split(/[,，、;；]+/u)
        .map((item) => normalizeWord(item.split(/[（(]/u)[0]))
        .filter(Boolean)
    return { level, focus: split(focusRaw), important: split(importantRaw), advice, raw: String(text).slice(0, 2000) }
  }

  function weeklyQqText(report) {
    const focus = report.focus.length > 0 ? report.focus.join(', ') : '（无）'
    const important = report.important.length > 0 ? report.important.join(', ') : '（无）'
    return [
      '📊 本周复盘',
      `水平：${report.level || '—'}`,
      `下周优先新词：${focus}`,
      `加强复习：${important}`,
      report.advice ? `建议：${report.advice}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  }

  function applyWeeklyReport(parsed, sessionId) {
    const now = Date.now()
    // Only words the digest actually offered are accepted: FOCUS must still be
    // a waiting new word, IMPORTANT must still be one of the offered weak words.
    const { freshKeys, weakKeys } = weeklyCandidates()
    const focus = []
    for (const key of parsed.focus) {
      const word = state.words[key]
      if (!word) continue
      if (!freshKeys.has(key)) continue
      word.priority = true
      word.priorityUntil = now + cfg.priorityDays * 86400_000
      focus.push(key)
      if (focus.length >= cfg.weeklyFocusWords) break
    }
    const important = []
    for (const key of parsed.important) {
      const word = state.words[key]
      if (!word) continue
      if (!weakKeys.has(key)) continue
      // Only words that actually failed or were doubtful can be "important".
      if (!(word.errors > 0 || word.fuzzy > 0)) continue
      word.important = true
      word.importantUntil = now + cfg.importantDays * 86400_000
      important.push(key)
      if (important.length >= cfg.weeklyImportantWords) break
    }
    const stats = weeklyPeriodStats()
    const report = {
      at: now,
      level: parsed.level.slice(0, 240),
      advice: parsed.advice.slice(0, 400),
      focus,
      important,
      asked: stats.asked,
      errors: stats.errors,
      fuzzy: stats.fuzzy,
      activeDays: stats.activeDays,
      raw: parsed.raw,
      sessionId: typeof sessionId === 'string' ? sessionId : '',
    }
    state.weekly.lastAt = now
    state.weekly.pendingAt = null
    state.weekly.pendingSessionId = ''
    state.weekly.report = report
    state.weekly.reports = [...(state.weekly.reports || []), report].slice(-8)
    markTick()
    saveLedger()
    ctx.logger?.info?.(
      `${PLUGIN}: weekly report level=${report.level ? 'set' : 'none'} focus=${focus.length} important=${important.length}`,
    )
    if (qqMode()) qqPushText(weeklyQqText(report))
    return report
  }

  function requestWeeklyReport(manual = false) {
    const target = routedSessionId() || selectedSessionId() || ''
    if (!target) return { ok: false, error: 'no-session' }
    if (state.weekly.pendingAt) return { ok: false, error: 'pending', pendingAt: state.weekly.pendingAt }
    if (state.loop === 'running') return { ok: false, error: 'review-running' }
    const now = Date.now()
    state.weekly.pendingAt = now
    state.weekly.pendingSessionId = target
    state.weekly.lastAttemptAt = now
    saveLedger()
    const token = ++weeklyPromptToken
    void Promise.resolve()
      .then(() => {
        if (token !== weeklyPromptToken) return
        return ctx.sessionController.prompt(
          {
            requestId: `vocab-review-weekly-${randomUUID()}`,
            sessionId: target,
            mode: 'queue',
            content: [{ type: 'text', text: cfg.weeklyPrompt }],
          },
          new AbortController().signal,
        )
      })
      .catch((error) => {
        state.weekly.pendingAt = null
        state.weekly.pendingSessionId = ''
        saveLedger()
        ctx.logger?.warn?.(
          `${PLUGIN}: weekly prompt failed: ${String(error && error.message ? error.message : error)}`,
        )
      })
    return { ok: true, sessionId: target, manual }
  }

  function weeklyDue(now = Date.now()) {
    if (state.weekly.lastAt && now - state.weekly.lastAt < WEEKLY_INTERVAL_MS) return false
    // A timed-out or failed attempt also waits for next week. Without this, the
    // 15-minute pending timeout made the very next one-minute tick ask again.
    if (state.weekly.lastAttemptAt && now - state.weekly.lastAttemptAt < WEEKLY_INTERVAL_MS) return false
    if (!state.weekly.lastAt) {
      const all = entries()
      if (all.length === 0) return false
      if (all.filter((word) => !isNewWord(word)).length < 10) return false
      const first = all.reduce((min, word) => Math.min(min, Number(word.createdAt) || now), now)
      if (now - first < WEEKLY_INTERVAL_MS) return false
    }
    return true
  }

  function checkWeekly() {
    if (!cfg.weeklyReview) return
    const now = Date.now()
    if (state.weekly.pendingAt) {
      if (now - state.weekly.pendingAt > WEEKLY_PENDING_TIMEOUT_MS) {
        state.weekly.pendingAt = null
        state.weekly.pendingSessionId = ''
        state.weekly.lastAttemptAt = now
        saveLedger()
        ctx.logger?.warn?.(`${PLUGIN}: weekly report got no parseable reply; retrying next week`)
      }
      return
    }
    if (!weeklyDue(now)) return
    if (state.loop === 'running') return
    const hour = new Date(now).getHours()
    if (cfg.weeklyToHour > cfg.weeklyFromHour && (hour < cfg.weeklyFromHour || hour >= cfg.weeklyToHour)) return
    const target = routedSessionId() || selectedSessionId() || ''
    if (!target) return
    if (turnInFlightFor(target)) return
    const result = requestWeeklyReport(false)
    if (result.ok) ctx.logger?.info?.(`${PLUGIN}: weekly report requested in ${target}`)
  }

  ctx.effect(() => scheduleInterval(checkWeekly, REMINDER_TICK_MS), `${PLUGIN}: weekly timer`)
  ctx.effect(() => scheduleTimeout(checkWeekly, 20_000), `${PLUGIN}: weekly startup check`)

  // ── Strong-pause Stop (req. 8) ───────────────────────────────────────────
  // Same cancellation sequence as dsh-interrupt-button: cancel the selected
  // session's turn, kill its background jobs and terminals, interrupt its
  // child agents. Silent: no prompt, no steer, no transcript row.
  async function strongPause() {
    const sessionId = routedSessionId()
    const report = { sessionId: sessionId || null, accepted: false, agentCancelled: false, jobs: 0, terminals: 0, subagents: 0 }
    if (!sessionId) return report
    const agent = ctx.agents.get(sessionId)
    const caller = agent ? agent.id : sessionId
    if (agent && agent.status === 'running') {
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        report.agentCancelled = true
        report.accepted = true
      } catch (error) {
        ctx.logger?.warn?.(`${PLUGIN}: agent.cancel failed: ${String(error)}`)
      }
    }
    const jobs = ctx.get('jobs')
    if (jobs) {
      try {
        for (const job of jobs.list(caller)) {
          if (job.status !== 'running' && job.status !== 'stopping') continue
          try {
            jobs.kill(job.id, caller, 'vocabulary review stop')
            report.jobs += 1
            report.accepted = true
          } catch {
            /* foreign or already settled */
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`${PLUGIN}: jobs.list failed: ${String(error)}`)
      }
    }
    const terminals = ctx.get('terminals')
    if (agent && terminals) {
      try {
        for (const term of terminals.list(agent)) {
          try {
            await terminals.kill(agent, term.id, 'vocabulary review stop')
            report.terminals += 1
            report.accepted = true
          } catch {
            /* already closed */
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`${PLUGIN}: terminals.list failed: ${String(error)}`)
      }
    }
    const subagents = ctx.get('subagents')
    if (subagents) {
      try {
        const children = await subagents.listDescendants(sessionId)
        for (const child of children || []) {
          if (!child || child.kind !== 'child') continue
          try {
            subagents.interrupt(child.id, agent ? { kind: 'ancestor', agent } : { kind: 'user' })
            report.subagents += 1
            report.accepted = true
          } catch {
            /* not owned / already done */
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`${PLUGIN}: subagent interrupt failed: ${String(error)}`)
      }
    }
    try {
      const goals = ctx.get('goals')
      if (goals && agent && typeof goals.get === 'function') {
        const goal = goals.get(agent)
        if (goal && goal.phase === 'active' && goal.activation === 'armed' && typeof goals.disarm === 'function') goals.disarm(agent)
      }
    } catch {
      /* the goals service is optional */
    }
    state.interruptAt = Date.now()
    saveLedger()
    return report
  }

  function turnInFlightFor(sessionId) {
    const agent = sessionId ? ctx.agents.get(sessionId) : undefined
    return Boolean(agent && agent.status === 'running')
  }

  // Diagnostics: is the browser half registered in this Host's client module
  // graph? A null clientPath means a page reload cannot load the sidebar entry.
  let clientDiagCache = { at: 0, value: null }
  function clientDiagnostics() {
    if (clientDiagCache.value !== null && Date.now() - clientDiagCache.at < 5_000) return clientDiagCache.value
    let clientPath = null
    try {
      const modules = ctx.get('clientModules')
      if (modules && typeof modules.clientPath === 'function') clientPath = modules.clientPath('dsh-vocab-review') || null
    } catch (error) {
      clientPath = `error: ${String(error)}`
    }
    const value = { clientPath, registered: typeof clientPath === 'string' && !clientPath.startsWith('error:') }
    clientDiagCache = { at: Date.now(), value }
    return value
  }

  // ── Compact state for the sidebar panel and the local API ────────────────
  function qqStatus() {
    const builtin = qqBuiltinStatus()
    const binding = qqBinding()
    const definition = qqTool()
    const rows = sessionCache.rows || []
    const bound = rows.find((row) => row.sessionId === binding.sessionId)
    const owner = binding.ownerOpenId || ''
    const builtinActive = builtin.configured
    return {
      transport: builtinActive ? 'builtin' : binding.available || definition ? 'bot' : 'none',
      builtin,
      installed: Boolean(builtinActive || binding.available || definition),
      available: builtinActive ? builtin.state === 'connected' : Boolean(binding.available && binding.sessionId && binding.target),
      bound: builtinActive ? builtin.state === 'connected' : Boolean(binding.available && binding.sessionId),
      tool: Boolean(definition),
      channel: settings.channel,
      mode: qqMode(),
      sessionId: builtinActive ? '' : binding.sessionId || '',
      sessionTitle: builtinActive ? '内置 QQ' : bound ? bound.title : '',
      owner: builtinActive ? '' : owner ? `${owner.slice(0, 4)}…` : '',
      statePath: binding.path,
      lastSendAt: Number.isFinite(state.qqLastSendAt) ? state.qqLastSendAt : null,
      error: builtinActive
        ? builtin.error || state.qqError
        : state.qqError || binding.error || (definition ? '' : 'send_qq_message 工具不可用：未安装或未启用 QQ 机器人插件'),
    }
  }

  function publicState() {
    ensureDay()
    const now = Date.now()
    const end = endOfToday()
    const all = entries()
    const wrong = all.filter((word) => word.errors > 0)
    const recentErrors = wrong
      .slice()
      .sort((a, b) => (b.lastErrorAt || 0) - (a.lastErrorAt || 0))
      .slice(0, cfg.maxRecentErrors)
      .map((word) => ({
        word: word.word,
        meaning: word.meaning,
        example: wordExamples(word)[0] || '',
        errors: word.errors,
        lastErrorAt: word.lastErrorAt,
      }))
    // The wrong-word book: every word that ever failed or was only half
    // recognised, hardest first. Capped so the 2s panel poll stays small.
    const weakWords = all
      .filter((word) => word.errors > 0 || word.fuzzy > 0)
      .sort((a, b) => (b.errors - a.errors) || (b.fuzzy - a.fuzzy) || ((b.lastErrorAt || 0) - (a.lastErrorAt || 0)))
      .slice(0, 60)
      .map((word) => ({
        word: word.word,
        meaning: word.meaning,
        example: wordExamples(word)[0] || '',
        errors: word.errors,
        fuzzy: word.fuzzy,
        stage: word.stage,
        tier: word.tier || 'ok',
        dueAt: word.dueAt,
      }))
    const dueList = all.filter((word) => word.dueAt <= now)
    const dueTiers = { wrong: 0, fuzzy: 0, ok: 0, new: 0 }
    for (const word of dueList) {
      const tier = isNewWord(word) ? 'new' : word.tier === 'wrong' || word.tier === 'fuzzy' ? word.tier : 'ok'
      dueTiers[tier] += 1
    }
    const tiers = { wrong: 0, fuzzy: 0, ok: 0, new: 0 }
    for (const word of all) {
      const tier = isNewWord(word) ? 'new' : word.tier === 'wrong' || word.tier === 'fuzzy' ? word.tier : 'ok'
      tiers[tier] += 1
    }
    const exampleCount = all.reduce((sum, word) => sum + wordExamples(word).length, 0)
    const exampleMissingWords = all
      .filter((word) => wordExamples(word).length === 0)
      .map((word) => word.word)
    const spellingStats = all.reduce(
      (acc, word) => {
        acc.correct += Number.isFinite(word.spellingCorrect) ? word.spellingCorrect : 0
        acc.wrong += Number.isFinite(word.spellingWrong) ? word.spellingWrong : 0
        return acc
      },
      { correct: 0, wrong: 0 },
    )
    return {
      loop: state.loop,
      idleReason: state.idleReason,
      nextDueAt: nextDueAt(now),
      queue: state.queue.slice(),
      pendingWord: state.pendingWord,
      activeSessionId: state.activeSessionId,
      selectedSessionId: selectedSessionId(),
      turnInFlight: turnInFlightFor(routedSessionId()),
      qq: qqStatus(),
      client: clientDiagnostics(),
      interruptAt: Number.isFinite(state.interruptAt) ? state.interruptAt : null,
      dueNow: dueList.length,
      dueToday: all.filter((word) => word.dueAt <= end).length,
      dueTiers,
      tiers,
      newCount: tiers.new,
      wrongCount: wrong.length,
      fuzzyCount: all.filter((word) => word.fuzzy > 0).length,
      total: all.length,
      examplesCount: exampleCount,
      examplesMissing: exampleMissingWords.length,
      examplesMissingWords: exampleMissingWords.slice(0, 50),
      spellingReady: all.filter((word) => questionMode(word) === 'spelling').length,
      spellingAfterCorrect: cfg.spellingAfterCorrect,
      spellingCorrect: spellingStats.correct,
      spellingWrong: spellingStats.wrong,
      recentErrors,
      weakWords,
      verifyAnswers: cfg.verifyAnswers,
      lastConflict: state.lastConflict || null,
      conflicts: Array.isArray(state.conflicts) ? state.conflicts.slice(-5) : [],
      counters: { ...state.dailyCounters },
      history: Array.isArray(state.history) ? state.history.slice(-14) : [],
      lastImport: state.lastImport || null,
      quota: state.quota,
      diag: {
        lastSaveMs: diag.lastSaveMs,
        lastSaveAt: diag.lastSaveAt,
        ledgerBytes: diag.ledgerBytes,
        words: all.length,
        queueLength: state.queue.length,
        verifyAnswers: cfg.verifyAnswers,
        examLevel: cfg.examLevel,
        articleMaxWords: cfg.articleMaxWords,
        ladder: cfg.ladderMinutes.slice(),
        fuzzyLadder: cfg.fuzzyLadderMinutes.slice(),
        retryDelayMinutes: cfg.retryDelayMinutes,
        newWordsPerBatch: cfg.newWordsPerBatch,
        maxRepsPerDay: cfg.maxRepsPerDay,
        spellingAfterCorrect: cfg.spellingAfterCorrect,
        maxExamplesPerWord: cfg.maxExamplesPerWord,
        qqDuePushCooldownMinutes: cfg.qqDuePushCooldownMinutes,
        qqDuePushMaxPerDay: cfg.qqDuePushMaxPerDay,
        lapses: all.reduce((sum, word) => sum + (word.lapses || 0), 0),
      },
      settings: {
        dailyNewLimit: settings.dailyNewLimit,
        dailyTotalLimit: settings.dailyTotalLimit,
        dailyMinutesLimit: settings.dailyMinutesLimit,
        reminderMaxPerDay: settings.reminderMaxPerDay,
        qqDuePush: settings.qqDuePush !== false,
        channel: settings.channel,
      },
      duePush: {
        enabled: settings.qqDuePush !== false && cfg.qqDuePush,
        lastAt: Number.isFinite(state.duePushAt) ? state.duePushAt : null,
        countToday: state.duePushCountDate === todayKey() ? state.duePushCount : 0,
        maxPerDay: cfg.qqDuePushMaxPerDay,
        cooldownMinutes: cfg.qqDuePushCooldownMinutes,
        fromHour: cfg.qqDuePushFromHour,
        toHour: cfg.qqDuePushToHour,
      },
      reminder: {
        version: state.reminderVersion,
        at: state.reminderAt,
        dueCount: state.reminderDueCount,
        remindedToday: settings.lastRemindedDate === todayKey() && settings.remindCount > 0,
        countToday: settings.remindCountDate === todayKey() ? settings.remindCount : 0,
        maxPerDay: settings.reminderMaxPerDay,
      },
      focus: state.focus && state.focus.mode === 'wrong'
        ? { mode: 'wrong', asked: (state.focus.asked || []).length, at: state.focus.at }
        : null,
      phase: state.phase || 'new',
      phaseInfo: {
        newAsked: state.dailyCounters.new || 0,
        newLimit: settings.dailyNewLimit,
        newLeft: newWordsLeft(),
        newWaiting: all.filter((word) => isNewWord(word)).length,
        untaggedNew: all.filter((word) => isNewWord(word) && word.freqTagged !== true).length,
        newByFreq: all
          .filter((word) => isNewWord(word))
          .reduce(
            (acc, word) => {
              const key = word.freq === 'high' || word.freq === 'low' ? word.freq : 'normal'
              acc[key] += 1
              return acc
            },
            { high: 0, normal: 0, low: 0 },
          ),
        wrongPool: all.filter((word) => word.tier === 'wrong' && !isNewWord(word)).length,
        wrongAskedToday: wrongPassState().asked.length,
        wrongPassEnabled: cfg.wrongPassPerDay !== false,
      },
      wrongAvailable: all.filter((word) => word.tier === 'wrong' && !isNewWord(word)).length,
      weekly: {
        lastAt: state.weekly.lastAt,
        nextAt: state.weekly.lastAt ? state.weekly.lastAt + 7 * 86400_000 : null,
        pending: Boolean(state.weekly.pendingAt),
        pendingAt: state.weekly.pendingAt,
        due: weeklyDue(),
        report: state.weekly.report || null,
        reports: (state.weekly.reports || []).slice(-3),
        priorityCount: all.filter((word) => isPriority(word)).length,
        importantCount: all.filter((word) => isImportant(word)).length,
      },
      updatedAt: state.updatedAt,
    }
  }

  async function stateWithSessions(extra = {}) {
    const selected = await ensureSelectedSession()
    const sessions = await listSessionOptions()
    return { ...publicState(), selectedSessionId: selected || '', sessions, ...extra }
  }

  // ── Host HTTP route used by the sidebar panel (same-origin) ──────────────
  function trusted(req) {
    const origin = req.headers.origin
    if (!origin) return true
    try {
      const url = new URL(origin)
      if (url.protocol === 'dsh-app:' || url.protocol === 'file:') return true
      return url.host === req.headers.host
    } catch {
      return false
    }
  }

  function writeJson(res, status, value) {
    const body = JSON.stringify(value)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  function writeText(res, status, contentType, body, headers = {}) {
    res.writeHead(status, {
      'content-type': contentType,
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
      ...headers,
    })
    res.end(body)
  }

  // ── Wrong-word book actions + CSV export ─────────────────────────────────
  function wordAction(op, raw) {
    const key = normalizeWord(String(raw || ''))
    const word = key ? state.words[key] : null
    if (!word) return { ok: false, code: 'unknown-word' }
    const wasPending = state.pendingWord === word.word
    const now = Date.now()
    if (op === 'remove') {
      delete state.words[word.word]
      state.queue = state.queue.filter((item) => item !== word.word)
    } else if (op === 'master') {
      // Out of the wrong book: marked known, scheduled at the top of the ladder.
      word.errors = 0
      word.fuzzy = 0
      word.lastErrorAt = null
      word.lastFuzzyAt = null
      word.stage = cfg.ladderMinutes.length - 1
      word.dueAt = now + intervalOf(word)
      state.queue = state.queue.filter((item) => item !== word.word)
    } else if (op === 'forget') {
      // Ask it again right now, from the bottom of the ladder.
      word.stage = 0
      word.dueAt = now
    } else {
      return { ok: false, code: 'unknown-op' }
    }
    if (wasPending && op !== 'forget') {
      state.pendingWord = null
      state.pendingCounted = false
      state.pendingMode = null
    }
    markTick()
    saveLedger()
    // Removing/mastering the word being asked right now would otherwise leave
    // the loop running with no pending question; ask the next one immediately.
    if (wasPending && op !== 'forget' && state.loop === 'running') {
      advanceAfterAnswer(state.activeSessionId || routedSessionId() || '', '')
    }
    return { ok: true, word: word.word, op }
  }

  // ── Progress reset ───────────────────────────────────────────────────────
  // A ledger can carry a wrong history (a build that mis-graded ✅ answers, a
  // trial run, a changed exam list). This clears the scheduling fields only:
  // the words and their glosses stay, every word becomes due again today.
  function resetProgress() {
    const now = Date.now()
    let count = 0
    for (const word of entries()) {
      word.stage = 0
      word.ease = 1
      word.errors = 0
      word.fuzzy = 0
      word.spellingCorrect = 0
      word.spellingWrong = 0
      word.correct = 0
      word.lapses = 0
      word.reps = 0
      word.repsDate = ''
      word.tier = 'new'
      word.streak = 0
      word.fuzzyStreak = 0
      word.priority = false
      word.priorityUntil = 0
      word.important = false
      word.importantUntil = 0
      word.lastAskedAt = null
      word.lastResultAt = null
      word.lastErrorAt = null
      word.lastFuzzyAt = null
      word.dueAt = now
      count += 1
    }
    state.queue = []
    state.pendingWord = null
    state.pendingCounted = false
    state.pendingMode = null
    state.lastConflict = null
    state.conflicts = []
    state.dailyCounters = freshCounters()
    state.phase = 'new'
    state.wrongPass = { date: todayKey(), asked: [] }
    state.freqTag = null
    state.loop = 'stopped'
    state.idleReason = null
    state.focus = null
    state.weekly = {
      lastAt: null,
      pendingAt: null,
      pendingSessionId: '',
      lastAttemptAt: null,
      report: null,
      reports: [],
    }
    markTick()
    saveLedger()
    return { ok: true, words: count }
  }

  function csvCell(value) {
    const text = String(value === undefined || value === null ? '' : value)
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }

  function stampText(ms) {
    if (!Number.isFinite(ms)) return ''
    const date = new Date(ms)
    const pad = (value) => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }

  function exportRows(scope) {
    return entries()
      .filter((word) => (scope === 'all' ? true : word.errors > 0 || word.fuzzy > 0))
      .sort((a, b) => (b.errors - a.errors) || (b.fuzzy - a.fuzzy) || a.word.localeCompare(b.word))
  }

  function exportCsv(scope) {
    const rows = [['word', 'meaning', 'errors', 'fuzzy', 'stage', 'ease', 'correct', 'due_at', 'last_result_at', 'examples', 'spelling_correct', 'spelling_wrong']]
    for (const word of exportRows(scope)) {
      rows.push([
        word.word,
        word.meaning,
        word.errors,
        word.fuzzy,
        word.stage,
        word.ease,
        word.correct,
        stampText(word.dueAt),
        stampText(word.lastResultAt),
        wordExamples(word).join(' | '),
        word.spellingCorrect || 0,
        word.spellingWrong || 0,
      ])
    }
    // BOM so Excel opens the Chinese meanings as UTF-8 instead of mojibake.
    return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`
  }

  function exportJson(scope) {
    const rows = exportRows(scope).map((word) => ({
      word: word.word,
      meaning: word.meaning,
      meanings: Array.isArray(word.meanings) ? word.meanings : [],
      examples: wordExamples(word),
      errors: word.errors,
      fuzzy: word.fuzzy,
      correct: word.correct,
      stage: word.stage,
      ease: word.ease,
      freq: word.freq,
      source: word.source,
      spellingReady: questionMode(word) === 'spelling',
      spellingCorrect: word.spellingCorrect || 0,
      spellingWrong: word.spellingWrong || 0,
      dueAt: Number.isFinite(word.dueAt) ? new Date(word.dueAt).toISOString() : null,
      lastResultAt: Number.isFinite(word.lastResultAt) ? new Date(word.lastResultAt).toISOString() : null,
      createdAt: Number.isFinite(word.createdAt) ? new Date(word.createdAt).toISOString() : null,
    }))
    return `${JSON.stringify(rows, null, 2)}\n`
  }

  // Anki "notes in plain text": front \t back \t tags. Import with a tab
  // separator; the tag groups everything the plugin exported.
  function exportAnki(scope) {
    const escapeHtml = (value) =>
      String(value || '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    const lines = exportRows(scope).map((word) => {
      const example = wordExamples(word)[0]
      const back = `${escapeHtml(word.meaning || word.word)}${example ? `<br><i>例: ${escapeHtml(example)}</i>` : ''}`
      return `${word.word}\t${back}\tdsh-vocab`
    })
    return `${lines.join('\n')}\n`
  }

  async function readJsonBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 256 * 1024) throw new Error('body too large')
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  async function recentSessionId() {
    let items = []
    try {
      const value = await ctx.sessionController.list({}, new AbortController().signal)
      items = value && Array.isArray(value.items) ? value.items : []
    } catch {
      items = []
    }
    const ordinary = items.filter((item) => !item.origin && !item.parentSessionId)
    if (state.activeSessionId && ordinary.some((item) => item.sessionId === state.activeSessionId)) return state.activeSessionId
    if (state.activeSessionId && ctx.agents.get(state.activeSessionId) !== undefined) return state.activeSessionId
    return ordinary.length > 0 ? ordinary[0].sessionId : undefined
  }

  function applySettingsPatch(body) {
    const next = { ...settings }
    if (body && (body.channel === 'auto' || body.channel === 'qq' || body.channel === 'session')) {
      next.channel = body.channel
    }
    for (const key of SETTINGS_KEYS) {
      if (body[key] === undefined) continue
      const n = Number(body[key])
      if (!Number.isFinite(n)) continue
      if (key === 'dailyMinutesLimit') next[key] = clampInt(n, 0, 24 * 60, settings[key])
      else if (key === 'reminderMaxPerDay') next[key] = clampInt(n, 0, 10, settings[key])
      else next[key] = clampInt(n, 0, 10_000, settings[key])
    }
    // Proactive due-push switch (booleans are not in SETTINGS_KEYS).
    if (body && typeof body.qqDuePush === 'boolean') next.qqDuePush = body.qqDuePush
    // Built-in QQ bot: credentials and switch. An empty secret keeps the saved
    // one; "__clear__" removes it.
    let qqChanged = false
    if (body && typeof body.qqAppId === 'string' && body.qqAppId.trim() !== settings.qqAppId) {
      next.qqAppId = body.qqAppId.trim()
      qqChanged = true
    }
    if (body && typeof body.qqAppSecret === 'string') {
      const secret = body.qqAppSecret
      if (secret === '__clear__') {
        next.qqAppSecret = ''
        qqChanged = true
      } else if (secret.trim() && secret.trim() !== settings.qqAppSecret) {
        next.qqAppSecret = secret.trim()
        qqChanged = true
      }
    }
    if (body && typeof body.qqApiBase === 'string' && body.qqApiBase.trim() && body.qqApiBase.trim() !== settings.qqApiBase) {
      next.qqApiBase = body.qqApiBase.trim()
      qqChanged = true
    }
    if (body && typeof body.qqBuiltinEnabled === 'boolean') {
      next.qqBuiltinEnabled = body.qqBuiltinEnabled
      // Saving the same settings again must not bounce the gateway: every
      // reconnect costs a token + gateway API call against QQ's rate limit.
      if (body.qqBuiltinEnabled !== settings.qqBuiltinEnabled) qqChanged = true
    }
    settings = next
    saveSettings()
    if (qqChanged) restartQqBuiltin()
    return settings
  }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        // DSH's own trust fence: Origin/Host checks plus browser authentication
        // for routes mounted outside the shared `/api` channel. Falls back to the
        // local Origin check only when the connection service is not mounted.
        const connection = ctx.get('connection')
        const rejection =
          connection && typeof connection.requestRejection === 'function' ? connection.requestRejection(req) : undefined
        if (rejection !== undefined) {
          writeJson(res, rejection, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
          return
        }
        if (!connection && !trusted(req)) {
          writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
          return
        }
        const url = new URL(req.url || '/', 'http://dsh.internal')
        const action = url.pathname.startsWith(`${API_PREFIX}/`) ? url.pathname.slice(API_PREFIX.length + 1) : ''
        try {
          if (req.method === 'GET' && (action === 'state' || action === 'state/')) {
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'start') {
            const onQq = qqMode()
            const sessionId = onQq && !qqBuiltinConnected() ? qqBinding().sessionId : await ensureSelectedSession()
            if (!sessionId) {
              writeJson(res, 200, { ok: false, error: { code: 'no-session', message: 'Select a conversation in the panel first.' } })
              return
            }
            const result = startLoop(sessionId)
            if (!result.ok) {
              if (result.error === 'quota') {
                writeJson(res, 200, {
                  ok: false,
                  error: { code: 'quota', message: result.quota && result.quota.message ? result.quota.message : '今日已达上限' },
                  value: await stateWithSessions(),
                })
                return
              }
              writeJson(res, 200, {
                ok: false,
                error: {
                  code: result.error,
                  message:
                    result.error === 'no-due'
                      ? `今天到期的单词都复习完了${Number.isFinite(result.nextDueAt) ? `，下一个 ${clockText(result.nextDueAt)} 到期` : ''}。`
                      : 'Upload a worksheet image first so the ledger has words.',
                },
                value: await stateWithSessions(),
              })
              return
            }
            if (onQq) {
              // QQ delivery: the plugin pushes the question itself; no agent
              // turn is needed to carry it into the chat.
              const head = state.words[state.queue[0]]
              if (head) qqPushText(questionLine(head))
            } else {
              try {
                await ctx.sessionController.prompt(
                  {
                    requestId: `vocab-review-${randomUUID()}`,
                    sessionId,
                    mode: 'queue',
                    content: [{ type: 'text', text: cfg.startPrompt }],
                  },
                  new AbortController().signal,
                )
              } catch (error) {
                stopLoop()
                throw error
              }
            }
            writeJson(res, 200, { ok: true, value: { ...(await stateWithSessions()), sessionId } })
            return
          }
          if (req.method === 'POST' && action === 'refresh-client') {
            let revision = null
            try {
              const modules = ctx.get('clientModules')
              if (modules && typeof modules.rebuilt === 'function') revision = modules.rebuilt('dsh-vocab-review')
            } catch (error) {
              ctx.logger?.warn?.(`${PLUGIN}: client rebuild failed: ${String(error)}`)
            }
            writeJson(res, 200, { ok: true, value: { ...(await stateWithSessions()), clientRevision: revision } })
            return
          }
          if (req.method === 'POST' && action === 'select') {
            const body = await readJsonBody(req)
            const wanted = body && typeof body.sessionId === 'string' ? body.sessionId : ''
            const rows = await listSessionOptions(true)
            if (!wanted || !rows.some((row) => row.sessionId === wanted)) {
              writeJson(res, 200, { ok: false, error: { code: 'unknown-session', message: 'That conversation is not available.' } })
              return
            }
            rememberSelected(wanted)
            // Picking a conversation explicitly overrides a forced QQ channel;
            // picking the QQ-bound one again re-enters QQ mode automatically.
            if (settings.channel === 'qq') {
              settings.channel = 'auto'
              saveSettings()
            }
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'qq/enable') {
            const binding = qqBinding(true)
            if (!binding.available || !binding.sessionId) {
              writeJson(res, 200, {
                ok: false,
                error: { code: 'qq-unbound', message: 'QQ 机器人尚未绑定会话：先在 QQ 里给机器人发一条消息，或在会话菜单里绑定。' },
                value: await stateWithSessions(),
              })
              return
            }
            const current = selectedSessionId()
            if (current && current !== binding.sessionId) settings.previousSessionId = current
            settings.channel = 'qq'
            rememberSelected(binding.sessionId)
            saveSettings()
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'qq/disable') {
            const binding = qqBinding(true)
            settings.channel = 'auto'
            saveSettings()
            const rows = await listSessionOptions(true)
            const previous = typeof settings.previousSessionId === 'string' ? settings.previousSessionId : ''
            const fallback = rows.find((row) => row.sessionId !== binding.sessionId)
            const wanted = rows.some((row) => row.sessionId === previous) && previous !== binding.sessionId
              ? previous
              : fallback
                ? fallback.sessionId
                : ''
            if (wanted) rememberSelected(wanted)
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'qq/test') {
            const result = await qqSendText('【词汇复习】QQ 通道测试：看到这条说明复习题目可以直接推送到 QQ。')
            state.qqLastSendAt = Date.now()
            state.qqError = result.ok ? '' : result.error
            saveLedger()
            writeJson(res, 200, {
              ok: result.ok,
              error: result.ok ? undefined : { code: 'qq-send-failed', message: result.error },
              value: { ...(await stateWithSessions()), qqTest: { ok: result.ok, error: result.error || '' } },
            })
            return
          }
          if (req.method === 'POST' && action === 'qq/builtin/save') {
            const body = await readJsonBody(req)
            applySettingsPatch({
              qqAppId: body && typeof body.appId === 'string' && body.appId.trim() ? body.appId : undefined,
              qqAppSecret: body && typeof body.appSecret === 'string' ? body.appSecret : undefined,
              qqApiBase: body && typeof body.apiBase === 'string' ? body.apiBase : undefined,
              qqBuiltinEnabled: body && body.enabled !== false,
            })
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'qq/builtin/disable') {
            applySettingsPatch({ qqBuiltinEnabled: false })
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'qq/builtin/test') {
            if (!qqBuiltinConnected()) {
              writeJson(res, 200, {
                ok: false,
                error: { code: 'qq-not-connected', message: '内置 QQ 还没连上：先填 AppID / AppSecret 并启用，看状态变成「已连接」。' },
                value: await stateWithSessions(),
              })
              return
            }
            if (!state.qqTarget) {
              writeJson(res, 200, {
                ok: false,
                error: { code: 'qq-no-target', message: '还没有聊天目标：先在 QQ 里给机器人发一条消息。' },
                value: await stateWithSessions(),
              })
              return
            }
            const sent = await qqSendText('【词汇复习】内置 QQ 通道测试：看到这条说明题目可以直接推送到你的 QQ。')
            state.qqLastSendAt = Date.now()
            state.qqError = sent.ok ? '' : sent.error
            saveLedger()
            writeJson(res, 200, {
              ok: sent.ok,
              error: sent.ok ? undefined : { code: 'qq-send-failed', message: sent.error },
              value: { ...(await stateWithSessions()), qqTest: { ok: sent.ok, error: sent.error || '' } },
            })
            return
          }
          if (req.method === 'POST' && action === 'interrupt') {
            const report = await strongPause()
            writeJson(res, 200, { ok: true, value: await stateWithSessions({ interrupt: report }) })
            return
          }
          if (req.method === 'POST' && action === 'stop') {
            stopLoop()
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'settings') {
            const body = await readJsonBody(req)
            applySettingsPatch(body)
            writeJson(res, 200, { ok: true, value: await stateWithSessions() })
            return
          }
          if (req.method === 'POST' && action === 'import') {
            const body = await readJsonBody(req)
            const raw = [body && body.words !== undefined ? body.words : '', body && body.frequency ? body.frequency : '']
              .filter(Boolean)
              .join(',')
            const result = importWords(raw, body && typeof body.sessionId === 'string' ? body.sessionId : undefined, {
              article: Boolean(body && body.mode === 'article'),
              examLevel: normalizeExamLevel(body && body.exam, cfg.examLevel),
            })
            writeJson(res, 200, {
              ok: result.ok,
              value: {
                ...(await stateWithSessions()),
                imported: result.words,
                queue: result.queue,
                blocked: Boolean(result.blocked),
                deferred: Boolean(result.deferred),
                quota: result.quota || null,
              },
            })
            return
          }
          if (req.method === 'POST' && action === 'review/wrong') {
            const target = await ensureSelectedSession()
            const result = startWrongReview(target || '')
            if (!result.ok) {
              const messages = {
                'no-wrong': '错词池是空的：先做一轮正常复习，答错的词会自动进来。',
                'no-session': '先在面板里选一个对话，错词复习要在里面提问。',
                quota: result.quota && result.quota.message ? result.quota.message : '今天已达上限',
              }
              writeJson(res, 200, {
                ok: false,
                error: { code: result.error, message: messages[result.error] || result.error },
                value: await stateWithSessions(),
              })
              return
            }
            writeJson(res, 200, { ok: true, value: { ...(await stateWithSessions()), wrongReview: result } })
            return
          }
          if (req.method === 'POST' && action === 'weekly/run') {
            const result = requestWeeklyReport(true)
            if (!result.ok) {
              const messages = {
                'no-session': 'Select a conversation first: the weekly report is written in it.',
                pending: 'A weekly report is already being generated.',
                'review-running': 'Stop the review loop first, then generate the weekly report.',
              }
              writeJson(res, 200, {
                ok: false,
                error: { code: result.error, message: messages[result.error] || result.error },
                value: await stateWithSessions(),
              })
              return
            }
            writeJson(res, 200, { ok: true, value: { ...(await stateWithSessions()), weeklyRequest: result } })
            return
          }
          if (req.method === 'POST' && action === 'words/reset') {
            const body = await readJsonBody(req)
            if (!body || body.confirm !== true) {
              writeJson(res, 200, {
                ok: false,
                error: { code: 'confirm-required', message: 'Send {"confirm":true} to reset the review progress.' },
              })
              return
            }
            const result = resetProgress()
            writeJson(res, 200, { ok: true, value: { ...(await stateWithSessions()), reset: result } })
            return
          }
          if (req.method === 'POST' && (action === 'words/master' || action === 'words/forget' || action === 'words/remove')) {
            const body = await readJsonBody(req)
            const result = wordAction(action.slice('words/'.length), body && body.word)
            if (!result.ok) {
              writeJson(res, 200, { ok: false, error: { code: result.code, message: 'That word is not in the ledger.' } })
              return
            }
            writeJson(res, 200, { ok: true, value: { ...(await stateWithSessions()), wordAction: result } })
            return
          }
          if (req.method === 'GET' && (action === 'export.csv' || action === 'export.json' || action === 'export.anki')) {
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'weak'
            const format = action.slice('export.'.length)
            if (format === 'json') {
              writeText(res, 200, 'application/json; charset=utf-8', exportJson(scope))
            } else if (format === 'anki') {
              writeText(res, 200, 'text/tab-separated-values; charset=utf-8', exportAnki(scope), {
                'content-disposition': `attachment; filename="vocab-${scope}.txt"`,
              })
            } else {
              writeText(res, 200, 'text/csv; charset=utf-8', exportCsv(scope), {
                'content-disposition': `attachment; filename="vocab-${scope}.csv"`,
              })
            }
            return
          }
          writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown action ${action || '(empty)'}` } })
        } catch (error) {
          ctx.logger?.warn?.(`${PLUGIN}: API ${action} failed: ${String(error)}`)
          writeJson(res, 500, { ok: false, error: { code: 'internal', message: String(error && error.message ? error.message : error) } })
        }
      },
    }),
    `${PLUGIN}: /api/dsh-vocab-review`,
  )

  // The built-in QQ bot starts only when the panel saved credentials and
  // enabled it; it is torn down with the plugin.
  startQqBuiltin()
  ctx.effect(() => () => stopQqBuiltin(), `${PLUGIN}: built-in QQ bot`)

  ctx.logger?.info?.(`${PLUGIN}: loaded, ledger at ${ledgerPath}, ${entries().length} words, loop=${state.loop}`)
}
