/**
 * dsh-vocab-review — Client half.
 *
 * Minimal by design:
 * - one left-sidebar panel icon (with a due dot) opening a root `main` panel;
 * - a shared 8s state poll used by the icon, the collapsed-sidebar badge and
 *   the panel (no per-component polling);
 * - loop-level Start / Stop buttons (no turn cancellation), quota + reminder
 *   banners, and an editable settings block that saves without a restart;
 * - optional browser Notification on a new Host reminder event.
 */

// Client bundle revision marker: bumping this file makes the Host serve a new
// client-module revision so an already-open page can hot-reload the plugin.
window.__ModuleLoader__.load({
  id: 'dsh-vocab-review',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'vocabReview'
    const API = 'api/dsh-vocab-review'
    const NOTIFIED_KEY = 'dsh-vocab-review:reminder-version'

    const EN = {
      title: 'Vocabulary review',
      dueToday: 'due today',
      wrong: 'wrong',
      total: 'words',
      start: 'Start review',
      resume: 'Resume review',
      continueLoop: 'Continue',
      starting: 'Starting…',
      stop: 'Stop',
      stopping: 'Stopping…',
      pause: 'Pause loop',
      interrupted: 'Stopped the in-flight turn.',
      conversation: 'Conversation',
      selectPlaceholder: 'Select a conversation…',
      running: 'Loop running',
      stopped: 'Loop stopped',
      quotaReached: 'Daily quota reached',
      recentErrors: 'Recent errors',
      noErrors: 'No wrong words yet.',
      empty: 'Upload a worksheet image (underlined words) or an article image (exam high-frequency words) in chat, or paste a word list first.',
      queue: 'Queue',
      today: 'today',
      newLabel: 'new',
      reviewLabel: 'review',
      questions: 'questions',
      minutes: 'min',
      reminderDue: 'due now — open Review to start',
      settings: 'Limits & reminder',
      dailyNewLimit: 'New words / day',
      dailyTotalLimit: 'Total questions / day',
      dailyMinutesLimit: 'Minutes / day',
      reminderMaxPerDay: 'Reminders / day',
      duePushLabel: 'Auto-push due reviews to QQ',
      dueTracks: 'Due by track',
      tierWrong: 'wrong',
      tierFuzzy: 'doubtful',
      tierOk: 'known',
      tierNew: 'new',
      phaseToday: 'Today',
      phaseNew: 'new words',
      phaseWrong: 'wrong-word pass',
      phaseReview: 'due reviews',
      phaseFreq: 'waiting',
      phaseHigh: 'high',
      phaseNormal: 'mid',
      phaseLow: 'low',
      freqUntagged: 'New words without an exam-frequency tag:',
      freqUntaggedHint: 'ask me in chat to “tag the new words by exam frequency”.',
      examplesLabel: 'Examples',
      examplesMissing: 'Words without an example:',
      examplesMissingHint: 'ask me in chat to “fill in the missing example sentences”.',
      spellingLabel: 'spelling',
      spellingStage: 'spelling-ready',
      examplePrefix: 'e.g.',
      weeklyTitle: 'Weekly review',
      weeklyNone: 'No weekly review yet — generate one after a few days of study.',
      weeklyPending: 'Generating the weekly review…',
      weeklyWorking: 'Generating…',
      weeklyRun: 'Generate weekly review',
      weeklyLevel: 'Level',
      weeklyFocus: 'Focus words',
      weeklyImportant: 'Reinforce',
      weeklyAdvice: 'Advice',
      weeklyPriority: 'priority words',
      weeklyImportantCount: 'reinforced words',
      weeklyStopFirst: 'Stop the review loop first, then generate the weekly review.',
      reviewWrong: 'Review wrong words',
      reviewWrongEmpty: 'The wrong-word pool is empty — fail a word in a normal review first.',
      wrongFocus: 'Wrong-word pass',
      wrongAsked: 'asked',
      wrongDone: 'Wrong-word pass finished',
      wrongRemaining: 'left for tomorrow',
      unlimited: '0 = unlimited',
      save: 'Save',
      saved: 'Saved',
      saving: 'Saving…',
      hint: 'Review happens in the chat: one word per turn. Stop ends the loop after the current turn; the queue is kept.',
      noSession: 'Open or create a chat session first.',
      restartReview: 'Restart review',
      qqOn: 'QQ channel on',
      qqReady: 'QQ channel available',
      qqUnbound: 'QQ bot has no bound session',
      qqMissing: 'QQ bot plugin not detected',
      qqEnable: 'Review on QQ',
      qqDisable: 'Back to web chat',
      qqTest: 'Test push',
      qqTestSent: 'Test message sent to QQ',
      qqSending: 'Sending…',
      idleDone: 'All due words reviewed',
      nextDue: 'next due',
      noDueNow: 'Nothing is due right now',
      resetProgress: 'Reset progress',
      resetConfirm:
        'Reset the review progress of every word? Glosses are kept; wrong/half counts, the ladder, ease and due dates are cleared and every word becomes due today.',
      autoContinue: 'The loop keeps asking while words are due; it stops only when every due word is done or a daily limit is hit.',
      weakWords: 'Weak words',
      weakHint: 'Words you failed or only half knew, hardest first.',
      noWeak: 'No weak words yet.',
      wrongTimes: 'wrong',
      fuzzyTimes: 'half',
      markMastered: 'Known',
      forgetWord: 'Ask again',
      removeWord: 'Remove',
      exportCsv: 'Export CSV',
      verifyNote: 'Every ✅ is re-checked against the stored meaning; a different meaning counts as wrong.',
      conflictLine: 'Plugin veto',
      exportJson: 'JSON',
      exportAnki: 'Anki',
      historyTitle: 'Last 7 days',
      historyHint: 'asked/wrong',
      diagTitle: 'Diagnostics',
      diagLedger: 'Ledger',
      diagSave: 'Last save',
      diagQueue: 'Queue',
      diagExam: 'Article exam scope',
      diagVerify: 'Plugin verify',
      lastImportLabel: 'Last import',
      extraWordLabel: 'exam high-freq',
      importIncomplete: 'This import looks short — the image may have lost words; a typed word list is safer.',
      skippedBasicLabel: 'basic',
      skippedOutLabel: 'out of scope',
      wordsUnit: 'words',
      qqBuiltin: 'Built-in QQ bot (self-hosted)',
      qqAppId: 'AppID',
      qqAppSecret: 'AppSecret',
      qqSecretSaved: 'saved — leave empty to keep',
      qqApiBase: 'API base',
      qqBuiltinSave: 'Save & connect',
      qqBuiltinDisable: 'Disconnect',
      qqConnected: 'Built-in QQ connected',
      qqConnecting: 'Built-in QQ connecting…',
      qqReconnecting: 'Built-in QQ reconnecting…',
      qqFailed: 'Built-in QQ failed',
      qqOff: 'Built-in QQ off',
      qqNoTarget: 'Send the bot a message in QQ once so it knows where to reply.',
      qqBuiltinHint:
        'Create a bot on q.qq.com, copy its AppID / AppSecret, enable 私聊/群@ messages and add yourself to the sandbox. The secret is stored locally in settings.json; one QQ bot can only hold one gateway connection, so disable dsh-qq-bot for the same AppID.',
      menuBindReview: 'Use for vocabulary review',
      menuSelectedReview: 'Vocabulary review conversation',
    }
    const ZH = {
      title: '单词复习',
      dueToday: '今日到期',
      wrong: '错词',
      total: '总词数',
      start: '开始复习',
      resume: '继续复习',
      continueLoop: '继续',
      starting: '正在开始…',
      stop: '停止',
      stopping: '正在停止…',
      pause: '暂停队列',
      interrupted: '已中止当前生成。',
      conversation: '复习对话',
      selectPlaceholder: '选择对话…',
      running: '复习进行中',
      stopped: '复习已停止',
      quotaReached: '今日已达上限',
      recentErrors: '最近错词',
      noErrors: '还没有错词。',
      empty: '请先在对话中上传单词表图片（导入划线词），或上传文章图片（导入考试高频词），也可以直接粘贴词表。',
      queue: '队列',
      today: '今日',
      newLabel: '新词',
      reviewLabel: '复习',
      questions: '题',
      minutes: '分钟',
      reminderDue: '个单词已到期，打开复习即可开始',
      settings: '限额与提醒',
      dailyNewLimit: '每日新词上限',
      dailyTotalLimit: '每日总题数上限',
      dailyMinutesLimit: '每日分钟上限',
      reminderMaxPerDay: '每日提醒次数',
      duePushLabel: '复习词到期时自动在 QQ 推送提问',
      dueTracks: '到期分档',
      tierWrong: '错',
      tierFuzzy: '存疑',
      tierOk: '对',
      tierNew: '新词',
      phaseToday: '今日',
      phaseNew: '新词',
      phaseWrong: '错词复习',
      phaseReview: '待复习',
      phaseFreq: '待学',
      phaseHigh: '高',
      phaseNormal: '中',
      phaseLow: '低',
      freqUntagged: '还有新词没有考试频率标签：',
      freqUntaggedHint: '在对话里说「给新词标一下考试频率」即可让模型标一遍。',
      examplesLabel: '例句',
      examplesMissing: '缺例句的词：',
      examplesMissingHint: '在对话里说「补例句」即可让模型补写。',
      spellingLabel: '拼写',
      spellingStage: '可拼写',
      examplePrefix: '例',
      weeklyTitle: '本周复盘',
      weeklyNone: '还没有周报：学几天后点「生成本周复盘」。',
      weeklyPending: '正在生成本周复盘…',
      weeklyWorking: '生成中…',
      weeklyRun: '生成本周复盘',
      weeklyLevel: '水平',
      weeklyFocus: '下周重点新词',
      weeklyImportant: '加强复习',
      weeklyAdvice: '建议',
      weeklyPriority: '优先新词',
      weeklyImportantCount: '加强词',
      weeklyStopFirst: '先停止当前复习，再生成周报。',
      reviewWrong: '复习错词',
      reviewWrongEmpty: '错词池是空的：先正常复习一轮，答错的词会自动进来。',
      wrongFocus: '错词专项',
      wrongAsked: '已过',
      wrongDone: '错词专项完成',
      wrongRemaining: '剩余明天再练',
      unlimited: '0 = 不限制',
      save: '保存',
      saved: '已保存',
      saving: '保存中…',
      hint: '复习在对话里进行：每轮只问一个单词。停止会在当前轮结束后生效，队列保留。',
      noSession: '请先打开或创建一个对话。',
      restartReview: '重新开始复习',
      qqOn: 'QQ 通道已开启',
      qqReady: 'QQ 通道可用',
      qqUnbound: 'QQ 机器人尚未绑定会话',
      qqMissing: '未检测到 QQ 机器人插件',
      qqEnable: '在 QQ 上复习',
      qqDisable: '回到网页复习',
      qqTest: '测试推送',
      qqTestSent: '已向 QQ 发送测试消息',
      qqSending: '发送中…',
      idleDone: '今天到期的单词都已复习完',
      nextDue: '下一个到期',
      noDueNow: '现在没有到期的单词',
      resetProgress: '重置复习进度',
      resetConfirm:
        '重置所有单词的复习进度？词义会保留，错误/模糊次数、阶梯、难度和到期时间清零，所有词回到今天到期。',
      autoContinue: '只要还有到期的单词就会自动继续；全部复习完或达到每日上限时才停。',
      weakWords: '薄弱词',
      weakHint: '答错过或只记得一半的词，按错次排序。',
      noWeak: '还没有薄弱词。',
      wrongTimes: '错',
      fuzzyTimes: '半',
      markMastered: '已掌握',
      forgetWord: '重问',
      removeWord: '删除',
      exportCsv: '导出 CSV',
      verifyNote: '每个 ✅ 都会用已存词义二次校验，词义不符按错处理。',
      conflictLine: '插件改判',
      exportJson: 'JSON',
      exportAnki: 'Anki',
      historyTitle: '近 7 天',
      historyHint: '题/错',
      diagTitle: '诊断',
      diagLedger: '词库',
      diagSave: '上次保存',
      diagQueue: '队列',
      diagExam: '文章考试范围',
      diagVerify: '插件复核',
      lastImportLabel: '上次导入',
      extraWordLabel: '高频词',
      importIncomplete: '本次导入偏少，图片可能漏词，改用文字词表更稳。',
      skippedBasicLabel: '基础词',
      skippedOutLabel: '超纲',
      wordsUnit: '词',
      qqBuiltin: '内置 QQ 机器人（自己连）',
      qqAppId: 'AppID',
      qqAppSecret: 'AppSecret',
      qqSecretSaved: '已保存，留空不改',
      qqApiBase: '接口地址',
      qqBuiltinSave: '保存并连接',
      qqBuiltinDisable: '断开',
      qqConnected: '内置 QQ 已连接',
      qqConnecting: '内置 QQ 连接中…',
      qqReconnecting: '内置 QQ 重连中…',
      qqFailed: '内置 QQ 连接失败',
      qqOff: '内置 QQ 未启用',
      qqNoTarget: '先在 QQ 里给机器人发一条消息，它才知道往哪回。',
      qqBuiltinHint:
        '在 q.qq.com 创建机器人，复制 AppID / AppSecret，开通「私聊/群@消息」权限并把你自己加入沙箱。Secret 只存在本机 settings.json；同一个机器人只能有一个网关连接，若同时用 dsh-qq-bot 请换成另一个 AppID。',
      menuBindReview: '设为复习对话',
      menuSelectedReview: '已是复习对话',
    }

    let clientCtx = null

    function api(path, init) {
      const url = new URL(`${API}/${path}`, document.baseURI).href
      return fetch(url, { credentials: 'same-origin', cache: 'no-store', ...init }).then(async (response) => {
        let payload = null
        try {
          payload = await response.json()
        } catch {
          payload = null
        }
        if (!payload || payload.ok !== true) {
          const message = payload && payload.error && payload.error.message ? payload.error.message : `HTTP ${response.status}`
          const error = new Error(message)
          error.code = payload && payload.error && payload.error.code ? payload.error.code : 'http'
          error.value = payload && payload.value ? payload.value : null
          throw error
        }
        return payload.value
      })
    }

    // ── One shared poll for the icon, the badge and the panel ──────────────
    const store = {
      snapshot: null,
      listeners: new Set(),
      timer: null,
      notified: 0,
    }

    function notifySubscribers() {
      for (const listener of [...store.listeners]) listener()
    }

    function subscribe(listener) {
      store.listeners.add(listener)
      return () => store.listeners.delete(listener)
    }

    function maybeNotify(snapshot) {
      if (!snapshot || !snapshot.reminder) return
      const version = Number(snapshot.reminder.version) || 0
      if (version <= store.notified) return
      store.notified = version
      try {
        localStorage.setItem(NOTIFIED_KEY, String(version))
      } catch {
        /* private mode / disabled storage */
      }
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
      try {
        const count = snapshot.reminder.dueCount || snapshot.dueNow || 0
        const active = clientCtx && clientCtx.locale ? clientCtx.locale.getLocale().active : 'en'
        new Notification('单词复习 / Vocabulary review', {
          body: String(active).toLowerCase().startsWith('zh') ? `${count} 个单词已到期` : `${count} word(s) due`,
        })
      } catch {
        /* notification construction may be blocked */
      }
    }

    function publish(snapshot) {
      const changed = store.snapshot !== snapshot
      store.snapshot = snapshot
      if (!changed) return
      maybeNotify(snapshot)
      notifySubscribers()
    }

    function refresh() {
      return api('state')
        .then(publish)
        .catch(() => {})
    }

    function useSnapshot() {
      const [snapshot, setSnapshot] = React.useState(store.snapshot)
      React.useEffect(() => {
        setSnapshot(store.snapshot)
        return subscribe(() => setSnapshot(store.snapshot))
      }, [])
      return snapshot
    }

    function requestNotificationPermission() {
      try {
        if (typeof Notification === 'undefined') return
        if (Notification.permission === 'default') Notification.requestPermission().catch(() => {})
      } catch {
        /* ignore */
      }
    }

    function Icon(props) {
      const size = props && props.size ? props.size : 18
      const active = Boolean(props && props.active)
      const snapshot = useSnapshot()
      const due = snapshot ? snapshot.dueNow : 0
      return h(
        'span',
        { style: { position: 'relative', display: 'inline-flex' } },
        h(
          'svg',
          {
            viewBox: '0 0 36 36',
            width: size,
            height: size,
            fill: 'none',
            'aria-hidden': 'true',
            style: { display: 'block', pointerEvents: 'none' },
          },
          h('path', {
            d: 'M7 8.6c4.1-1.5 7.8-1.5 11 0v18.6c-3.2-1.5-6.9-1.5-11 0z',
            stroke: 'currentColor',
            strokeWidth: 2.2,
            strokeLinejoin: 'round',
            fill: active ? 'currentColor' : 'none',
            fillOpacity: active ? 0.14 : 0,
          }),
          h('path', {
            d: 'M18 8.6c3.2-1.5 6.9-1.5 11 0v18.6c-4.1-1.5-7.8-1.5-11 0z',
            stroke: 'currentColor',
            strokeWidth: 2.2,
            strokeLinejoin: 'round',
            fill: active ? 'currentColor' : 'none',
            fillOpacity: active ? 0.14 : 0,
          }),
          h('path', {
            d: 'M22.3 18.5l3.2 3.2 5.1-6.2',
            stroke: 'currentColor',
            strokeWidth: 2.6,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        ),
        due > 0
          ? h('span', {
              style: {
                position: 'absolute',
                top: -1,
                right: -2,
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: 'var(--dsw-alias-brand-primary)',
                boxShadow: '0 0 0 1px var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-base))',
              },
              'aria-hidden': 'true',
            })
          : null,
      )
    }

    // NOTE: `sidebar.toggle.badge` is a single-occupant slot already owned by
    // the shell. Registering into it from a bundle plugin can reject the whole
    // Client activation, which removes every other slot this plugin owns.
    // The due indicator is rendered as a dot on the panel icon instead.

    const CSS = `
.vr-root { box-sizing: border-box; height: 100%; overflow: auto; padding: calc(28px + var(--dsh-frame-top-clearance, 0px)) 24px 48px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: inherit; }
.vr-wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.vr-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.vr-title { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: 0.01em; }
.vr-badge { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.vr-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.vr-stat { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); padding: 12px 14px; display: flex; flex-direction: column; gap: 2px; }
.vr-num { font-size: 24px; font-weight: 650; line-height: 1.1; font-variant-numeric: tabular-nums; }
.vr-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.vr-counters { font-size: 12px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.vr-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.vr-start { appearance: none; border: 1px solid var(--dsw-alias-brand-primary); background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; font-weight: 600; border-radius: 8px; padding: 8px 16px; cursor: pointer; }
.vr-start:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.vr-start:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.vr-start:disabled { opacity: 0.55; cursor: default; }
.vr-stop { appearance: none; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-weight: 600; border-radius: 8px; padding: 8px 16px; cursor: pointer; }
.vr-stop:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.vr-stop:disabled { opacity: 0.55; cursor: default; }
.vr-pause { appearance: none; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; padding: 6px 2px; }
.vr-pause:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.vr-pause:disabled { opacity: 0.55; cursor: default; }
.vr-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.vr-quota { color: var(--dsw-alias-state-error-primary); font-size: 13px; font-weight: 600; }
.vr-idle { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.vr-banner { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); padding: 8px 12px; font-size: 13px; display: flex; gap: 8px; align-items: center; }
.vr-banner-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-brand-primary); flex: none; }
.vr-section { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 14px; display: flex; flex-direction: column; gap: 8px; }
.vr-section-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); text-transform: uppercase; letter-spacing: 0.05em; }
.vr-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.vr-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; font-size: 13px; }
.vr-word { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.vr-meaning { color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vr-count { color: var(--dsw-alias-state-error-primary); font-variant-numeric: tabular-nums; flex: none; }
.vr-empty { color: var(--dsw-alias-label-secondary); font-size: 13px; }
.vr-queue { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.vr-weak-tools { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.vr-weak-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; max-height: 260px; overflow: auto; }
.vr-weak-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; font-size: 13px; }
.vr-weak-word { font-weight: 600; flex: none; }
.vr-weak-meaning { color: var(--dsw-alias-label-secondary); flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vr-weak-meta { color: var(--dsw-alias-label-secondary); font-size: 12px; flex: none; font-variant-numeric: tabular-nums; }
.vr-weak-actions { display: flex; gap: 4px; flex: none; }
.vr-weak-example { flex-basis: 100%; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.vr-mini { appearance: none; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; border-radius: 5px; padding: 1px 6px; cursor: pointer; }
.vr-mini:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.vr-mini:disabled { opacity: 0.5; cursor: default; }
.vr-conflict { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.vr-history { display: flex; align-items: baseline; gap: 10px; }
.vr-history-vals { font-size: 12px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.vr-diag { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; font-size: 12px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.vr-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.vr-settings { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 14px; }
.vr-settings summary { cursor: pointer; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); text-transform: uppercase; letter-spacing: 0.05em; }
.vr-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; margin-top: 12px; }
.vr-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.vr-field input { box-sizing: border-box; width: 100%; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; padding: 6px 8px; }
.vr-field input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.vr-save-row { display: flex; align-items: center; gap: 10px; margin-top: 12px; }
.vr-save { appearance: none; border: 1px solid var(--dsw-alias-brand-primary); background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; font-size: 13px; font-weight: 600; border-radius: 8px; padding: 6px 14px; cursor: pointer; }
.vr-save:disabled { opacity: 0.55; cursor: default; }
.vr-unlimited { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.vr-select-row { display: flex; align-items: center; gap: 10px; }
.vr-select-label { font-size: 12px; color: var(--dsw-alias-label-secondary); flex: none; }
.vr-select { box-sizing: border-box; flex: 1 1 auto; min-width: 0; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; padding: 6px 8px; }
.vr-select:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.vr-qq { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.vr-qq-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-border-l2); flex: none; }
.vr-qq-on .vr-qq-dot { background: var(--dsw-alias-brand-primary); }
.vr-qq-text { flex: 1 1 auto; }
.vr-qq-btn { appearance: none; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; border-radius: 6px; padding: 3px 10px; cursor: pointer; }
.vr-qq-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.vr-qq-btn:disabled { opacity: 0.55; cursor: default; }
.vr-qq-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
@media (max-width: 520px) { .vr-root { padding: calc(20px + var(--dsh-frame-top-clearance, 0px)) 14px 40px; } .vr-grid { grid-template-columns: 1fr; } }
`

    function useLocaleRevision() {
      const [, setRevision] = React.useState(0)
      React.useEffect(() => {
        if (!clientCtx || !clientCtx.locale) return undefined
        return clientCtx.locale.subscribe(() => setRevision((value) => value + 1))
      }, [])
    }

    function clockText(ms) {
      const date = new Date(ms)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }

    function qqStateText(qq, t) {
      const builtin = qq && qq.builtin ? qq.builtin : null
      if (builtin && builtin.configured) {
        if (builtin.state === 'connected') return t('qqConnected')
        if (builtin.state === 'connecting') return t('qqConnecting')
        if (builtin.state === 'reconnecting') {
          const retry = Number.isFinite(builtin.nextRetryAt) ? ` · ${clockText(builtin.nextRetryAt)}` : ''
          return `${t('qqReconnecting')}${retry}${builtin.error ? `：${builtin.error}` : ''}`
        }
        if (builtin.state === 'failed') return `${t('qqFailed')}${builtin.error ? `：${builtin.error}` : ''}`
        return t('qqOff')
      }
      if (!qq) return t('qqMissing')
      return qq.available ? t('qqReady') : qq.bound ? t('qqUnbound') : t('qqMissing')
    }

    function Panel() {
      const snapshot = useSnapshot()
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [actionError, setActionError] = React.useState('')
      const [settingsDraft, setSettingsDraft] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [saved, setSaved] = React.useState(false)
      const [qqBusy, setQqBusy] = React.useState(false)
      const [qqNote, setQqNote] = React.useState('')
      const [wordBusy, setWordBusy] = React.useState('')
      const [qqDraft, setQqDraft] = React.useState({ appId: '', secret: '', apiBase: '' })
      const [qqBuiltinBusy, setQqBuiltinBusy] = React.useState(false)
      const [weeklyBusy, setWeeklyBusy] = React.useState(false)
      useLocaleRevision()
      const t = clientCtx && clientCtx.locale ? clientCtx.locale.bind(NS) : (key) => key

      React.useEffect(() => {
        if (!snapshot || !snapshot.settings || settingsDraft !== null) return
        setSettingsDraft({ ...snapshot.settings })
      }, [snapshot, settingsDraft])

      React.useEffect(() => {
        refresh()
      }, [])

      const start = () => {
        if (busy) return
        requestNotificationPermission()
        setBusy(true)
        setActionError('')
        setSaved(false)
        api('start', { method: 'POST' })
          .then((value) => {
            publish(value)
            // In QQ mode the review belongs to the QQ chat; do not navigate the
            // web UI into the bot's bound session.
            if (value && value.sessionId && (!value.qq || !value.qq.mode) && clientCtx && clientCtx.uiWorkspace) {
              clientCtx.uiWorkspace.openSession(value.sessionId)
            }
          })
          .catch((cause) => {
            const code = cause && cause.code
            if (cause && cause.value) publish(cause.value)
            if (code === 'no-due') {
              const next = cause.value && Number.isFinite(cause.value.nextDueAt) ? ` · ${t('nextDue')} ${clockText(cause.value.nextDueAt)}` : ''
              setActionError(`${t('noDueNow')}${next}`)
              return
            }
            setActionError(code === 'no-session' ? t('noSession') : code === 'no-words' ? t('empty') : String(cause && cause.message ? cause.message : cause))
          })
          .finally(() => setBusy(false))
      }

      const stop = () => {
        if (busy) return
        setBusy(true)
        setActionError('')
        api('stop', { method: 'POST' })
          .then(publish)
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setBusy(false))
      }

      // Strong-pause: silent cancellation of the in-flight turn (req. 8).
      const interrupt = () => {
        if (busy || !snapshot || !snapshot.turnInFlight) return
        setBusy(true)
        setActionError('')
        api('interrupt', { method: 'POST' })
          .then((value) => {
            publish(value)
            setActionError('')
          })
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setBusy(false))
      }

      const selectSession = (event) => {
        const sessionId = event.target.value
        if (!sessionId) return
        setBusy(true)
        setActionError('')
        api('select', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        })
          .then(publish)
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setBusy(false))
      }

      const changeLimit = (key) => (event) => {
        const value = event.target.value
        setSettingsDraft((draft) => ({ ...(draft || {}), [key]: value }))
        setSaved(false)
      }

      const saveSettings = () => {
        if (!settingsDraft || saving) return
        setSaving(true)
        setActionError('')
        api('settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(settingsDraft),
        })
          .then((value) => {
            publish(value)
            setSettingsDraft({ ...value.settings })
            setSaved(true)
            setTimeout(() => setSaved(false), 2500)
          })
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setSaving(false))
      }

      const qqCall = (path) => {
        if (qqBusy) return
        setQqBusy(true)
        setActionError('')
        setQqNote('')
        api(path, { method: 'POST' })
          .then((value) => {
            publish(value)
            if (path === 'qq/test' || path === 'qq/builtin/test') {
              const test = value && value.qqTest ? value.qqTest : null
              if (test && test.ok) setQqNote(t('qqTestSent'))
              else if (test && test.error) setActionError(test.error)
            }
          })
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setQqBusy(false))
      }

      const toggleQq = () => qqCall(qq && qq.mode ? 'qq/disable' : 'qq/enable')
      const testQq = () => qqCall('qq/test')

      const builtinAction = (path, body) => {
        if (qqBuiltinBusy) return
        setQqBuiltinBusy(true)
        setActionError('')
        setQqNote('')
        api(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        })
          .then((value) => {
            publish(value)
            if (path === 'qq/builtin/save') setQqDraft({ appId: '', secret: '', apiBase: '' })
          })
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setQqBuiltinBusy(false))
      }
      const saveBuiltin = () =>
        builtinAction('qq/builtin/save', {
          appId: qqDraft.appId,
          appSecret: qqDraft.secret,
          apiBase: qqDraft.apiBase,
          enabled: true,
        })
      const disableBuiltin = () => builtinAction('qq/builtin/disable')
      const testBuiltin = () => builtinAction('qq/builtin/test')
      const draftField = (key) => (event) => {
        const value = event.target.value
        setQqDraft((draft) => ({ ...(draft || {}), [key]: value }))
      }

      // Wrong-word book actions: master (known), forget (ask again now),
      // remove (out of the ledger). All of them return a fresh snapshot.
      const wordCall = (op, word) => {
        if (wordBusy) return
        setWordBusy(`${op}:${word}`)
        setActionError('')
        api(`words/${op}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ word }),
        })
          .then(publish)
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setWordBusy(''))
      }

      // Whole-ledger operation: clear the wrong history but keep the words, so
      // a corrupted schedule can be repaired without a new worksheet.
      const resetProgress = () => {
        if (wordBusy) return
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('resetConfirm'))) return
        setWordBusy('reset')
        setActionError('')
        api('words/reset', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirm: true }),
        })
          .then(publish)
          .catch((cause) => setActionError(String(cause && cause.message ? cause.message : cause)))
          .finally(() => setWordBusy(''))
      }

      // Weekly coaching: ask the plugin to generate this week's report. The
      // model writes LEVEL / FOCUS / IMPORTANT / ADVICE and the plugin applies it.
      const runWeekly = () => {
        if (weeklyBusy) return
        setWeeklyBusy(true)
        setActionError('')
        api('weekly/run', { method: 'POST' })
          .then(publish)
          .catch((cause) => {
            const code = cause && cause.code
            if (cause && cause.value) publish(cause.value)
            setActionError(
              code === 'pending'
                ? t('weeklyPending')
                : code === 'review-running'
                  ? t('weeklyStopFirst')
                  : String(cause && cause.message ? cause.message : cause),
            )
          })
          .finally(() => setWeeklyBusy(false))
      }

      // 错词专项：只过一遍错词池，不占新词额度。
      const reviewWrong = () => {
        if (wordBusy) return
        requestNotificationPermission()
        setWordBusy('wrong-review')
        setActionError('')
        api('review/wrong', { method: 'POST' })
          .then(publish)
          .catch((cause) => {
            const code = cause && cause.code
            if (cause && cause.value) publish(cause.value)
            setActionError(
              code === 'no-wrong'
                ? t('reviewWrongEmpty')
                : code === 'no-session'
                  ? t('noSession')
                  : String(cause && cause.message ? cause.message : cause),
            )
          })
          .finally(() => setWordBusy(''))
      }

      const exportWords = (format) => {
        try {
          const name = format === 'csv' ? 'vocab-weak.csv' : format === 'json' ? 'vocab-weak.json' : 'vocab-weak.txt'
          const url = new URL(`${API}/export.${format}?scope=weak`, document.baseURI).href
          const link = document.createElement('a')
          link.href = url
          link.download = name
          document.body.appendChild(link)
          link.click()
          link.remove()
        } catch (cause) {
          setActionError(String(cause && cause.message ? cause.message : cause))
        }
      }

      const due = snapshot ? snapshot.dueToday : 0
      const wrong = snapshot ? snapshot.wrongCount : 0
      const total = snapshot ? snapshot.total : 0
      const dueTiers = snapshot && snapshot.dueTiers ? snapshot.dueTiers : { wrong: 0, fuzzy: 0, ok: 0, new: 0 }
      const weekly = snapshot ? snapshot.weekly : null
      const focus = snapshot ? snapshot.focus : null
      const wrongAvailable = snapshot ? snapshot.wrongAvailable || 0 : 0
      const phaseInfo = snapshot ? snapshot.phaseInfo : null
      const loop = snapshot ? snapshot.loop : 'idle'
      const running = loop === 'running'
      const turnInFlight = Boolean(snapshot && snapshot.turnInFlight)
      const sessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : []
      const selectedSessionId = snapshot && typeof snapshot.selectedSessionId === 'string' ? snapshot.selectedSessionId : ''
      const queue = snapshot && Array.isArray(snapshot.queue) ? snapshot.queue : []
      const weak = snapshot && Array.isArray(snapshot.weakWords) ? snapshot.weakWords : []
      const lastConflict = snapshot ? snapshot.lastConflict : null
      const history = snapshot && Array.isArray(snapshot.history) ? snapshot.history : []
      const lastImport = snapshot ? snapshot.lastImport : null
      const diag = snapshot ? snapshot.diag : null
      const counters = snapshot && snapshot.counters ? snapshot.counters : { new: 0, review: 0, total: 0, minutes: 0 }
      const quota = snapshot ? snapshot.quota : null
      const idleReason = snapshot ? snapshot.idleReason : null
      const reminder = snapshot ? snapshot.reminder : null
      const qq = snapshot ? snapshot.qq : null
      const showReminder = reminder && reminder.dueCount > 0 && snapshot.dueNow > 0 && !running

      return h(
        'div',
        { className: 'vr-root' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'vr-wrap' },
          h(
            'div',
            { className: 'vr-head' },
            h('h2', { className: 'vr-title' }, t('title')),
            h('div', { className: 'vr-badge' }, running ? t('running') : loop === 'stopped' ? t('stopped') : ''),
          ),
          h(
            'div',
            { className: 'vr-select-row' },
            h('label', { className: 'vr-select-label', htmlFor: 'vr-conversation' }, t('conversation')),
            h(
              'select',
              {
                id: 'vr-conversation',
                className: 'vr-select',
                value: selectedSessionId,
                onChange: selectSession,
                disabled: busy || sessions.length === 0,
                'aria-label': t('conversation'),
              },
              sessions.length === 0
                ? h('option', { value: '' }, t('selectPlaceholder'))
                : sessions.map((session) =>
                    h('option', { value: session.sessionId, key: session.sessionId }, session.title),
                  ),
            ),
          ),
          qq
            ? h(
                'div',
                { className: `vr-qq${qq.mode ? ' vr-qq-on' : ''}` },
                h('span', { className: 'vr-qq-dot', 'aria-hidden': 'true' }),
                h('span', { className: 'vr-qq-text' }, qqStateText(qq, t)),
                qq.transport === 'bot' && qq.available
                  ? h(
                      'button',
                      { className: 'vr-qq-btn', type: 'button', onClick: toggleQq, disabled: qqBusy },
                      qq.mode ? t('qqDisable') : t('qqEnable'),
                    )
                  : null,
                qq.transport === 'bot' && qq.available
                  ? h(
                      'button',
                      { className: 'vr-qq-btn', type: 'button', onClick: testQq, disabled: qqBusy },
                      qqBusy ? t('qqSending') : t('qqTest'),
                    )
                  : null,
                qq.transport === 'builtin' && qq.builtin && qq.builtin.state === 'connected'
                  ? h(
                      'button',
                      { className: 'vr-qq-btn', type: 'button', onClick: testBuiltin, disabled: qqBuiltinBusy },
                      qqBuiltinBusy ? t('qqSending') : t('qqTest'),
                    )
                  : null,
                qq.transport === 'builtin' && qq.builtin && qq.builtin.configured
                  ? h(
                      'button',
                      { className: 'vr-qq-btn', type: 'button', onClick: disableBuiltin, disabled: qqBuiltinBusy },
                      t('qqBuiltinDisable'),
                    )
                  : null,
              )
            : null,
          qq && qq.mode && qq.error ? h('div', { className: 'vr-error', role: 'alert' }, qq.error) : null,
          qq && qq.builtin && qq.builtin.state === 'connected' && !qq.builtin.target
            ? h('div', { className: 'vr-hint' }, t('qqNoTarget'))
            : null,
          qqNote ? h('div', { className: 'vr-qq-note' }, qqNote) : null,
          h(
            'details',
            { className: 'vr-settings' },
            h('summary', null, t('qqBuiltin')),
            h(
              'div',
              { className: 'vr-grid' },
              h(
                'label',
                { className: 'vr-field' },
                h('span', null, t('qqAppId')),
                h('input', {
                  type: 'text',
                  value: qqDraft.appId,
                  placeholder: qq && qq.builtin && qq.builtin.appId ? qq.builtin.appId : 'AppID',
                  onChange: draftField('appId'),
                  disabled: qqBuiltinBusy,
                }),
              ),
              h(
                'label',
                { className: 'vr-field' },
                h('span', null, t('qqAppSecret')),
                h('input', {
                  type: 'password',
                  value: qqDraft.secret,
                  placeholder: qq && qq.builtin && qq.builtin.secretSet ? t('qqSecretSaved') : 'AppSecret',
                  onChange: draftField('secret'),
                  disabled: qqBuiltinBusy,
                }),
              ),
              h(
                'label',
                { className: 'vr-field' },
                h('span', null, t('qqApiBase')),
                h('input', {
                  type: 'text',
                  value: qqDraft.apiBase,
                  placeholder: qq && qq.builtin ? qq.builtin.apiBase : 'https://api.sgroup.qq.com',
                  onChange: draftField('apiBase'),
                  disabled: qqBuiltinBusy,
                }),
              ),
            ),
            h('div', { className: 'vr-hint' }, t('qqBuiltinHint')),
            h(
              'div',
              { className: 'vr-save-row' },
              h(
                'button',
                { className: 'vr-save', type: 'button', onClick: saveBuiltin, disabled: qqBuiltinBusy },
                qqBuiltinBusy ? t('saving') : t('qqBuiltinSave'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'vr-stats', 'aria-live': 'polite' },
            h('div', { className: 'vr-stat' }, h('span', { className: 'vr-num' }, String(due)), h('span', { className: 'vr-label' }, t('dueToday'))),
            h('div', { className: 'vr-stat' }, h('span', { className: 'vr-num' }, String(wrong)), h('span', { className: 'vr-label' }, t('wrong'))),
            h('div', { className: 'vr-stat' }, h('span', { className: 'vr-num' }, String(total)), h('span', { className: 'vr-label' }, t('total'))),
          ),
          h(
            'div',
            { className: 'vr-counters' },
            `${t('today')}: ${t('newLabel')} ${counters.new} · ${t('reviewLabel')} ${counters.review} · ${t('spellingLabel')} ${counters.spelling || 0} · ${counters.total} ${t('questions')} · ${Math.round(counters.minutes)} ${t('minutes')}`,
          ),
          h(
            'div',
            { className: 'vr-counters' },
            `${t('examplesLabel')}: ${snapshot && snapshot.examplesCount ? snapshot.examplesCount : 0} · ${t('spellingStage')}: ${snapshot && snapshot.spellingReady ? snapshot.spellingReady : 0}`,
          ),
          h(
            'div',
            { className: 'vr-counters' },
            `${t('dueTracks')}: ${t('tierWrong')} ${dueTiers.wrong} · ${t('tierFuzzy')} ${dueTiers.fuzzy} · ${t('tierOk')} ${dueTiers.ok} · ${t('tierNew')} ${dueTiers.new}`,
          ),
          phaseInfo
            ? h(
                'div',
                { className: 'vr-counters', 'aria-live': 'polite' },
                `${t('phaseToday')}: ${t('phaseNew')} ${phaseInfo.newAsked}/${phaseInfo.newLimit > 0 ? phaseInfo.newLimit : '∞'} · ${t('phaseWrong')} ${phaseInfo.wrongAskedToday}/${phaseInfo.wrongPool} · ${t('phaseReview')} ${snapshot.dueNow}${
                  phaseInfo.newByFreq
                    ? ` · ${t('phaseFreq')} ${t('phaseHigh')} ${phaseInfo.newByFreq.high} / ${t('phaseNormal')} ${phaseInfo.newByFreq.normal} / ${t('phaseLow')} ${phaseInfo.newByFreq.low}`
                    : ''
                }`,
              )
            : null,
          phaseInfo && phaseInfo.untaggedNew > 0
            ? h(
                'div',
                { className: 'vr-hint' },
                `${t('freqUntagged')} ${phaseInfo.untaggedNew} — ${t('freqUntaggedHint')}`,
              )
            : null,
          snapshot && snapshot.examplesMissing > 0
            ? h(
                'div',
                { className: 'vr-hint' },
                `${t('examplesMissing')} ${snapshot.examplesMissing} — ${t('examplesMissingHint')}`,
              )
            : null,
          weekly
            ? h(
                'div',
                { className: 'vr-weekly' },
                h(
                  'div',
                  { className: 'vr-section-title' },
                  `${t('weeklyTitle')}${weekly.lastAt ? ` · ${clockText(weekly.lastAt)}` : ''}`,
                ),
                weekly.pending
                  ? h('div', { className: 'vr-hint' }, t('weeklyPending'))
                  : weekly.report
                    ? h(
                        'div',
                        { className: 'vr-weekly-body' },
                        weekly.report.level ? h('div', null, `${t('weeklyLevel')}: ${weekly.report.level}`) : null,
                        weekly.report.focus && weekly.report.focus.length > 0
                          ? h('div', null, `${t('weeklyFocus')}: ${weekly.report.focus.join(', ')}`)
                          : null,
                        weekly.report.important && weekly.report.important.length > 0
                          ? h('div', null, `${t('weeklyImportant')}: ${weekly.report.important.join(', ')}`)
                          : null,
                        weekly.report.advice ? h('div', null, `${t('weeklyAdvice')}: ${weekly.report.advice}`) : null,
                        h(
                          'div',
                          { className: 'vr-hint' },
                          `${t('weeklyPriority')} ${weekly.priorityCount || 0} · ${t('weeklyImportantCount')} ${weekly.importantCount || 0}`,
                        ),
                      )
                    : h('div', { className: 'vr-hint' }, t('weeklyNone')),
                h(
                  'div',
                  { className: 'vr-save-row' },
                  h(
                    'button',
                    {
                      className: 'vr-mini',
                      type: 'button',
                      onClick: runWeekly,
                      disabled: weeklyBusy || Boolean(weekly.pending) || running,
                    },
                    weeklyBusy || weekly.pending ? t('weeklyWorking') : t('weeklyRun'),
                  ),
                ),
              )
            : null,
          focus
            ? h(
                'div',
                { className: 'vr-idle', role: 'status' },
                `${t('wrongFocus')}: ${t('wrongAsked')} ${focus.asked}`,
              )
            : null,
          !running && idleReason && idleReason.kind === 'wrong-done'
            ? h(
                'div',
                { className: 'vr-idle', role: 'status' },
                `${t('wrongDone')}${idleReason.remaining > 0 ? ` · ${t('wrongRemaining')} ${idleReason.remaining}` : ''}`,
              )
            : null,
          quota ? h('div', { className: 'vr-quota', role: 'status' }, quota.message) : null,
          !running && idleReason && idleReason.kind === 'no-due'
            ? h(
                'div',
                { className: 'vr-idle', role: 'status' },
                `${t('idleDone')}${Number.isFinite(idleReason.nextDueAt) ? ` · ${t('nextDue')} ${clockText(idleReason.nextDueAt)}` : ''}`,
              )
            : null,
          showReminder
            ? h(
                'div',
                { className: 'vr-banner', role: 'status' },
                h('span', { className: 'vr-banner-dot', 'aria-hidden': 'true' }),
                h('span', null, `${reminder.dueCount} ${t('reminderDue')}`),
              )
            : null,
          h(
            'div',
            { className: 'vr-actions' },
            h(
              'button',
              {
                className: 'vr-start',
                type: 'button',
                onClick: start,
                disabled: busy || total === 0 || turnInFlight,
              },
              busy && !turnInFlight
                ? t('starting')
                : running
                  ? t('continueLoop')
                  : queue.length > 0
                    ? t('resume')
                    : t('start'),
            ),
            h(
              'button',
              {
                className: 'vr-stop',
                type: 'button',
                onClick: interrupt,
                disabled: busy || !turnInFlight,
                title: turnInFlight ? t('stop') : t('hint'),
              },
              busy && turnInFlight ? t('stopping') : t('stop'),
            ),
            running && !turnInFlight
              ? h('button', { className: 'vr-pause', type: 'button', onClick: stop, disabled: busy }, t('pause'))
              : null,
          ),
          error || actionError ? h('div', { className: 'vr-error', role: 'alert' }, error || actionError) : null,
          !running ? h('div', { className: 'vr-hint' }, t('autoContinue')) : null,
          total === 0
            ? h('div', { className: 'vr-section' }, h('div', { className: 'vr-empty' }, t('empty')))
            : h(
                'div',
                { className: 'vr-section' },
                h(
                  'div',
                  { className: 'vr-weak-tools' },
                  h('div', { className: 'vr-section-title' }, `${t('weakWords')} · ${weak.length}`),
                  h(
                    'span',
                    { className: 'vr-weak-actions' },
                    h(
                      'button',
                      {
                        className: 'vr-mini',
                        type: 'button',
                        onClick: reviewWrong,
                        disabled: Boolean(wordBusy) || wrongAvailable === 0 || running,
                        title: wrongAvailable === 0 ? t('reviewWrongEmpty') : t('reviewWrong'),
                      },
                      wordBusy === 'wrong-review' ? t('weeklyWorking') : t('reviewWrong'),
                    ),
                    h(
                      'button',
                      { className: 'vr-mini', type: 'button', onClick: () => exportWords('csv'), disabled: weak.length === 0 },
                      t('exportCsv'),
                    ),
                    h(
                      'button',
                      { className: 'vr-mini', type: 'button', onClick: () => exportWords('json'), disabled: weak.length === 0 },
                      t('exportJson'),
                    ),
                    h(
                      'button',
                      { className: 'vr-mini', type: 'button', onClick: () => exportWords('anki'), disabled: weak.length === 0 },
                      t('exportAnki'),
                    ),
                  ),
                ),
                h('div', { className: 'vr-idle' }, t('weakHint')),
                weak.length === 0
                  ? h('div', { className: 'vr-empty' }, t('noWeak'))
                  : h(
                      'ul',
                      { className: 'vr-weak-list' },
                      weak.map((item) =>
                        h(
                          'li',
                          { className: 'vr-weak-row', key: item.word },
                          h('span', { className: 'vr-weak-word' }, item.word),
                          h('span', { className: 'vr-weak-meaning' }, item.meaning || '—'),
                          h(
                            'span',
                            { className: 'vr-weak-meta' },
                            `${item.errors > 0 ? `${item.errors} ${t('wrongTimes')}` : ''}${item.errors > 0 && item.fuzzy > 0 ? ' · ' : ''}${item.fuzzy > 0 ? `${item.fuzzy} ${t('fuzzyTimes')}` : ''}`,
                          ),
                          h(
                            'span',
                            { className: 'vr-weak-actions' },
                            h(
                              'button',
                              { className: 'vr-mini', type: 'button', onClick: () => wordCall('master', item.word), disabled: Boolean(wordBusy) },
                              t('markMastered'),
                            ),
                            h(
                              'button',
                              { className: 'vr-mini', type: 'button', onClick: () => wordCall('forget', item.word), disabled: Boolean(wordBusy) },
                              t('forgetWord'),
                            ),
                            h(
                              'button',
                              { className: 'vr-mini', type: 'button', onClick: () => wordCall('remove', item.word), disabled: Boolean(wordBusy) },
                              t('removeWord'),
                            ),
                          ),
                          item.example
                            ? h('span', { className: 'vr-weak-example' }, `${t('examplePrefix')}: ${item.example}`)
                            : null,
                        ),
                      ),
                    ),
                queue.length > 0 ? h('div', { className: 'vr-queue' }, `${t('queue')}: ${queue.join(', ')}`) : null,
                lastConflict
                  ? h(
                      'div',
                      { className: 'vr-conflict' },
                      `${t('conflictLine')}: ${lastConflict.word} · ${lastConflict.answer || '—'} → ${lastConflict.expected || '—'}`,
                    )
                  : null,
                h('div', { className: 'vr-hint' }, t('verifyNote')),
                history.length > 0 || counters.total > 0
                  ? h(
                      'div',
                      { className: 'vr-history' },
                      h('span', { className: 'vr-section-title' }, t('historyTitle')),
                      h(
                        'span',
                        { className: 'vr-history-vals', title: t('historyHint') },
                        [
                          ...history.slice(-6),
                          { date: 'today', asked: counters.total, errors: counters.errors || 0 },
                        ]
                          .map(
                            (row) =>
                              `${row.date === 'today' ? t('today') : row.date.slice(5)} ${row.asked}/${row.errors || 0}`,
                          )
                          .join(' · '),
                      ),
                    )
                  : null,
                lastImport
                  ? h(
                      'div',
                      { className: lastImport.parsed < 3 ? 'vr-error' : 'vr-hint' },
                      `${t('lastImportLabel')}: ${lastImport.mode === 'article' ? 'article' : 'list'} · ${lastImport.parsed} → ${lastImport.added}` +
                        `${lastImport.extra ? ` · +${lastImport.extra} ${t('extraWordLabel')}` : ''}` +
                        `${lastImport.skippedBasic ? ` · −${lastImport.skippedBasic} ${t('skippedBasicLabel')}` : ''}` +
                        `${lastImport.notExam ? ` · −${lastImport.notExam} ${t('skippedOutLabel')}` : ''}` +
                        `${lastImport.parsed < 3 ? ` · ${t('importIncomplete')}` : ''}`,
                    )
                  : null,
              ),
          h(
            'details',
            { className: 'vr-settings' },
            h('summary', null, t('settings')),
            h(
              'div',
              { className: 'vr-grid' },
              ...[
                ['dailyNewLimit', t('dailyNewLimit')],
                ['dailyTotalLimit', t('dailyTotalLimit')],
                ['dailyMinutesLimit', t('dailyMinutesLimit')],
                ['reminderMaxPerDay', t('reminderMaxPerDay')],
              ].map(([key, label]) =>
                h(
                  'label',
                  { className: 'vr-field', key },
                  h('span', null, label),
                  h('input', {
                    type: 'number',
                    min: 0,
                    step: 1,
                    inputMode: 'numeric',
                    value: settingsDraft && settingsDraft[key] !== undefined ? settingsDraft[key] : '',
                    onChange: changeLimit(key),
                    disabled: saving,
                  }),
                ),
              ),
            ),
            h(
              'label',
              { className: 'vr-field', key: 'qqDuePush' },
              h('span', null, t('duePushLabel')),
              h('input', {
                type: 'checkbox',
                checked: !(settingsDraft && settingsDraft.qqDuePush === false),
                onChange: (event) =>
                  setSettingsDraft((draft) => ({ ...(draft || {}), qqDuePush: Boolean(event.target.checked) })),
                disabled: saving,
              }),
            ),
            h('div', { className: 'vr-unlimited' }, t('unlimited')),
            h(
              'div',
              { className: 'vr-save-row' },
              h('button', { className: 'vr-save', type: 'button', onClick: saveSettings, disabled: saving }, saving ? t('saving') : saved ? t('saved') : t('save')),
            ),
          ),
          diag
            ? h(
                'details',
                { className: 'vr-settings' },
                h('summary', null, t('diagTitle')),
                h(
                  'div',
                  { className: 'vr-diag' },
                  h('div', null, `${t('diagLedger')}: ${diag.words} ${t('wordsUnit')} · ${Math.round((diag.ledgerBytes || 0) / 1024)} KB`),
                  h('div', null, `${t('diagSave')}: ${diag.lastSaveMs} ms${diag.lastSaveAt ? ` · ${clockText(diag.lastSaveAt)}` : ''}`),
                  h('div', null, `${t('diagQueue')}: ${diag.queueLength} · ${t('dueToday')} ${due}`),
                  h(
                    'div',
                    null,
                    `${t('diagExam')}: ${String(diag.examLevel || '').toUpperCase()} · ${t('diagVerify')}: ${diag.verifyAnswers ? 'on' : 'off'}`,
                  ),
                  h(
                    'div',
                    { className: 'vr-save-row' },
                    h(
                      'button',
                      { className: 'vr-mini', type: 'button', onClick: resetProgress, disabled: Boolean(wordBusy) },
                      t('resetProgress'),
                    ),
                  ),
                ),
              )
            : null,
          h('div', { className: 'vr-hint' }, t('hint')),
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx) {
        clientCtx = ctx
        ctx.effect(() => {
          let disposeEn = () => {}
          let disposeZh = () => {}
          try {
            disposeEn = ctx.locale.register(NS, 'en', EN)
            disposeZh = ctx.locale.register(NS, 'zh', ZH)
          } catch (error) {
            // A client hot-reload can leave the namespace registered; missing
            // dictionaries must not abort the slot registration below.
            console.error('vocab-review: dictionary registration failed', error)
          }
          return () => {
            try {
              disposeZh()
              disposeEn()
            } catch {
              /* already disposed */
            }
          }
        }, 'vocab-review: dictionaries')

        ctx.effect(() => {
          try {
            const saved = Number(localStorage.getItem(NOTIFIED_KEY) || '0')
            if (Number.isFinite(saved)) store.notified = saved
          } catch {
            /* ignore */
          }
          refresh()
          store.timer = setInterval(refresh, 2000)
          return () => {
            if (store.timer !== null) clearInterval(store.timer)
            store.timer = null
          }
        }, 'vocab-review: state poll')

        const panelLabel = () => {
          const translate = clientCtx && clientCtx.locale ? clientCtx.locale.bind(NS) : (key) => key
          return translate('title')
        }
        // One failing slot must never abort the other registrations (a
        // single-occupant slot rejection used to blank the whole entry).
        const registerSlot = (slot, options, component) => {
          const attempt = () => {
            try {
              return ctx.slots.register(options, component)
            } catch (error) {
              console.error(`vocab-review: ${slot} registration failed`, error)
              return () => {}
            }
          }
          try {
            ctx.slots.inject(slot, attempt)
          } catch (error) {
            console.error(`vocab-review: ${slot} inject failed`, error)
          }
        }
        registerSlot('sidebar.panellist', { name: 'sidebar.panellist', id: 'vocab-review', order: 20, label: panelLabel }, Icon)
        registerSlot('main', { name: 'main', key: 'vocab-review' }, Panel)

        // Right-click menu on a sidebar conversation: pin that conversation as
        // the review target (same effect as the panel's conversation dropdown).
        // The primitives module is optional: a missing one must not break the
        // panel registrations above.
        const MENU_SLOT = 'sidebar.workspaces.session.menu.item'
        try {
          const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
          if (primitives && typeof primitives.MenuItemButton === 'function') {
            const MenuItemButton = primitives.MenuItemButton
            const MenuIcon = primitives.IconLinkOutlineRegular
            function ReviewMenuRow(props) {
              const snapshot = useSnapshot()
              const sessionId = props && props.sessionId
              const translate = props && typeof props.t === 'function' ? props.t : (key) => key
              const selected = Boolean(snapshot && sessionId && snapshot.selectedSessionId === sessionId)
              const [, setMenuOpen] = props.useMenuOpenState()
              const onSelect = () => {
                setMenuOpen(false)
                api('select', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ sessionId }),
                })
                  .then(publish)
                  .catch((error) => console.warn('vocab-review: menu select failed', error))
              }
              return h(
                MenuItemButton,
                { onSelect, icon: MenuIcon ? h(MenuIcon, { size: 14 }) : undefined },
                translate(selected ? 'menuSelectedReview' : 'menuBindReview'),
              )
            }
            registerSlot(
              MENU_SLOT,
              { name: MENU_SLOT, id: 'vocab-review-review-target', order: 889, locale: NS },
              ReviewMenuRow,
            )
          }
        } catch (error) {
          console.warn('vocab-review: session menu item unavailable', error)
        }
      },
    }
  },
})
