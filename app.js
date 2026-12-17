    /**
     * 我的英文單字本 - 核心應用程式邏輯
     * 包含：
     * 1. 本機單字資料庫管理 (localStorage)
     * 2. 每日一字智慧抽選 (每日固定一字 + 隨時再抽一字)
     * 3. Gemini API 智慧文法批改（含指數退避重試與離線基礎備援）
     * 4. iOS Web Speech API 英文朗讀
     */

    const GEMINI_MODEL = 'gemini-3.5-flash-lite';

    const STORAGE_KEYS = {
      WORDS: 'my_vocab_coach_words_v1',
      DAILY: 'my_vocab_coach_daily_v1',
      API_KEY: 'my_vocab_coach_gemini_key_v1', // 舊版明文金鑰，僅用於遷移
      API_KEY_ENC: 'my_vocab_coach_gemini_key_enc_v1',
      AI_CONSENT: 'my_vocab_coach_ai_consent_v1',
      BACKUP: 'my_vocab_coach_backup_v1',
      BEFORE_RESTORE: 'my_vocab_coach_before_restore_v1',
      DAMAGED: 'my_vocab_coach_damaged_v1'
    };

    const PBKDF2_ITERATIONS = 600000;
    const MIN_PASS_LENGTH = 8;
    const AUTO_LOCK_MS = 15 * 60 * 1000;
    const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
    const MAX_IMPORT_WORDS = 10000;
    const DAY_MS = 24 * 60 * 60 * 1000;

    // 預設精選單字（初次使用時自動載入，方便立即體驗）
    const INITIAL_WORDS = [
      {
        id: 'w-init-1',
        word: 'worthwhile',
        pos: 'adj.',
        meaning: '值得花時間（或精力）的',
        note: '常用句型：It is worthwhile to do sth / doing sth',
        createdAt: Date.now() - 300000,
        sentences: [
          {
            original: 'Learning a new language takes time, but it is definitely worthwhile.',
            corrected: 'Learning a new language takes time, but it is definitely worthwhile.',
            feedback: '文法與語意非常自然道地！',
            date: '範例造句'
          }
        ]
      },
      {
        id: 'w-init-2',
        word: 'witty',
        pos: 'adj.',
        meaning: '機智風趣的、妙語如珠的',
        note: '比 funny 更有「聰明、反應快」的含意',
        createdAt: Date.now() - 200000,
        sentences: []
      },
      {
        id: 'w-init-3',
        word: "lift one's spirits",
        pos: 'phr.',
        meaning: '振奮某人的精神、讓心情變好',
        note: 'spirit 作為「情緒、心情」時通常用複數 spirits',
        createdAt: Date.now() - 100000,
        sentences: []
      }
    ];

    const state = {
      words: [],
      dailyWordId: null,
      selectedWordId: null,
      apiKey: '',
      lastCorrection: null,
      searchQuery: ''
    };

    // 輕量提示框
    function showToast(msg) {
      const box = document.getElementById('toastBox');
      const text = document.getElementById('toastMsg');
      text.textContent = msg;
      box.classList.remove('opacity-0');
      clearTimeout(window._toastTimer);
      window._toastTimer = setTimeout(() => {
        box.classList.add('opacity-0');
      }, 2400);
    }

    function readJson(key) {
      try {
        return JSON.parse(localStorage.getItem(key) || 'null');
      } catch (e) {
        return null;
      }
    }

    // ==================== 確認視窗 ====================
    // 回傳 'ok'、'alt' 或 null（取消）。validate 傳回錯誤文字時視窗保持開啟。
    let closeAsk = null;
    function ask({ title, body, ok, alt = '', danger = false, password = false, validate = null }) {
      if (closeAsk) closeAsk(null);
      const el = id => document.getElementById(id);
      const previousFocus = document.activeElement;
      el('askTitle').textContent = title;
      el('askBody').textContent = body;
      el('askOk').textContent = ok;
      el('askOk').disabled = false;
      el('askOk').classList.toggle('bg-red-600', danger);
      el('askOk').classList.toggle('bg-[#1E1E1E]', !danger);
      el('askAlt').textContent = alt;
      el('askAlt').classList.toggle('hidden', !alt);
      el('askInput').value = '';
      el('askInput').classList.toggle('hidden', !password);
      el('askError').classList.add('hidden');
      el('modalAsk').classList.remove('hidden');
      (password ? el('askInput') : el('askCancel')).focus();

      return new Promise(resolve => {
        const finish = (value) => {
          if (closeAsk !== finish) return;
          closeAsk = null;
          el('modalAsk').classList.add('hidden');
          el('askInput').value = '';
          if (previousFocus && previousFocus.focus) previousFocus.focus({ preventScroll: true });
          resolve(value);
        };
        closeAsk = finish;
        el('askOk').onclick = async () => {
          if (validate) {
            el('askOk').disabled = true;
            const error = await validate(el('askInput').value);
            if (closeAsk !== finish) return;
            el('askOk').disabled = false;
            if (error) {
              el('askError').textContent = error;
              el('askError').classList.remove('hidden');
              el('askInput').select();
              return;
            }
          }
          finish('ok');
        };
        el('askAlt').onclick = () => finish('alt');
        el('askCancel').onclick = () => finish(null);
        el('askInput').onkeydown = (e) => {
          if (e.key === 'Enter' && !e.isComposing && !el('askOk').disabled) el('askOk').click();
        };
      });
    }

    // ==================== 金鑰加密（PBKDF2 + AES-GCM） ====================
    const toBase64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
    const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

    async function deriveKey(passphrase, salt, iterations) {
      const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
    }

    async function encryptApiKey(apiKey, passphrase) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(apiKey));
      return { v: 1, iterations: PBKDF2_ITERATIONS, salt: toBase64(salt), iv: toBase64(iv), data: toBase64(data) };
    }

    // 密碼錯誤時 AES-GCM 驗證失敗，會丟出例外
    async function decryptApiKey(box, passphrase) {
      const key = await deriveKey(passphrase, fromBase64(box.salt), box.iterations);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(box.iv) }, key, fromBase64(box.data));
      return new TextDecoder().decode(plain);
    }

    const hasStoredKey = () => localStorage.getItem(STORAGE_KEYS.API_KEY_ENC) !== null;

    // 送出前：首次告知資料會傳給 Google，接著視需要解鎖金鑰
    async function prepareAi() {
      if (!hasStoredKey()) return 'offline';

      if (!localStorage.getItem(STORAGE_KEYS.AI_CONSENT)) {
        const answer = await ask({
          title: '這句話會傳送給 Google',
          body: 'AI 批改會把你的造句、目標單字與中文意思傳送到 Google Gemini。使用免費方案時，Google 可能會用這些內容改善產品。\n\n請勿輸入姓名、地址等個人或機密資料。',
          ok: '同意並繼續',
          alt: '這次只用離線檢查'
        });
        if (answer === 'alt') return 'offline';
        if (answer !== 'ok') return 'cancel';
        localStorage.setItem(STORAGE_KEYS.AI_CONSENT, getTodayDateString());
      }

      if (!state.apiKey) {
        const answer = await ask({
          title: '解鎖 AI 批改',
          body: '請輸入你設定的密碼。忘記密碼時，請到設定清除金鑰後重新貼上。',
          ok: '解鎖',
          alt: '這次只用離線檢查',
          password: true,
          validate: async (pass) => {
            if (!pass) return '請輸入密碼';
            try {
              state.apiKey = await decryptApiKey(readJson(STORAGE_KEYS.API_KEY_ENC), pass);
              return '';
            } catch (e) {
              return '密碼不正確，請再試一次';
            }
          }
        });
        updateApiIndicator();
        if (answer === 'alt') return 'offline';
        if (answer !== 'ok') return 'cancel';
      }
      return 'ai';
    }

    // ==================== 備份提醒 ====================
    function getBackupInfo() {
      const info = readJson(STORAGE_KEYS.BACKUP);
      if (info && typeof info.since === 'number') return info;
      return { since: Date.now(), changes: 0, snoozeUntil: 0 };
    }

    function saveBackupInfo(info) {
      try {
        localStorage.setItem(STORAGE_KEYS.BACKUP, JSON.stringify(info));
      } catch (e) {}
      renderBackupReminder();
    }

    function markBackedUp() {
      saveBackupInfo({ since: Date.now(), changes: 0, snoozeUntil: 0 });
    }

    // 累積 10 次變更，或有變更且超過 14 天未備份時提醒
    function renderBackupReminder() {
      const info = getBackupInfo();
      const due = info.changes >= 10 || (info.changes > 0 && Date.now() - info.since > 14 * DAY_MS);
      document.getElementById('backupReminder').classList.toggle('hidden', !due || Date.now() < (info.snoozeUntil || 0));
      document.getElementById('backupReminderText').textContent = `有 ${info.changes} 項變更尚未備份。單字只存在這台裝置，建議匯出一份。`;
    }

    // ==================== 資料檢查 ====================
    // 只保留已知欄位，並限制型別與長度
    function sanitizeWords(list) {
      const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
      const ids = new Set();
      const words = [];
      list.forEach((w, i) => {
        if (!w || typeof w !== 'object' || !text(w.word, 200).trim()) return;
        let id = typeof w.id === 'string' && /^[\w-]{1,64}$/.test(w.id) && !ids.has(w.id) ? w.id : `w-${Date.now()}-${i}`;
        while (ids.has(id)) id += 'x';
        ids.add(id);
        words.push({
          id,
          word: text(w.word, 200).trim(),
          pos: text(w.pos, 20),
          meaning: text(w.meaning, 1000),
          note: text(w.note, 2000),
          createdAt: Number.isFinite(w.createdAt) ? w.createdAt : Date.now(),
          sentences: (Array.isArray(w.sentences) ? w.sentences : [])
            .filter(s => s && typeof s === 'object' && text(s.corrected, 4000))
            .slice(0, 1000)
            .map(s => ({
              original: text(s.original, 4000),
              corrected: text(s.corrected, 4000),
              feedback: text(s.feedback, 4000),
              date: text(s.date, 40)
            }))
        });
      });
      return words;
    }

    // 取得今天日期字串 (YYYY-MM-DD)
    function getTodayDateString() {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    // iOS 英文發音朗讀
    function speakEnglish(text) {
      if (!text) return;
      if (!('speechSynthesis' in window)) {
        showToast('此瀏覽器不支援語音朗讀');
        return;
      }
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'en-US';
      utterance.rate = 0.92;
      window.speechSynthesis.speak(utterance);
    }

    // 從 localStorage 載入資料
    function loadAppState() {
      const rawWords = localStorage.getItem(STORAGE_KEYS.WORDS);
      if (rawWords) {
        const stored = readJson(STORAGE_KEYS.WORDS);
        if (Array.isArray(stored)) {
          state.words = sanitizeWords(stored);
        } else {
          // 資料損壞：保留原始內容，避免被覆寫
          try { localStorage.setItem(STORAGE_KEYS.DAMAGED, rawWords); } catch (e) {}
          state.words = [...INITIAL_WORDS];
        }
      } else {
        state.words = [...INITIAL_WORDS];
        saveWordsToStorage(false);
      }
      if (!readJson(STORAGE_KEYS.BACKUP)) {
        saveBackupInfo({ since: Date.now(), changes: rawWords ? 1 : 0, snoozeUntil: 0 });
      }
      renderBackupReminder();

      // 舊版以明文儲存的金鑰：請使用者設定密碼後加密
      const legacyKey = localStorage.getItem(STORAGE_KEYS.API_KEY);
      if (legacyKey && !hasStoredKey()) {
        document.getElementById('geminiApiKeyInput').value = legacyKey;
        document.getElementById('modalSettings').classList.remove('hidden');
        showToast('請設定密碼，將金鑰加密保存');
      } else {
        localStorage.removeItem(STORAGE_KEYS.API_KEY);
      }
      updateApiIndicator();

      // 決定今日單字
      initDailyWord(false);
    }

    // 儲存單字庫到本機
    function saveWordsToStorage(countAsChange = true) {
      try {
        localStorage.setItem(STORAGE_KEYS.WORDS, JSON.stringify(state.words));
      } catch (e) {
        showToast('本機儲存空間已滿，請先匯出備份');
      }
      updateWordCountBadge();
      if (countAsChange) {
        const info = getBackupInfo();
        saveBackupInfo({ ...info, changes: info.changes + 1 });
      }
    }

    function updateWordCountBadge() {
      document.getElementById('wordCountBadge').textContent = `已存 ${state.words.length} 字`;
    }

    function updateApiIndicator() {
      const dot = document.getElementById('apiStatusDot');
      const tag = document.getElementById('aiModeTag');
      const stored = hasStoredKey();
      document.getElementById('btnClearKey').classList.toggle('hidden', !stored);
      document.getElementById('keyStatus').textContent = stored ? '✓ 已有加密保存的金鑰。重新貼上可取代。' : '目前沒有保存的金鑰。';
      if (stored) {
        dot.className = 'absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-emerald-500';
        tag.textContent = state.apiKey ? 'Gemini AI 批改已啟用' : 'Gemini AI 已鎖定';
        tag.className = 'text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-[#1E1E1E] text-white';
      } else {
        dot.className = 'absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-amber-500 animate-pulse-dot';
        tag.textContent = '離線基礎檢查（點右上設定 AI）';
        tag.className = 'text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-[#EFEFEF] text-[#555]';
      }
    }

    // ==================== 區域三：每日一字邏輯 ====================
    function initDailyWord(forceNewRandom = false) {
      document.getElementById('todayDateLabel').textContent = getTodayDateString();

      if (state.words.length === 0) {
        state.dailyWordId = null;
        renderDailyCard();
        return;
      }

      const today = getTodayDateString();
      let savedDaily = null;
      try {
        savedDaily = JSON.parse(localStorage.getItem(STORAGE_KEYS.DAILY) || 'null');
      } catch (e) {}

      // 若今天已經抽過且該單字仍存在，且不是手動按「換一字」，就維持同一字
      if (!forceNewRandom && savedDaily && savedDaily.date === today) {
        const exists = state.words.some(w => w.id === savedDaily.wordId);
        if (exists) {
          state.dailyWordId = savedDaily.wordId;
          if (!state.selectedWordId) state.selectedWordId = savedDaily.wordId;
          renderDailyCard();
          return;
        }
      }

      // 從單字庫中隨機挑選（盡量避開剛剛同一個字）
      let pool = state.words;
      if (pool.length > 1 && state.dailyWordId) {
        pool = pool.filter(w => w.id !== state.dailyWordId);
      }
      const picked = pool[Math.floor(Math.random() * pool.length)];
      state.dailyWordId = picked.id;
      if (!state.selectedWordId || forceNewRandom) {
        state.selectedWordId = picked.id;
      }

      try {
        localStorage.setItem(STORAGE_KEYS.DAILY, JSON.stringify({ date: today, wordId: picked.id }));
      } catch (e) {}

      renderDailyCard();
    }

    function renderDailyCard() {
      const wordObj = state.words.find(w => w.id === state.dailyWordId);
      const wordEl = document.getElementById('dailyWordText');
      const posEl = document.getElementById('dailyPosLabel');
      const btnSpan = document.getElementById('btnDailyWordSpan');
      const revealBtn = document.getElementById('btnRevealMeaning');
      const revealedBox = document.getElementById('dailyMeaningRevealed');

      // 每次重新渲染先隱藏中文解釋（達到測驗效果）
      revealBtn.classList.remove('hidden');
      revealedBox.classList.add('hidden');

      if (!wordObj) {
        wordEl.textContent = '尚無單字';
        posEl.textContent = '請先至「單字庫」新增英文單字';
        btnSpan.textContent = '...';
        return;
      }

      wordEl.textContent = wordObj.word;
      posEl.textContent = wordObj.pos ? `詞性：${wordObj.pos}` : '點擊右側喇叭可聽發音';
      btnSpan.textContent = wordObj.word;
      document.getElementById('dailyMeaningText').textContent = wordObj.meaning || '（尚未填寫中文意思）';
      document.getElementById('dailyNoteText').textContent = wordObj.note || '';
    }

    // ==================== 區域二：造句選擇器與 AI 智慧批改 ====================
    function renderTargetWordSelector() {
      const select = document.getElementById('targetWordSelect');
      select.innerHTML = '';

      if (state.words.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '請先新增單字...';
        select.appendChild(opt);
        document.getElementById('targetWordHint').textContent = '';
        return;
      }

      state.words.forEach(w => {
        const opt = document.createElement('option');
        opt.value = w.id;
        opt.textContent = `${w.word}${w.meaning ? ` — ${w.meaning}` : ''}`;
        if (w.id === state.selectedWordId) opt.selected = true;
        select.appendChild(opt);
      });

      if (!state.selectedWordId && state.words.length > 0) {
        state.selectedWordId = state.words[0].id;
      }
      updateTargetWordHint();
    }

    function updateTargetWordHint() {
      const w = state.words.find(item => item.id === state.selectedWordId);
      const hintEl = document.getElementById('targetWordHint');
      if (!w) {
        hintEl.textContent = '';
        return;
      }
      const parts = [];
      if (w.pos) parts.push(`[${w.pos}]`);
      if (w.meaning) parts.push(w.meaning);
      if (w.note) parts.push(`｜筆記：${w.note}`);
      hintEl.textContent = parts.length > 0 ? parts.join(' ') : '提示：試著用這個單字造一個完整的生活情境句吧！';
    }

    // 呼叫 Gemini API 進行專業英文造句批改（含指數退避重試）
    async function evaluateSentenceWithGemini(targetWord, userSentence, apiKey) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

      const systemPrompt = `你是一位親切、專業的台灣英文家教老師。請針對學生使用指定英文單字所寫的造句進行批改。
請嚴格以 JSON 格式回覆（不要加 markdown 標記），包含以下四個欄位：
- "rating": 字串，簡短評級（例如："非常自然道地"、"文法正確，可更精煉"、"發現文法小錯誤"、"未正確使用目標單字"）
- "evaluation": 字串，用繁體中文給予一句溫暖且明確的整體評價。
- "corrected": 字串，修正後最自然、道地的英文句子（若原句已完美，請保留原句或提供一個更道地的母語者說法）。
- "explanation": 字串，用繁體中文條列說明修改的地方、文法觀念，以及目標單字在此語境下的細微語氣。`;

      const userQuery = `目標單字/片語：${targetWord.word} ${targetWord.meaning ? `(${targetWord.meaning})` : ''}
學生的英文造句：${userSentence}`;

      const payload = {
        contents: [{ parts: [{ text: userQuery }] }],
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              rating: { type: "STRING" },
              evaluation: { type: "STRING" },
              corrected: { type: "STRING" },
              explanation: { type: "STRING" }
            },
            required: ["rating", "evaluation", "corrected", "explanation"]
          }
        }
      };

      const delays = [1000, 2000, 4000];
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(payload)
          });

          if (!response.ok) {
            if ([400, 401, 403].includes(response.status)) {
              throw new Error('API_KEY_INVALID');
            }
            throw new Error(`HTTP_${response.status}`);
          }

          const data = await response.json();
          const rawText = (data?.candidates?.[0]?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
          if (!rawText) throw new Error('EMPTY_RESPONSE');
          return JSON.parse(rawText);
        } catch (err) {
          if (err.message === 'API_KEY_INVALID' || attempt === delays.length) {
            throw err;
          }
          await new Promise(r => setTimeout(r, delays[attempt]));
        }
      }
    }

    // 離線基礎檢查（當使用者尚未設定 API Key 時的備援功能）
    function evaluateSentenceOffline(targetWord, userSentence) {
      const cleanSentence = userSentence.trim();
      const issues = [];
      let corrected = cleanSentence;

      // 1. 檢查句首大寫
      if (corrected.length > 0 && /^[a-z]/.test(corrected)) {
        issues.push('• 英文句子的第一個字母建議大寫。');
        corrected = corrected.charAt(0).toUpperCase() + corrected.slice(1);
      }

      // 2. 檢查句尾標點符號
      if (corrected.length > 0 && !/[.!?]$/.test(corrected)) {
        issues.push('• 句尾記得加上標點符號（例如句號 . 或問號 ?）。');
        corrected = corrected + '.';
      }

      // 3. 檢查是否有包含目標單字（比對詞根前幾個字母以容許時態變化）
      const mainToken = targetWord.word.toLowerCase().split(/\s+/)[0].replace(/[^a-z]/g, '');
      const stem = mainToken.length > 4 ? mainToken.slice(0, -1) : mainToken;
      const containsWord = stem && cleanSentence.toLowerCase().includes(stem);

      if (!containsWord) {
        issues.push(`• 句子中似乎沒有看到目標單字「${targetWord.word}」，請確認拼字或時態變化。`);
      }

      // 4. 常見單獨小寫 i 檢查
      if (/\bi\b/.test(corrected)) {
        issues.push('• 第一人稱代名詞「I」在任何位置都必須大寫。');
        corrected = corrected.replace(/\bi\b/g, 'I');
      }

      const rating = issues.length === 0 ? '基礎格式正確' : '發現幾處格式提醒';
      const evaluation = issues.length === 0
        ? `句子有包含目標單字「${targetWord.word}」，且大小寫與標點符號格式正確！`
        : `已完成離線基礎格式檢查，建議參考下方微調：`;

      const explanation = issues.length > 0
        ? issues.join('\n') + '\n\n💡 提示：點擊右上角「設定齒輪」填入免費 Gemini API Key，即可解鎖深度文法與母語語氣批改！'
        : '💡 提示：若需要更深入的文法時態與語意自然度分析，可於右上角設定填入免費 Gemini API Key。';

      return {
        rating,
        evaluation,
        corrected,
        explanation,
        isOffline: true
      };
    }

    // 執行造句批改流程
    async function handleCheckSentence() {
      const targetWord = state.words.find(w => w.id === state.selectedWordId);
      if (!targetWord) {
        showToast('請先選擇或新增一個英文單字');
        return;
      }

      const sentence = document.getElementById('sentenceInput').value.trim();
      if (!sentence) {
        showToast('請先輸入你的英文造句喔！');
        return;
      }

      const mode = await prepareAi();
      if (mode === 'cancel') return;

      const btn = document.getElementById('btnCheckSentence');
      const btnText = document.getElementById('btnCheckText');
      btn.disabled = true;
      btn.classList.add('opacity-70');
      btnText.textContent = mode === 'ai' ? 'AI 老師正在批改中...' : '正在檢查句子...';

      try {
        let result;
        if (mode === 'ai') {
          const answer = await evaluateSentenceWithGemini(targetWord, sentence, state.apiKey);
          const text = v => String(v ?? '').slice(0, 4000);
          result = {
            rating: text(answer.rating),
            evaluation: text(answer.evaluation),
            corrected: text(answer.corrected) || sentence,
            explanation: text(answer.explanation),
            isOffline: false
          };
        } else {
          result = evaluateSentenceOffline(targetWord, sentence);
        }

        state.lastCorrection = {
          wordId: targetWord.id,
          original: sentence,
          corrected: result.corrected,
          feedback: result.evaluation,
          date: getTodayDateString()
        };

        // 渲染批改卡片
        document.getElementById('scoreBadge').textContent = result.rating;
        document.getElementById('correctionSourceLabel').textContent = result.isOffline ? '離線基礎模式' : 'Gemini AI 批改';
        document.getElementById('resEvaluation').textContent = result.evaluation;
        document.getElementById('resCorrectedSentence').textContent = result.corrected;
        document.getElementById('resExplanation').textContent = result.explanation;

        const card = document.getElementById('correctionResultCard');
        card.classList.remove('hidden');
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (err) {
        if (err.message === 'API_KEY_INVALID') {
          showToast('API Key 無效或已過期，已自動切換為離線檢查');
        } else if (err.message === 'HTTP_429') {
          showToast('AI 使用額度已達上限，已切換為離線檢查');
        } else if (/^HTTP_/.test(err.message)) {
          showToast('AI 服務暫時無法使用，已切換為離線檢查');
        } else {
          showToast('網路連線異常，已自動切換為離線檢查');
        }
        const fallback = evaluateSentenceOffline(targetWord, sentence);
        state.lastCorrection = {
          wordId: targetWord.id,
          original: sentence,
          corrected: fallback.corrected,
          feedback: fallback.evaluation,
          date: getTodayDateString()
        };
        document.getElementById('scoreBadge').textContent = fallback.rating;
        document.getElementById('correctionSourceLabel').textContent = '離線備援模式';
        document.getElementById('resEvaluation').textContent = fallback.evaluation;
        document.getElementById('resCorrectedSentence').textContent = fallback.corrected;
        document.getElementById('resExplanation').textContent = fallback.explanation;
        document.getElementById('correctionResultCard').classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.classList.remove('opacity-70');
        btnText.textContent = 'AI 智慧批改造句';
      }
    }

    // ==================== 區域一：單字庫清單渲染與操作 ====================
    function renderVocabList() {
      const container = document.getElementById('vocabListContainer');
      const query = state.searchQuery.toLowerCase().trim();

      const filtered = state.words.filter(w => {
        if (!query) return true;
        return (
          w.word.toLowerCase().includes(query) ||
          (w.meaning && w.meaning.toLowerCase().includes(query)) ||
          (w.note && w.note.toLowerCase().includes(query))
        );
      });

      container.innerHTML = '';
      if (filtered.length === 0) {
        container.innerHTML = `
          <div class="bg-[#EFEFEF] rounded-2xl p-8 text-center">
            <p class="text-[13px] text-[#666]">找不到符合的單字，試著在上方新增一個吧！</p>
          </div>
        `;
        return;
      }

      filtered.forEach(item => {
        const card = document.createElement('div');
        card.className = 'bg-white rounded-2xl p-4 border border-black/10 shadow-xs space-y-2.5';

        const sentencesHtml = (item.sentences && item.sentences.length > 0)
          ? `
            <div class="pt-2 border-t border-black/5 space-y-1.5">
              <p class="text-[11px] font-semibold text-[#888]">已儲存造句 (${item.sentences.length})</p>
              ${item.sentences.map(s => `
                <div class="bg-[#FAFAFA] rounded-xl p-2.5 text-[12px] space-y-0.5 border border-black/5">
                  <p class="font-medium text-[#1E1E1E]">${escapeHtml(s.corrected)}</p>
                  ${s.original !== s.corrected ? `<p class="text-[11px] text-[#888] line-through">${escapeHtml(s.original)}</p>` : ''}
                </div>
              `).join('')}
            </div>
          `
          : '';

        card.innerHTML = `
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 flex-wrap">
                <h3 class="text-[17px] font-bold text-[#1E1E1E] break-words">${escapeHtml(item.word)}</h3>
                ${item.pos ? `<span class="px-2 py-0.5 rounded-md bg-[#EFEFEF] text-[11px] font-medium text-[#555]">${escapeHtml(item.pos)}</span>` : ''}
                <button class="speak-item-btn p-1 rounded-full hover:bg-[#EFEFEF] active:scale-90 transition" aria-label="朗讀單字">
                  <svg class="w-4 h-4 text-[#1E1E1E]" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
                  </svg>
                </button>
              </div>
              <p class="text-[14px] text-[#333] mt-0.5">${escapeHtml(item.meaning || '（未填寫中文解釋）')}</p>
              ${item.note ? `<p class="text-[12px] text-[#777] mt-1">📝 ${escapeHtml(item.note)}</p>` : ''}
            </div>

            <div class="flex items-center gap-1.5 shrink-0">
              <button class="practice-item-btn px-3 py-1.5 rounded-full bg-[#1E1E1E] text-white text-[11px] font-semibold active:scale-95 transition">
                去造句
              </button>
              <button class="delete-item-btn p-1.5 rounded-full text-[#999] hover:text-red-600 hover:bg-red-50 transition" aria-label="刪除單字">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </div>
          </div>
          ${sentencesHtml}
        `;

        card.querySelector('.speak-item-btn').addEventListener('click', () => speakEnglish(item.word));
        card.querySelector('.practice-item-btn').addEventListener('click', () => {
          state.selectedWordId = item.id;
          renderTargetWordSelector();
          document.getElementById('sentenceInput').value = '';
          document.getElementById('correctionResultCard').classList.add('hidden');
          switchTab('viewPractice');
          showToast(`已帶入單字「${item.word}」`);
        });
        card.querySelector('.delete-item-btn').addEventListener('click', async () => {
          const count = item.sentences.length;
          const answer = await ask({
            title: `刪除「${item.word}」？`,
            body: count ? `這個單字與 ${count} 句已儲存的造句會一併刪除，無法復原。` : '刪除後無法復原。',
            ok: '刪除',
            danger: true
          });
          if (answer !== 'ok') return;
          state.words = state.words.filter(w => w.id !== item.id);
          saveWordsToStorage();
          if (state.dailyWordId === item.id) initDailyWord(true);
          if (state.selectedWordId === item.id) {
            state.selectedWordId = state.words[0]?.id || null;
          }
          renderVocabList();
          renderTargetWordSelector();
          showToast(`已刪除「${item.word}」`);
        });

        container.appendChild(card);
      });
    }

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    // 切換底部導覽分頁
    function switchTab(tabId) {
      ['viewPractice', 'viewVocab'].forEach(id => {
        document.getElementById(id).classList.toggle('hidden', id !== tabId);
      });
      document.querySelectorAll('.nav-btn').forEach(btn => {
        const active = btn.dataset.tab === tabId;
        btn.classList.toggle('text-[#1E1E1E]', active);
        btn.classList.toggle('text-[#888]', !active);
      });
      if (tabId === 'viewVocab') renderVocabList();
      if (tabId === 'viewPractice') renderTargetWordSelector();
    }

    // 綁定所有事件
    function bindEvents() {
      // 底部導覽
      document.querySelectorAll('.nav-btn').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
      });

      // 每日一字操作
      document.getElementById('btnShuffleDaily').addEventListener('click', () => {
        initDailyWord(true);
        showToast('已為你隨機抽取新單字！');
      });

      document.getElementById('btnSpeakDaily').addEventListener('click', () => {
        const w = state.words.find(item => item.id === state.dailyWordId);
        if (w) speakEnglish(w.word);
      });

      document.getElementById('btnRevealMeaning').addEventListener('click', () => {
        document.getElementById('btnRevealMeaning').classList.add('hidden');
        document.getElementById('dailyMeaningRevealed').classList.remove('hidden');
      });

      document.getElementById('btnUseDailyForSentence').addEventListener('click', () => {
        if (!state.dailyWordId) return;
        state.selectedWordId = state.dailyWordId;
        renderTargetWordSelector();
        document.getElementById('correctionResultCard').classList.add('hidden');
        const input = document.getElementById('sentenceInput');
        input.value = '';
        input.focus();
        showToast('已切換為今日單字，開始造句吧！');
      });

      // 造句練習操作
      document.getElementById('targetWordSelect').addEventListener('change', (e) => {
        state.selectedWordId = e.target.value;
        updateTargetWordHint();
        document.getElementById('correctionResultCard').classList.add('hidden');
      });

      document.getElementById('btnSpeakTarget').addEventListener('click', () => {
        const w = state.words.find(item => item.id === state.selectedWordId);
        if (w) speakEnglish(w.word);
      });

      document.getElementById('btnClearSentence').addEventListener('click', () => {
        document.getElementById('sentenceInput').value = '';
        document.getElementById('correctionResultCard').classList.add('hidden');
      });

      document.getElementById('btnCheckSentence').addEventListener('click', handleCheckSentence);

      document.getElementById('btnSpeakCorrected').addEventListener('click', () => {
        const txt = document.getElementById('resCorrectedSentence').textContent;
        speakEnglish(txt);
      });

      // 將批改後的造句存入單字筆記
      document.getElementById('btnSaveSentenceToWord').addEventListener('click', () => {
        if (!state.lastCorrection) return;
        const wordObj = state.words.find(w => w.id === state.lastCorrection.wordId);
        if (!wordObj) return;

        if (!wordObj.sentences) wordObj.sentences = [];
        wordObj.sentences.unshift({
          original: state.lastCorrection.original,
          corrected: state.lastCorrection.corrected,
          feedback: state.lastCorrection.feedback,
          date: state.lastCorrection.date
        });
        saveWordsToStorage();
        showToast(`已將造句存入「${wordObj.word}」的單字紀錄！`);
      });

      // 新增單字到資料庫
      document.getElementById('btnAddWord').addEventListener('click', () => {
        const wordInput = document.getElementById('newWordInput');
        const posInput = document.getElementById('newPosInput');
        const meaningInput = document.getElementById('newMeaningInput');
        const noteInput = document.getElementById('newNoteInput');

        const wordVal = wordInput.value.trim();
        if (!wordVal) {
          showToast('請先輸入英文單字喔！');
          wordInput.focus();
          return;
        }

        // 檢查是否重複
        const duplicate = state.words.find(w => w.word.toLowerCase() === wordVal.toLowerCase());
        if (duplicate) {
          showToast(`「${wordVal}」已經在你的單字庫裡了！`);
          return;
        }

        const newObj = {
          id: 'w-' + Date.now(),
          word: wordVal,
          pos: posInput.value,
          meaning: meaningInput.value.trim(),
          note: noteInput.value.trim(),
          createdAt: Date.now(),
          sentences: []
        };

        state.words.unshift(newObj);
        state.selectedWordId = newObj.id;
        saveWordsToStorage();

        // 若原本字庫為空，同步初始化每日一字
        if (!state.dailyWordId) initDailyWord(false);

        wordInput.value = '';
        posInput.value = '';
        meaningInput.value = '';
        noteInput.value = '';

        renderVocabList();
        renderTargetWordSelector();
        showToast(`已儲存單字「${newObj.word}」！`);
      });

      // 搜尋單字庫
      document.getElementById('searchVocabInput').addEventListener('input', (e) => {
        state.searchQuery = e.target.value;
        renderVocabList();
      });

      // 彈窗開關
      const toggleModal = (id, show) => document.getElementById(id).classList.toggle('hidden', !show);

      document.getElementById('btnOpenSettings').addEventListener('click', () => toggleModal('modalSettings', true));
      document.getElementById('closeSettings').addEventListener('click', () => toggleModal('modalSettings', false));

      document.getElementById('btnOpenInstall').addEventListener('click', () => toggleModal('modalInstall', true));
      document.getElementById('closeInstall').addEventListener('click', () => toggleModal('modalInstall', false));
      document.getElementById('closeInstallBtn').addEventListener('click', () => toggleModal('modalInstall', false));

      // 儲存 Gemini API Key
      document.getElementById('btnSaveApiKey').addEventListener('click', async () => {
        const keyInput = document.getElementById('geminiApiKeyInput');
        const passInput = document.getElementById('newPassInput');
        const button = document.getElementById('btnSaveApiKey');
        const keyVal = keyInput.value.trim();
        if (!/^[\x21-\x7e]{20,300}$/.test(keyVal)) {
          showToast('請貼上完整的 API 金鑰');
          return;
        }
        if (passInput.value.length < MIN_PASS_LENGTH) {
          showToast(`密碼至少需要 ${MIN_PASS_LENGTH} 個字元`);
          passInput.focus();
          return;
        }
        if (!window.crypto || !crypto.subtle) {
          showToast('需要 HTTPS 才能加密保存金鑰');
          return;
        }
        button.disabled = true;
        try {
          const box = await encryptApiKey(keyVal, passInput.value);
          localStorage.setItem(STORAGE_KEYS.API_KEY_ENC, JSON.stringify(box));
          localStorage.removeItem(STORAGE_KEYS.API_KEY);
          state.apiKey = keyVal;
          keyInput.value = '';
          passInput.value = '';
          updateApiIndicator();
          toggleModal('modalSettings', false);
          showToast('金鑰已加密保存！');
        } catch (e) {
          showToast('無法保存金鑰，請再試一次');
        } finally {
          button.disabled = false;
        }
      });

      document.getElementById('btnClearKey').addEventListener('click', async () => {
        const answer = await ask({
          title: '清除金鑰？',
          body: '這台裝置會改用離線檢查。若懷疑金鑰外洩，也請到 Google AI Studio 將它刪除。',
          ok: '清除金鑰',
          danger: true
        });
        if (answer !== 'ok') return;
        [STORAGE_KEYS.API_KEY, STORAGE_KEYS.API_KEY_ENC, STORAGE_KEYS.AI_CONSENT].forEach(k => localStorage.removeItem(k));
        state.apiKey = '';
        document.getElementById('geminiApiKeyInput').value = '';
        document.getElementById('newPassInput').value = '';
        updateApiIndicator();
        showToast('已清除金鑰，目前為離線檢查模式');
      });

      // 備份：複製 JSON 到剪貼簿
      document.getElementById('btnExportJson').addEventListener('click', () => {
        const jsonStr = JSON.stringify(state.words, null, 2);
        const temp = document.createElement('textarea');
        temp.value = jsonStr;
        document.body.appendChild(temp);
        temp.select();
        try {
          if (!document.execCommand('copy')) throw new Error('COPY_FAILED');
          markBackedUp();
          showToast('已複製單字庫備份 JSON！可貼到備忘錄保存');
        } catch (e) {
          showToast('複製失敗，請手動選取');
        }
        document.body.removeChild(temp);
      });

      // 顯示還原輸入框
      document.getElementById('btnShowImportBox').addEventListener('click', () => {
        document.getElementById('importBoxArea').classList.toggle('hidden');
      });

      // 確認還原 JSON（貼上文字）
      document.getElementById('btnConfirmImport').addEventListener('click', () => {
        const raw = document.getElementById('importJsonText').value.trim();
        if (!raw) {
          showToast('請先貼上備份的 JSON 文字');
          return;
        }
        restoreFromJson(raw);
      });

      // 匯出備份檔：iPhone / iPad 用系統分享選單，Mac 直接下載
      const exportBackupFile = async () => {
        const name = `vocab-backup-${getTodayDateString()}.json`;
        const file = new File([JSON.stringify(state.words, null, 2)], name, { type: 'application/json' });
        if (navigator.maxTouchPoints > 0 && navigator.canShare && navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({ files: [file] });
            markBackedUp();
            return;
          } catch (e) {
            if (e.name === 'AbortError') return;
          }
        }
        const link = document.createElement('a');
        link.href = URL.createObjectURL(file);
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        markBackedUp();
      };
      document.getElementById('btnExportFile').addEventListener('click', exportBackupFile);
      document.getElementById('btnReminderExport').addEventListener('click', exportBackupFile);
      document.getElementById('btnReminderLater').addEventListener('click', () => {
        saveBackupInfo({ ...getBackupInfo(), snoozeUntil: Date.now() + 3 * DAY_MS });
      });

      // 復原上次還原前的資料（與目前資料互換）
      document.getElementById('btnUndoRestore').addEventListener('click', () => {
        const saved = readJson(STORAGE_KEYS.BEFORE_RESTORE);
        if (saved && Array.isArray(saved.words)) applyRestore(sanitizeWords(saved.words));
      });

      // 從備份檔還原
      const fileInput = document.getElementById('importFileInput');
      document.getElementById('btnImportFile').addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files[0];
        if (file && file.size > MAX_IMPORT_BYTES) {
          showToast('檔案過大（上限 5 MB）');
        } else if (file) {
          restoreFromJson(await file.text());
        }
        fileInput.value = '';
      });

      // 點背景或按 Esc 關閉彈窗
      document.getElementById('modalAsk').addEventListener('click', (e) => {
        if (e.target.id === 'modalAsk' && closeAsk) closeAsk(null);
      });
      ['modalSettings', 'modalInstall'].forEach(id => {
        document.getElementById(id).addEventListener('click', (e) => {
          if (e.target.id === id) toggleModal(id, false);
        });
      });
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (closeAsk) closeAsk(null);
        else ['modalSettings', 'modalInstall'].forEach(id => toggleModal(id, false));
      });

      // App 常駐背景時，隔天回到前景要更新每日一字
      let hiddenAt = 0;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          hiddenAt = Date.now();
        } else if (state.apiKey && hiddenAt && Date.now() - hiddenAt > AUTO_LOCK_MS) {
          // 離開超過 15 分鐘後重新鎖定金鑰
          state.apiKey = '';
          updateApiIndicator();
        }
        if (!document.hidden) renderBackupReminder();
        const shown = document.getElementById('todayDateLabel').textContent;
        if (!document.hidden && shown !== getTodayDateString()) initDailyWord(false);
      });
    }

    // 檢查備份內容並確認後還原（格式不符時不動原資料）
    async function restoreFromJson(raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {}
      if (raw.length > MAX_IMPORT_BYTES || (Array.isArray(parsed) && parsed.length > MAX_IMPORT_WORDS)) {
        showToast('備份內容過大，無法還原');
        return;
      }
      const words = Array.isArray(parsed) ? sanitizeWords(parsed) : [];
      if (words.length === 0) {
        showToast('找不到可還原的單字，請確認備份內容');
        return;
      }
      const skipped = parsed.length - words.length;
      const answer = await ask({
        title: `還原 ${words.length} 個單字？`,
        body: `目前的 ${state.words.length} 個單字會被取代。系統會自動保留一份目前的資料，可在設定中復原。${skipped ? `\n\n有 ${skipped} 筆格式不正確的資料會略過。` : ''}`,
        ok: '還原'
      });
      if (answer === 'ok') applyRestore(words);
    }

    function applyRestore(words) {
      // 先保留目前資料；若保留失敗就不進行還原
      try {
        localStorage.setItem(STORAGE_KEYS.BEFORE_RESTORE, JSON.stringify({ date: getTodayDateString(), words: state.words }));
      } catch (e) {
        showToast('空間不足，無法保留目前資料，已取消還原');
        return;
      }
      state.words = words;
      if (!words.some(w => w.id === state.selectedWordId)) state.selectedWordId = null;
      state.lastCorrection = null;
      document.getElementById('correctionResultCard').classList.add('hidden');
      saveWordsToStorage(false);
      markBackedUp();
      initDailyWord(false);
      renderVocabList();
      renderTargetWordSelector();
      renderUndoRestore();
      document.getElementById('importJsonText').value = '';
      document.getElementById('importBoxArea').classList.add('hidden');
      document.getElementById('modalSettings').classList.add('hidden');
      showToast(`成功還原 ${words.length} 個單字！`);
    }

    function renderUndoRestore() {
      const saved = readJson(STORAGE_KEYS.BEFORE_RESTORE);
      const button = document.getElementById('btnUndoRestore');
      const usable = saved && Array.isArray(saved.words) && saved.words.length > 0;
      button.classList.toggle('hidden', !usable);
      if (usable) button.textContent = `復原還原前的資料（${saved.words.length} 字，${saved.date}）`;
    }

    // 啟動程式
    window.addEventListener('DOMContentLoaded', () => {
      loadAppState();
      updateWordCountBadge();
      renderTargetWordSelector();
      renderVocabList();
      renderUndoRestore();
      bindEvents();

      // 離線使用與持久儲存
      if ('serviceWorker' in navigator && window.isSecureContext) {
        navigator.serviceWorker.register('sw.js').catch(() => {});
      }
      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(() => {});
      }
    });
