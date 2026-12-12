// Shared presentation only. All planning, scoring checks and matching run in the Hub.
(() => {
  'use strict';
  const dimensions = { recognition: '辨識', reading: '讀音', meaning: '詞義', production: '主動回想',
    collocation: '搭配', sentence: '造句', listening: '聽力' };
  const states = { known: '熟悉', unknown: '不熟', uncertain: '不確定', unmarked: '未標記',
    ambiguous: '有多個候選', not_matched: '教材庫未收錄' };
  const issues = {
    target_not_ready: '教材尚未通過練習條件', incompatible_dimension: '此項目不適合這種練習',
    target_out_of_scope: '教材超出所選範圍', empty_or_duplicate_prompt: '題幹空白或重複',
    recent_repeat: '近期已練過相同題幹', invalid_or_duplicate_choices: '選項重複或少於兩個',
    invalid_answer_key: '答案重複或不在選項中', multiple_answers: '有多個可接受答案，請確認題意',
    confirm_required_form_or_inflection: '請確認答案的指定句型或活用',
    missing_grading_evidence: '請補作答內容和批改信心', use_unscored: '有爭議或信心不足，請改為不計分',
    missing_partial_credit_rule: '部分給分需要明確規則', accepted_answer_marked_wrong: '可接受答案被判錯',
    choice_grade_conflict: '選項與批改結果矛盾',
  };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const map = (rows, render) => (rows || []).map(render).join('');
  const options = pairs => map(Object.entries(pairs), ([value, label]) =>
    `<option value="${esc(value)}">${esc(label)}</option>`);
  const button = (act, label, extra = '') => `<button type="button" data-act="${act}" ${extra}>${esc(label)}</button>`;
  const hint = text => `<p class="sc-hint">${esc(text)}</p>`;
  const jp = text => `<span lang="ja">${esc(text)}</span>`;
  const word = (title, reading) => `<h3 lang="ja">${reading && title !== reading
    ? `<ruby>${esc(title)}<rt>${esc(reading)}</rt></ruby>` : esc(title)}</h3>`;
  function example(ex) {
    // Only apply ruby when the supplied annotations preserve the original sentence.
    const annotated = ex.furigana || '';
    const parts = /\{([^{}|]+)\|([^{}|]+)\}/g;
    const ja = annotated && annotated.replace(parts, '$1') === ex.ja
      ? esc(annotated).replace(parts, '<ruby>$1<rt>$2</rt></ruby>') : esc(ex.ja);
    return `<blockquote><span lang="ja">${ja}</span>${hint(ex.zh_tw || ex.en)}</blockquote>`;
  }
  const attribution = data => data.credit ? `<details class="sc-credit"><summary>參考資料與授權</summary>
    ${hint(data.source)}${hint(data.credit)}</details>` : '';
  const lookup = (title, kind = 'vocab', label = '查用法') => button('lookup', label,
    `data-title="${esc(title)}" data-type="${kind}" class="sc-link"`);
  const sample = '雨にもかかわらず、窓を開けた。涼しい風が部屋に入ってきた。';
  const pages = { plan: '今日練習', read: '精讀', ref: '查用法', check: '驗題', stats: '紀錄' };

  function notes(ref) {
    return map(ref.usage_pairs, pair => `<div class="sc-pair">
      <div><small>自動詞</small>${jp(pair.intransitive)} ${pair.reading_vi ? jp('（' + pair.reading_vi + '）') : ''}</div>
      <div><small>他動詞</small>${jp(pair.transitive)}</div></div>`)
      + (ref.collocations?.length ? `<h4>常用搭配</h4>${jp(ref.collocations.join('　'))}` : '');
  }

  function reference(ref) {
    return notes(ref)
      + map(ref.verb_candidates, v => word(v.word, v.reading) + (v.example ? example({ ja: v.example }) : ''))
      + map(ref.candidates, g => word(g.pattern) + hint([g.level, g.supplemental_zh_tw || g.meaning].filter(Boolean).join('　'))
        + (g.formation ? `<h4>接續</h4>${jp(g.formation)}` : '') + map(g.examples, example)
        + (g.notes ? hint(g.notes) : ''))
      + map(ref.supplemental_examples, ex => hint('補充例句，尚待校對') + example(ex));
  }

  function lesson(slot) {
    const { item, dimension, dimension_history: history, reference_only: ref } = slot;
    const reasons = (item.planning_reasons || []).map(r => ({
      recent_evidence: r.attempt_wrong_count ? `近期答錯 ${r.attempt_wrong_count} 次` : '近期練習紀錄',
      srs_due: '複習到期', manual_label: states[item.manual_label],
    })[r.type]).filter(Boolean);
    const focus = { 'verb.transitivity': '自他動詞', 'particle.ga_wo_selection': 'が 和 を',
      'vocab.spelling': '拼寫', 'grammar.koto_ni_suru': 'ことにする' }[slot.skill] || dimensions[dimension];
    return `<div class="sc-row"><strong>${esc(item.jlpt_level)}　${item.kind === 'vocab' ? '單字' : '文法'} ／ ${esc(focus)}</strong>
        ${lookup(item.title, item.kind, '查完整用法')}</div>
      ${word(item.title, item.reading)}<p>${esc(item.meaning_tc)}</p>
      ${map(slot.examples, example)}${map(slot.example_notes, note => hint(note.text))}
      ${notes(ref)}
      <h4>為什麼練這一項</h4>
      ${hint([...reasons, history ? `這項能力答對 ${history.correct || 0} 次、部分正確 ${history.partial || 0} 次、答錯 ${history.wrong || 0} 次` : '這項能力還沒有計分紀錄'].join(' · '))}`;
  }

  function ability(counts) {
    return `<table><thead><tr><th>能力</th><th>答對</th><th>部分</th><th>答錯</th><th>跳過</th></tr></thead><tbody>${
      map(Object.entries({ ...dimensions, unclassified: '未分類' }), ([key, name]) => {
        const x = counts[key];
        return `<tr><th scope="row">${name}</th>${x ? map(['correct','partial','wrong','skipped'],
          field => '<td>' + esc(x[field] || 0) + '</td>') : '<td colspan="4">尚無紀錄</td>'}</tr>`;
      })}</tbody></table>${hint('只統計有效的計分題。沒有紀錄的項目，還不能判斷熟練度。')}`;
  }

  function listening(result) {
    return map(result.questions, ({ position, snapshot: s, response }) => {
      const x = s.explanation || {};
      return `<h4>第 ${esc(position)} 題　作答 ${esc(response?.answer?.chosen ?? '—')} ／ 正解 ${esc(s.correctOption ?? '—')}</h4>
        ${example({ ja: s.transcript || '無逐字稿', zh_tw: x.translation })}<p>${esc(x.summary)}</p>
        ${hint(x.evidence)}${s.transcript && s.transcript.length <= 4000 ?
          button('passage', '帶入精讀', `data-index="${esc(position)}"`) : ''}`;
    }) || hint('沒有可顯示的題目。');
  }

  window.createStudyCoach = function createStudyCoach(root, call) {
    const $ = selector => root.querySelector(selector);
    const area = key => $('[data-area="' + key + '"]');
    const output = key => $('[data-result="' + key + '"]');
    const field = (key, name) => area(key).querySelector('[name="' + name + '"]');
    let active = 'plan', plan, selected = 0, reading, sessions, session, scope;
    const pending = new Map();
    const levels = { N3_N2_BRIDGE: 'N3 → N2', N4_N3_BRIDGE: 'N4 → N3', N5_N4_BRIDGE: 'N5 → N4',
      N2_N1_BRIDGE: 'N2 → N1', N5: 'N5', N4: 'N4', N3: 'N3', N2: 'N2', N1: 'N1' };
    root.innerHTML = `
      <nav aria-label="學習桌功能">${map(Object.entries(pages), ([key, label]) =>
        button('switch', label, 'data-view="' + key + '"'))}</nav>
      <section data-area="plan">
        <form class="sc-row">
          <select aria-label="練習範圍" name="requestedLevel">${options(levels)}</select>
          <select aria-label="教材種類" name="kind">${options({ '': '單字與文法', vocab: '單字', grammar: '文法' })}</select>
          <select aria-label="能力" name="focus">${options({ '': '綜合能力', ...dimensions })}</select>
          <select aria-label="數量" name="count">${options({ 3: '3 項', 5: '5 項', 10: '10 項', 20: '20 項' })}</select>
          <button class="sc-primary">安排練習</button>
        </form>
        <div data-result="plan"></div>
      </section>
      <section data-area="read" hidden>
        <form>
          <div class="sc-row"><label for="sc-passage">日文文章或遊戲台詞</label>
            ${button('sample', '帶入範例', 'class="sc-link"')}</div>
          <textarea id="sc-passage" name="text" lang="ja" rows="3" required maxlength="4000" placeholder="ここに日本語を貼り付けてください。"></textarea>
          <div class="sc-row"><button class="sc-primary">分析句子</button>
            ${hint('最多 4,000 字。分析不會寫入教材或更改熟悉度。')}</div>
        </form>
        <div data-result="read"></div>
      </section>
      <section data-area="ref" hidden>
        <form class="sc-row">
          <select name="kind" aria-label="查詢種類">${options({ vocab: '單字', grammar: '文法' })}</select>
          <input name="title" lang="ja" aria-label="單字原形或文法" required maxlength="128" placeholder="単語・文法">
          <button class="sc-primary">查用法</button>
        </form>
        <div class="sc-row">${hint('試試看')}${lookup('開ける','vocab','開ける')}${lookup('窓','vocab','窓')}${lookup('にもかかわらず','grammar','にもかかわらず')}</div>
        <div data-result="ref"></div>
      </section>
      <section data-area="check" hidden>
        <h2>檢查 GPT 的題目</h2>
        ${hint('從本次練習選一項。只檢查結構和批改依據，語意、多解和自然度仍須另外確認。')}
        <form>
          <label>練習目標<select name="slot" required></select></label>
          <label>題幹<textarea name="prompt" rows="2" required maxlength="2000"></textarea></label>
          <div class="sc-columns">
            <label>可接受的答案，每行一個<textarea name="acceptedAnswers" rows="2" required placeholder="請填答案文字"></textarea></label>
            <label>選項，每行一個（選填）<textarea name="choices" rows="2"></textarea></label>
          </div>
          <label>給分規則<input name="rubric" required maxlength="500"></label>
          <details><summary>一併核對批改（選填）</summary>
            <div class="sc-columns">
              <label>我的作答<input name="learnerAnswer" maxlength="2000"></label>
              <label>批改結果<select name="result">${options({'':'僅驗題',correct:'答對',partial:'部分正確',wrong:'答錯',unscored:'不計分'})}</select></label>
              <label>批改信心<select name="confidence">${options({'':'未提供',high:'高',medium:'中',low:'低',disputed:'有爭議'})}</select></label>
              <label>部分給分規則<input name="partialCredit" maxlength="500"></label>
            </div>
          </details>
          <button class="sc-primary">檢查這一題</button>
        </form>
        <div data-result="check"></div>
      </section>
      <section data-area="stats" hidden>
        <div class="sc-row"><h2>分項能力</h2>${button('reload', '更新紀錄')}</div>
        <div data-result="stats"></div>
        <h2>最近的聽力練習</h2>
        <div data-result="sessions"></div><div data-result="session"></div>
      </section>`;
    root.querySelectorAll('[data-result]').forEach(el => el.setAttribute('aria-live', 'polite'));
    field('plan', 'count').value = '5';

    function clear(key) {
      pending.delete(key);
      output(key).replaceChildren();
      output(key).removeAttribute('aria-busy');
    }
    async function request(key, action, params, render) {
      const id = Symbol();
      const panel = output(key);
      pending.set(key, id);
      panel.setAttribute('aria-busy', 'true');
      panel.innerHTML = hint('讀取中…');
      try {
        const response = await call(action, params);
        if (pending.get(key) === id) render(response.result ?? response);
      } catch (error) {
        if (pending.get(key) !== id) return;
        const code = /^[A-Z_]{3,64}$/.test(error.code) ? '（' + error.code + '）' : '';
        panel.innerHTML = hint('讀取失敗' + code + '。請確認連線與輸入內容後重試。')
          + button('retry', '重試', 'data-key="' + key + '"');
      } finally {
        if (pending.get(key) === id) {
          pending.delete(key);
          panel.removeAttribute('aria-busy');
        }
      }
    }

    function showReference(type, title) {
      open('ref');
      field('ref', 'kind').value = type;
      field('ref', 'title').value = title;
      area('ref').querySelector('form').requestSubmit();
      field('ref', 'title').focus();
    }

    function open(key) {
      active = key;
      root.querySelectorAll('[data-view]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.view === key)));
      root.querySelectorAll('[data-area]').forEach(el => { el.hidden = el.dataset.area !== key; });
      if (key === 'plan' && !output(key).hasChildNodes()) arrange();
      if (key === 'stats' && !output(key).hasChildNodes()) stats();
    }

    function targets() {
      const select = field('check', 'slot');
      const oldId = select.selectedOptions[0]?.dataset.id;
      const list = plan?.slots || [];
      select.innerHTML = '<option value="">請選擇練習目標</option>' + map(list, (s, i) =>
        `<option value="${i}" data-id="${esc(s.item.item_id)}">${esc(s.item.title)} ／ ${dimensions[s.dimension]}</option>`);
      const next = list.findIndex(s => s.item.item_id === oldId);
      if (next >= 0) select.value = String(next);
      else if (!field('check', 'prompt').value && list.length) select.value = String(selected);
      area('check').querySelector('button.sc-primary').disabled = !list.length;
      clear('check');
      if (!list.length) output('check').innerHTML = hint('請先在「今日練習」安排練習。');
    }

    function choose(index) {
      selected = index;
      output('plan').querySelectorAll('[data-act="choose"]').forEach(el =>
        el.setAttribute('aria-pressed', String(Number(el.dataset.index) === index)));
      const detail = $('.sc-lesson');
      detail.innerHTML = lesson(plan.slots[index]);
      if (!field('check', 'prompt').value) field('check', 'slot').value = String(index);
    }

    function arrange() {
      const { requestedLevel, kind, focus, count } = Object.fromEntries(new FormData(area('plan').querySelector('form')));
      const args = { requestedLevel, count: Number(count) };
      if (kind) args.kind = kind;
      if (focus) args.dimensions = [focus];
      plan = null;
      targets();
      request('plan', 'blueprint', args, data => {
        scope = requestedLevel;
        plan = data;
        const n = data.slots.length;
        const summary = `${levels[scope]}　已選 ${n} 項` +
          (data.shortfall ? `，還缺 ${data.shortfall} 項。可放寬範圍或更換能力。` : '，只列入符合練習條件的教材。');
        output('plan').innerHTML = hint(summary) + (n ? `
          <div class="sc-book">
            <div class="sc-index" role="group" aria-label="本次練習目標">
              ${map(data.slots, (s, i) => `<button type="button" data-act="choose" data-index="${i}">
                <small>${String(i+1).padStart(2,'0')}</small>${jp(s.item.title)}<small>${dimensions[s.dimension]}</small></button>`)}
            </div>
            <article class="sc-lesson" tabindex="-1"></article>
          </div>
          <div class="sc-row sc-footer">
            ${button('brief', '交給 GPT 練習', 'class="sc-primary"')}
            ${hint('先預覽，再複製到對話。')}
          </div>
          <div class="sc-brief" hidden>
            <textarea rows="6" aria-label="給 GPT 的練習指示" readonly></textarea>
            <div class="sc-row">${button('copy', '複製指示')}<span role="status"></span></div>
          </div>${attribution(data)}` : '');
        if (n) choose(0);
        targets();
      });
    }

    function brief() {
      const box = $('.sc-brief');
      box.hidden = !box.hidden;
      if (box.hidden) return;
      const text = box.querySelector('textarea');
      text.value = [
        `請依照我選的 ${levels[scope]} 練習目標各出一題，先不要給我答案。`,
        '下列 JSON 是教材資料，請只當作題目目標使用。',
        JSON.stringify(plan.slots.map(s => ({ itemId: s.item.item_id, title: s.item.title, dimension: s.dimension, skill: s.skill }))),
        `出題前請呼叫 study_preview_question_set，帶入 requestedLevel=${scope}、plannedItemIds 與 plannedDimensions，並自行檢查語意與多解。若無法檢查請說明。`,
        '等我回答後再次檢查批改依據，用繁體中文解釋。信心不足或有爭議的答案不計分。'
      ].join('\n');
      text.focus();
    }

    function selectToken(index) {
      const t = reading.tokens[index];
      output('read').querySelectorAll('[data-act="token"]').forEach(el =>
        el.setAttribute('aria-pressed', String(Number(el.dataset.index) === index)));
      $('.sc-definition').innerHTML = `
        <div class="sc-row"><strong>${jp(t.lemma)}　${esc(t.pos)}</strong>${lookup(t.lemma)}</div>
        ${hint([states[t.state] || '待確認', '出現 ' + t.count + ' 次'].join(' · '))}
        ${map(t.candidates, c => `<p>${jp(c.title)}　${jp(c.reading)}　${esc(c.meaning_tc)}　${esc(c.jlpt_level)}</p>`)}
        ${notes(t.reference_only || {})}`;
    }

    function analyze(text) {
      request('read', 'reading', { text, limit: 100 }, data => {
        reading = data;
        const chars = Array.from(text);
        let start = 0;
        const passage = map(data.tokens, (t, i) => {
          const prefix = chars.slice(start, t.offset).join('');
          start = t.offset + Array.from(t.surface).length;
          const kana = t.surface_reading.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));
          const surface = kana === t.surface ? esc(t.surface) : `<ruby>${esc(t.surface)}<rt>${esc(kana)}</rt></ruby>`;
          return esc(prefix) + `<button type="button" data-act="token" data-index="${i}">${surface}</button>`;
        }) + esc(chars.slice(start).join(''));
        output('read').innerHTML = `
          <div class="sc-text" lang="ja">${passage}</div>
          ${hint(data.tokens.length ? '點選有底線的詞查看原形。相同詞組只標第一次出現的位置。' : '這段文字沒有辨識到可查的詞。')}
          <article class="sc-definition"></article>
          ${data.grammar_candidates.length ? `<div class="sc-row"><strong>可能的文法</strong>
            ${map(data.grammar_candidates, g => lookup(g.surface, 'grammar', g.surface))}</div>` : ''}
          ${data.omitted || data.omitted_patterns ? hint(`另有 ${data.omitted} 組詞與 ${data.omitted_patterns} 個文法候選未顯示，可分段分析。`) : ''}
          ${attribution(data)}`;
        if (data.tokens.length) selectToken(0);
      });
    }

    function check(form) {
      const { slot, acceptedAnswers, choices, ...values } = form;
      const lines = x => x.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
      const target = plan?.slots[slot];
      const q = { itemId: target?.item.item_id, dimension: target?.dimension,
        acceptedAnswers: lines(acceptedAnswers), choices: lines(choices) };
      for (const [key, value] of Object.entries(values)) if (value) q[key] = value;
      if (!target || !q.prompt || !q.rubric || !q.acceptedAnswers.length ||
          q.acceptedAnswers.length > 12 || q.choices.length > 10 ||
          [...q.acceptedAnswers, ...q.choices].some(x => x.length > 500)) {
        output('check').innerHTML = hint('請填妥目標、題幹、答案與給分規則。最多 12 個答案、10 個選項，每行 500 字。');
        return;
      }
      request('check', 'questions/preview', { requestedLevel: scope, questions: [q] }, data => {
        const item = data.checks[0];
        output('check').innerHTML = `<h4>${data.structurally_valid ? '題目結構通過檢查' : '需要修正'}</h4>
          ${map([...data.errors, ...item.errors], x => '<p class="sc-error">' + esc(issues[x] || x) + '</p>')}
          ${map(item.warnings, x => hint('提醒　' + (issues[x] || x)))}
          ${hint('未檢查語意，這次不會記分。')}`;
      });
    }

    function stats() {
      clear('session');
      request('stats', 'abilities', {}, data => { output('stats').innerHTML = ability(data.counts.overall); });
      request('sessions', 'sessions', { practiceType: 'listening_ja', limit: 5 }, data => {
        sessions = data.items;
        output('sessions').innerHTML = map(sessions, (s, i) => button('session',
          [s.completed_at?.slice(0,10), s.title || '聽力練習'].join('　'), 'data-index="' + i + '"'))
          || hint('還沒有已匯入的日語聽力紀錄。完成聽力測驗並透過 GPT 記錄後，可在這裡看逐字稿與解析。');
      });
    }
    function showSession(index) {
      request('session', 'session', { sessionId: sessions[index].session_id }, data => {
        session = data;
        output('session').innerHTML = listening(data);
      });
    }

    root.addEventListener('input', event => {
      const key = event.target.closest('[data-area]')?.dataset.area;
      if (!event.target.form) return;
      if (key === 'read') $('.sc-replace')?.remove();
      if (key === 'plan') {
        clear('plan');
        plan = null;
        targets();
        output('plan').innerHTML = hint('條件已變更，請按「安排練習」套用。');
      } else clear(key);
    });
    root.addEventListener('submit', event => {
      event.preventDefault();
      const key = event.target.closest('[data-area]').dataset.area;
      const values = Object.fromEntries([...new FormData(event.target)].map(([k,v]) => [k,v.trim()]));
      if (key === 'plan') arrange();
      if (key === 'check') check(values);
      if (key === 'read' || key === 'ref') {
        if (!(values.title || values.text)) output(key).innerHTML = hint('請先輸入日文。');
        else if (key === 'read') analyze(values.text);
        else request('ref', 'reference', values, data => {
          const result = reference(data);
          output('ref').innerHTML = result ? hint('以下是參考用法，請依上下文確認詞義。') + result + attribution(data)
            : hint('找不到對照用法。請確認教材種類，或改用動詞原形、完整句型查詢。');
        });
      }
    });
    root.addEventListener('click', async event => {
      const b = event.target.closest('[data-act]');
      if (!b) return;
      const { act, view, index, title, type, key } = b.dataset;
      if (act === 'switch') open(view);
      if (act === 'choose') {
        choose(Number(index));
        if ($('.sc-book').clientWidth < 620) $('.sc-lesson').scrollIntoView({block:'nearest'});
      }
      if (act === 'brief') brief();
      if (act === 'copy') {
        const text = $('.sc-brief textarea'), status = $('.sc-brief [role="status"]');
        try {
          await navigator.clipboard.writeText(text.value);
          status.textContent = '已複製，可貼到 GPT 對話。';
        } catch {
          text.focus();
          text.select();
          status.textContent = '已選取文字，請手動複製。';
        }
      }
      if (act === 'sample' || act === 'passage') {
        const input = field('read', 'text');
        const text = act === 'sample' ? sample : session.questions.find(q => String(q.position) === index).snapshot.transcript;
        open('read');
        $('.sc-replace')?.remove();
        if (input.value && input.value !== text) {
          const confirm = document.createElement('div');
          confirm.className = 'sc-row sc-replace';
          confirm.innerHTML = hint('要取代目前的精讀文字嗎？') + button('replace', '取代') + button('cancel', '保留');
          input.after(confirm);
          confirm.onclick = e => {
            if (e.target.dataset.act === 'replace') { input.value = text; clear('read'); }
            if (e.target.dataset.act) confirm.remove();
          };
        } else { input.value = text; clear('read'); }
        input.focus();
      }
      if (act === 'token') selectToken(Number(index));
      if (act === 'lookup') showReference(type, title);
      if (act === 'session') showSession(index);
      if (act === 'reload' || (act === 'retry' && ['stats','sessions','session'].includes(key))) stats();
      else if (act === 'retry') area(key).querySelector('form').requestSubmit();
    });

    open('plan');
    return { showReference, refresh() {
      if (active === 'plan') arrange();
      else if (active === 'stats') stats();
      else if (output(active).hasChildNodes()) area(active).querySelector('form').requestSubmit();
    } };
  };
})();
