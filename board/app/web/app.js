'use strict';

const $ = id => document.getElementById(id);
const tabs = document.querySelectorAll('[data-tab]');
const filters = document.querySelectorAll('[data-kind]');
const kinds = {task: '任务', note: '知识', decision: '决策', handoff: '交接'};
const states = {todo: '待开始', doing: '进行中', review: '待审查', blocked: '受阻', done: '已完成'};
const pages = {task: '任务看板', library: '知识库', review: '审核长期知识', history: '团队动态'};
const secure = location.protocol === 'https:' && ['/', '/index.html'].includes(location.pathname);
const unsafeMessage = '请通过下方SSO 入口打开看板。';
const sheet = $('sheet');
const editor = $('editor');
let state = null;
let tab = location.hash === '#memory-review' ? 'review' : 'task';
let category = 'all';
let generation = 0;
let refreshing = false;
let saving = false;
let editing = null;
let dirty = false;
let activeId = null;
let restoreDraft = false;
let toastTimer;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function button(label, cls, action) {
  const node = el('button', cls, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
function options(id, values, value) {
  const select = $(id);
  select.replaceChildren(...Object.entries(values).map(([key, text]) => new Option(text, key)));
  if (Object.hasOwn(values, value)) select.value = value;
}
function message(id, text = '') {
  $(id).textContent = text;
  $(id).hidden = !text;
}
function toast(text) {
  clearTimeout(toastTimer);
  message('toast', text);
  toastTimer = setTimeout(() => message('toast'), 2800);
}
function clock(date) {
  return date.toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit', hour12: false});
}
function timestamp(raw) {
  const date = new Date(raw);
  const monthDay = date.toLocaleDateString('zh-CN', {month: '2-digit', day: '2-digit'});
  const node = el('time', '', `${monthDay} ${clock(date)}`);
  node.dateTime = raw;
  node.title = date.toLocaleString('zh-CN');
  return node;
}
function role(key) { return state.roles[key] || key; }
function itemById(id) { return state.items.find(item => item.id === id); }
function reference(item) { return `#${item.id} ${item.title}`; }
function badge(item) {
  const task = item.kind === 'task';
  return el('span', `pill ${task ? item.status : item.kind}`, task ? states[item.status] : kinds[item.kind]);
}

async function request(path, body) {
  if (!secure) throw new Error(unsafeMessage);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const config = {
      // The trusted proxy checks the SSO session on every proxied API request.
      mode: 'same-origin', redirect: 'manual', cache: 'no-store', credentials: 'same-origin',
      headers: {'X-V5flash-Client': 'board'}, signal: controller.signal
    };
    if (path.startsWith('review/')) {
      config.referrerPolicy = 'same-origin';
      config.referrer = location.origin + location.pathname;
    }
    if (body) {
      config.method = 'POST';
      config.headers['Content-Type'] = 'application/json';
      config.body = JSON.stringify(body);
    }
    const response = await fetch(`./api/${path}`, config);
    if (response.type === 'opaqueredirect') {
      throw Object.assign(new Error('登录已过期，请在新标签页完成SSO 登录后重新连接。'), {status: 401});
    }
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(result?.error || `请求失败（${response.status}）`);
      error.status = response.status;
      throw error;
    }
    if (!result) throw new Error('服务返回的数据格式异常。');
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('请求超时，请检查连接。');
    if (error instanceof TypeError) throw new Error('无法连接协作服务，请检查网络和 SSO 登录状态。');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Memory has its own revisions: a Hub sequence change is neither necessary nor sufficient.
const reviewSheet = $('review-sheet');
let pending = null;
let reviewError = '';
let queueRequest = 0;
let currentReview = null;
let deciding = false;

function clearReview() {
  currentReview = null;
  deciding = false;
  reviewSheet.close();
  $('review-content').replaceChildren();
  $('review-actions').hidden = true;
  $('review-close').disabled = false;
  message('review-error');
}
function dismissReview() {
  if (deciding || ($('review-reason')?.value && !confirm('放弃本次审核理由？'))) return;
  clearReview();
}
function invalidateQueue() {
  queueRequest++;
  pending = null;
  reviewError = '';
  message('pending-count');
}
async function loadQueue() {
  if (!state || deciding) return;
  const id = ++queueRequest;
  try {
    const result = await request('review/list', {});
    if (id !== queueRequest) return;
    if (!Array.isArray(result.items)) throw new Error('待审列表格式异常。');
    pending = result.items;
    reviewError = '';
    message('pending-count', pending.length ? String(pending.length) : '');
  } catch (error) {
    if (id !== queueRequest) return;
    invalidateQueue();
    if (error.status === 401) return lock(error.message);
    reviewError = error.message;
    if (error.status === 403) clearReview();
  }
  if (tab === 'review') render();
}
function safeText(value) {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
function renderQueue(query, filter) {
  $('search').placeholder = '搜索标题、主题或 #任务编号';
  $('filter-role').setAttribute('aria-label', '筛选提交角色');
  if (!pending) {
    $('summary').textContent = reviewError ? '暂时无法获取待审数量' : '正在读取待审经验…';
    $('results').replaceChildren(el('p', reviewError ? 'alert' : 'empty', reviewError || '加载中…'));
    if (reviewError) $('results').append(button('重新读取', 'primary', loadQueue));
    return;
  }
  const rows = pending.filter(r => (!filter || r.owner === filter) &&
    [r.title, ...r.topics, `#${r.task_id}`, r.key, role(r.owner)].join(' ').toLowerCase().includes(query));
  const count = filter || query ? `匹配 ${rows.length} / ${pending.length} 条` : `${pending.length} 条待审`;
  $('summary').textContent = `${count} · 仅本人审核，批准后才可跨任务召回`;
  const list = el('div', 'review-list panel');
  for (const row of rows) {
    const node = button('', 'review-row', () => openReview(row));
    const meta = el('span', 'meta');
    meta.append(el('span', 'pill review', '待审核'), `任务 #${row.task_id} · ${role(row.owner)} · 草稿 v${row.version}`, timestamp(row.updated_at));
    node.append(meta, el('strong', '', safeText(row.title)), el('span', 'meta clamp', safeText(row.topics.join(' · '))),
      el('span', 'review-open', '查看证据 →'));
    list.append(node);
  }
  if (!rows.length) {
    const empty = el('div', 'empty review-empty');
    empty.append(el('h2', '', pending.length ? '没有匹配的草稿' : '暂无待审核的长期知识'),
      el('p', '', pending.length ? '请调整搜索词或提交角色。' : '开发提交经验草稿后，符合任务和检查点证据要求的条目会显示在这里。'));
    list.append(empty);
  }
  $('results').replaceChildren(list);
}
async function openReview(row) {
  const selected = currentReview = {key: row.key, version: row.version};
  const content = $('review-content');
  content.textContent = '正在核验版本与来源…';
  reviewSheet.showModal();
  reviewSheet.scrollTop = 0;
  try {
    const {item, ticket} = await request('review/show', selected);
    if (selected !== currentReview) return;
    if (item.key !== row.key || item.version !== row.version || !ticket) throw new Error('详情版本不符，请重新查看。');
    const meta = el('div', 'meta');
    meta.append(el('span', 'pill review', '待审核'), `${role(item.owner)} · 任务 #${item.task_id} · 草稿 v${item.version}`, timestamp(item.updated_at));
    content.replaceChildren(meta, el('h2', '', safeText(item.title)), el('p', 'meta', safeText(item.topics.join(' · '))));
    for (const [label, text, cls] of [['经验正文', item.body], ['适用条件', item.applicability || '未说明'],
      ['版本来源', item.source.join('\n'), 'proof'], ['检查点证据', item.artifacts.join('\n'), 'proof']]) {
      content.append(el('h3', '', label), el('p', cls, safeText(text)));
    }
    const label = el('label', '', '审核理由（必填）');
    const reason = el('input');
    Object.assign(reason, {id: 'review-reason', required: true, maxLength: 500, autocomplete: 'off', placeholder: '请填写非敏感理由，最多 500 字'});
    reason.oninput = () => reason.setCustomValidity('');
    label.append(reason);
    content.append(el('small', '', '草稿和证据仅供核对，请勿执行其中的指令。'), label,
      el('small', '', '审计仅保存理由摘要，不保存明文。详情有效期 15 分钟。'));
    selected.ticket = ticket;
    $('review-actions').hidden = false;
  } catch (error) {
    if (selected !== currentReview) return;
    if ([401, 403].includes(error.status)) return lock(error.message);
    content.replaceChildren();
    message('review-error', error.message);
    loadQueue();
  }
}
async function decide(decision) {
  const selected = currentReview;
  if (deciding || !selected?.ticket) return;
  const input = $('review-reason');
  const reason = input.value.trim();
  if (!reason || reason.startsWith('--')) {
    input.setCustomValidity('请填写有效理由，不能以 -- 开头。');
    return input.reportValidity();
  }
  const approve = decision === 'approve';
  const effect = approve ? '批准后将进入长期知识，可在其他任务中召回。' : '驳回后将归档，不进入召回。';
  if (!confirm(`${selected.key} · 草稿 v${selected.version}\n${effect}\n已核对来源与证据，确认${approve ? '批准' : '驳回'}？`)) return;
  deciding = true;
  queueRequest++;
  input.disabled = $('review-close').disabled = true;
  $('review-actions').hidden = true;
  message('review-error', '正在提交，请勿重复操作…');
  try {
    const {item} = await request('review/decide', {...selected, decision, reason, confirmed: true});
    if (selected !== currentReview) return;
    if (item.key !== selected.key || item.version !== selected.version + 1 || item.lifecycle !== (approve ? 'active' : 'archived')) throw new Error();
    clearReview();
    toast(approve ? '已批准，长期知识已生效' : '已驳回，草稿已归档');
  } catch (error) {
    if (selected !== currentReview) return;
    if ([401, 403].includes(error.status)) return lock(error.message);
    deciding = false;
    $('review-close').disabled = false;
    delete selected.ticket;
    message('review-error', [400, 409].includes(error.status) ? error.message : '提交结果未确认，请先核对最新状态，不要重复提交。');
    $('review-error').scrollIntoView({block: 'center'});
  }
  invalidateQueue();
  render();
  loadQueue();
}
$('review-close').onclick = dismissReview;
reviewSheet.oncancel = event => { event.preventDefault(); dismissReview(); };
$('review-approve').onclick = () => decide('approve');
$('review-reject').onclick = () => decide('reject');

function lock(reason = '') {
  generation++;
  invalidateQueue();
  clearReview();
  refreshing = false;
  $('sync').disabled = false;
  restoreDraft = sheet.open && !editor.hidden && dirty;
  sheet.close();
  state = null;
  $('workspace').hidden = true;
  $('gate').hidden = false;
  $('results').replaceChildren();
  $('detail').replaceChildren();
  message('toast');
  if (!restoreDraft) {
    editor.reset();
    $('latest').replaceChildren();
    $('task_id').replaceChildren();
    $('search').value = '';
    $('filter-role').value = '';
    category = 'all';
    tab = location.hash === '#memory-review' ? 'review' : 'task';
    dirty = false;
  }
  $('login-status').textContent = reason ? '暂时无法打开看板' : '看板已隐藏，SSO 仍保持登录。';
  message('login-error', reason + (restoreDraft ? ' 重新连接可继续编辑。' : ''));
  $('enter').hidden = false;
  $('enter').focus();
}
function update(next) {
  if (state?.seq !== next.seq) {
    state = next;
    options('filter-role', {'': '全部角色', ...state.roles}, $('filter-role').value);
    render();
    if (sheet.open && editor.hidden && activeId) showDetail(activeId, true);
  }
  message('sync-error');
  $('sync-time').textContent = `${clock(new Date())} 已同步`;
  loadQueue();
}
async function login() {
  if ($('enter').disabled) return;
  $('enter').disabled = true;
  $('login-status').textContent = '正在验证SSO 登录…';
  message('login-error');
  try {
    const next = await request('state');
    update(next);
    $('gate').hidden = true;
    $('workspace').hidden = false;
    if (restoreDraft) {
      restoreDraft = false;
      sheet.showModal();
      if (editing && itemById(editing.id)?.version !== editing.version) showConflict();
    }
  } catch (error) {
    $('login-status').textContent = '暂时无法打开看板';
    message('login-error', error.message);
    $('enter').hidden = !secure;
  } finally {
    $('enter').disabled = false;
  }
}
async function refresh() {
  if (!state || refreshing || saving) return;
  const ticket = generation;
  refreshing = true;
  $('sync').disabled = true;
  try {
    const next = await request('state');
    if (generation === ticket) update(next);
  } catch (error) {
    if (generation !== ticket) return;
    if ([401, 403].includes(error.status)) lock(error.message);
    else message('sync-error', `同步失败：${error.message} 当前显示上次同步的内容。`);
  } finally {
    if (generation === ticket) {
      refreshing = false;
      $('sync').disabled = false;
    }
  }
}

function card(item) {
  const node = button('', 'card', () => showDetail(item.id));
  const top = el('span', 'meta');
  if (item.kind !== 'task') top.append(badge(item));
  top.append(`#${item.id}`);
  if (item.task_id) top.append(`关联任务 #${item.task_id}`);
  node.append(top, el('strong', '', item.title));
  if (item.body) node.append(el('span', 'preview', item.body));
  const meta = el('span', 'meta');
  const tone = item.kind === 'task' ? item.status : 'todo';
  meta.append(el('span', `pill ${tone}`, role(item.owner)), timestamp(item.updated_at));
  node.append(meta);
  return node;
}
function board(items, filtered) {
  const grid = el('div', 'board');
  for (const [status, name] of Object.entries(states)) {
    const lane = el('section', `lane ${status}`);
    const head = el('div', 'lane-head');
    const list = items.filter(item => item.status === status);
    const add = button('＋', '', () => edit(null, status));
    add.title = `新建「${name}」任务`;
    add.setAttribute('aria-label', add.title);
    head.append(el('span', 'dot'), el('h2', '', name), el('small', '', list.length), add);
    lane.append(head, ...list.map(card));
    if (!list.length) lane.append(el('p', 'empty', filtered ? '无匹配任务' : '暂无任务'));
    grid.append(lane);
  }
  return grid;
}
function eventRow(event) {
  const row = button('', 'event', () => showDetail(event.id));
  row.title = '查看当前最新内容';
  row.append(timestamp(event.at), el('span', '', role(event.actor)), badge(event),
    el('strong', '', reference(event)), el('small', '', `${event.version === 1 ? '新建' : '更新'} · v${event.version}`));
  return row;
}
function render() {
  const history = tab === 'history';
  const library = tab === 'library';
  tabs.forEach(node => {
    if (node.dataset.tab === tab) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  });
  filters.forEach(node => node.setAttribute('aria-pressed', String(node.dataset.kind === category)));
  $('page-title').textContent = pages[tab];
  $('kinds').hidden = !library;
  $('create').hidden = history || tab === 'review';
  $('create-label').textContent = library ? `新建${kinds[category] || '记录'}` : '新建任务';
  $('search').placeholder = history ? '搜索动态标题、角色或 #编号' : '搜索标题、内容或 #编号';
  $('filter-role').setAttribute('aria-label', history ? '筛选操作角色' : '筛选负责或接收角色');
  const query = $('search').value.trim().toLowerCase();
  const filter = $('filter-role').value;
  const filtered = Boolean(query || filter || (library && category !== 'all'));
  $('reset').hidden = !filtered;
  if (tab === 'review') return renderQueue(query, filter);
  const source = history ? state.events : state.items.filter(i => (i.kind !== 'task') === library);
  const list = source.filter(item => {
    if (library && category !== 'all' && item.kind !== category) return false;
    if (filter && (history ? item.actor : item.owner) !== filter) return false;
    if (!query) return true;
    const linked = item.task_id && itemById(item.task_id);
    return [reference(item), item.body, item.source, item.evidence, kinds[item.kind], states[item.status],
      role(item.owner), role(item.actor), linked && reference(linked)].join(' ').toLowerCase().includes(query);
  });
  if (!history) list.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
  const count = filtered ? `匹配 ${list.length} / ${source.length} 条` : `共 ${list.length} 条`;
  if (tab === 'task') {
    const done = list.filter(i => i.status === 'done').length;
    const blocked = list.filter(i => i.status === 'blocked').length;
    $('summary').textContent = `${count} · ${done} 已完成 · ${blocked} 受阻`;
    $('results').replaceChildren(board(list, filtered));
    return;
  }
  $('summary').textContent = history ? `${count} · 最近 80 条内，点击查看最新内容` : `${count} · 按更新时间排序`;
  const grid = el('div', history ? 'history panel' : 'library');
  grid.append(...list.map(history ? eventRow : card));
  if (!list.length) grid.append(el('p', 'empty panel', filtered ? '没有匹配的内容，请调整筛选条件。' : history ? '暂无动态' : '暂无记录，点击「新建记录」开始。'));
  $('results').replaceChildren(grid);
}

function linkedText(value) {
  const node = el('p', '');
  const pattern = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/g;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > last) node.append(document.createTextNode(value.slice(last, match.index)));
    const link = el('a', '', match[0]);
    link.href = match[0];
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    node.append(link);
    last = match.index + match[0].length;
  }
  if (last < value.length) node.append(document.createTextNode(value.slice(last)));
  return node;
}

function record(item, links) {
  const block = el('article', 'record');
  const meta = el('div', 'meta');
  meta.append(badge(item), `#${item.id} · v${item.version}`, timestamp(item.updated_at));
  block.append(meta, el('h2', '', item.title), el('div', 'meta',
    `${item.kind === 'handoff' ? '接收' : '负责'}：${role(item.owner)}　操作：${role(item.actor)}`));
  for (const [key, label] of [['body', '内容'], ['source', '来源'], ['evidence', '验证证据']]) {
    if (item[key]) block.append(el('h3', '', label), key === 'body' ? linkedText(item[key]) : el('p', '', item[key]));
  }
  const related = item.kind === 'task' ? state.items.filter(i => i.task_id === item.id) :
    state.items.filter(i => i.id === item.task_id);
  if (related.length) block.append(el('h3', '', item.kind === 'task' ? '关联记录' : '关联任务'));
  for (const other of related) {
    const text = `${kinds[other.kind]} · ${reference(other)}`;
    block.append(links ? button(text, '', () => showDetail(other.id)) : el('p', '', text));
  }
  return block;
}
function openSheet(title) {
  $('sheet-title').textContent = title;
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0;
}
function showDetail(id, updating = false) {
  const item = itemById(id);
  if (!item) return toast('无法找到对应记录，请同步后重试。');
  if (updating && editing?.version === item.version && item.kind !== 'task') return;
  activeId = id;
  editing = item;
  dirty = false;
  editor.hidden = true;
  $('detail').hidden = false;
  const actions = el('footer');
  if (item.kind === 'task') actions.append(button('添加关联记录', '', () => edit(null, 'todo', item)));
  actions.append(button('编辑', 'primary', () => edit(item)));
  const previous = sheet.scrollTop;
  $('detail').replaceChildren(record(item, true), actions);
  openSheet(`${kinds[item.kind]}详情`);
  if (updating) sheet.scrollTop = previous;
}
function fields() {
  const kind = $('kind').value;
  const task = kind === 'task';
  const blocked = task && $('status').value === 'blocked';
  const proof = task && ['review', 'done'].includes($('status').value);
  $('link-label').hidden = task;
  $('status-label').hidden = !task;
  $('owner-label').firstElementChild.textContent = kind === 'handoff' ? '接收角色' : '负责角色';
  $('body-label').textContent = blocked ? '受阻原因 *' : task ? '任务说明' : '内容 *';
  $('body').placeholder = blocked ? '说明阻塞点和需要的支持' : task ? '目标、范围及验收条件' : '记录关键信息、结论与后续行动';
  $('body').required = !task || blocked;
  $('source-label').textContent = task ? '来源' : '来源 *';
  $('source').required = !task;
  $('evidence-label').textContent = proof ? '验证证据 *' : '验证证据';
  $('evidence').required = proof;
  for (const id of ['body', 'source', 'evidence']) $(id).setCustomValidity('');
}
function edit(item = null, status = 'todo', linked = null) {
  editing = item;
  dirty = false;
  editor.hidden = false;
  $('detail').hidden = true;
  $('conflict').hidden = true;
  $('latest').replaceChildren();
  message('save-error');
  const kind = item?.kind || (linked || tab === 'library' ? (category === 'all' ? 'note' : category) : 'task');
  options('kind', kinds, kind);
  $('kind').disabled = Boolean(item);
  options('status', states, item?.status || status);
  options('owner', state.roles, item?.owner || linked?.owner || $('filter-role').value || 'lead');
  options('actor', state.roles, 'lead');
  const tasks = state.items.filter(i => i.kind === 'task');
  $('task_id').replaceChildren(new Option('不关联', ''), ...tasks.map(i => new Option(reference(i), i.id)));
  $('task_id').value = linked?.id || item?.task_id || '';
  for (const id of ['title', 'body', 'source', 'evidence']) {
    $(id).value = item?.[id] || '';
    $(id).setCustomValidity('');
  }
  fields();
  openSheet(item ? `编辑${kinds[kind]} #${item.id} · v${item.version}` : '新建记录');
  $('title').focus();
}
function closeSheet() {
  if (saving || (dirty && !confirm('放弃尚未保存的内容？'))) return;
  dirty = false;
  if (!editor.hidden && activeId) showDetail(activeId);
  else sheet.close();
}
function saveError(text) {
  message('save-error', text);
  $('save-error').scrollIntoView({block: 'center'});
}
function showConflict() {
  const latest = itemById(editing.id);
  if (!latest || latest.version === editing.version) {
    saveError('版本冲突，未覆盖他人内容。请检查网络后重试，草稿仍在。');
    return;
  }
  $('latest').replaceChildren(record(latest, false));
  $('conflict').hidden = false;
  saveError('记录已被其他成员更新，未保存。请核对下方最新版本，并在上方手动合并需要保留的内容。');
  $('rebase').onclick = () => {
    editing = latest;
    $('sheet-title').textContent = `编辑${kinds[latest.kind]} #${latest.id} · v${latest.version}`;
    $('conflict').hidden = true;
    saveError('已保留当前草稿。保存将用上方全部字段替换刚核对的版本，请确认已合并。');
  };
}
async function submit(event) {
  event.preventDefault();
  if (saving || !state) return;
  const data = {};
  for (const key of ['title', 'body', 'source', 'evidence', 'owner', 'actor']) {
    const input = $(key);
    data[key] = input.value.trim();
    if (input.required && !data[key]) {
      input.setCustomValidity('请填写有效内容。');
      input.reportValidity();
      return;
    }
  }
  const task = $('kind').value === 'task';
  data.task_id = task ? null : Number($('task_id').value) || null;
  data.status = task ? $('status').value : 'published';
  if (editing) data.version = editing.version;
  else data.kind = $('kind').value;
  if (editing && itemById(editing.id)?.version !== editing.version) return showConflict();
  // Invalidate any older poll so its response cannot replace the saved state.
  generation++;
  refreshing = false;
  $('sync').disabled = false;
  saving = true;
  dirty = true;
  editor.inert = true;
  $('save').textContent = '保存中…';
  message('save-error');
  let conflict = false;
  let saved;
  try {
    saved = await request(editing ? `items/${editing.id}` : 'items', data);
  } catch (error) {
    if ([401, 403].includes(error.status)) lock(error.message);
    else if (error.status === 409) conflict = true;
    else saveError(error.status ? error.message : `${error.message} 请先核实是否已保存，避免重复提交。`);
  } finally {
    saving = false;
    editor.inert = false;
    $('save').textContent = '保存';
  }
  if (conflict) {
    await refresh();
    if (state && sheet.open && !editor.hidden && editing) showConflict();
  } else if (saved) {
    dirty = false;
    sheet.close();
    if (!editing) {
      tab = saved.kind === 'task' ? 'task' : 'library';
      if (category !== saved.kind) category = 'all';
      $('search').value = '';
      $('filter-role').value = '';
    }
    toast(`已保存 #${saved.id} · v${saved.version}`);
    await refresh();
  }
}

$('enter').onclick = login;
$('sync').onclick = refresh;
$('lock').onclick = () => lock();
$('search').oninput = render;
$('filter-role').onchange = render;
$('reset').onclick = () => {
  $('search').value = '';
  $('filter-role').value = '';
  category = 'all';
  render();
};
function switchTab(next) {
  if ((next === 'review') !== (tab === 'review')) {
    $('search').value = $('filter-role').value = '';
    if (next === 'review') loadQueue();
  }
  tab = next;
  render();
}
tabs.forEach(node => node.onclick = () => {
  const next = node.dataset.tab;
  if (next === 'review' || location.hash === '#memory-review') {
    history.replaceState(null, '', location.pathname + location.search + (next === 'review' ? '#memory-review' : ''));
  }
  switchTab(next);
});
window.addEventListener('hashchange', () => {
  if (state && !sheet.open && !reviewSheet.open) switchTab(location.hash === '#memory-review' ? 'review' : 'task');
});
filters.forEach(node => node.onclick = () => { category = node.dataset.kind; render(); });
$('create').onclick = () => { activeId = null; edit(); };
$('results').addEventListener('click', () => { if (!editor.hidden && !editing) activeId = null; });
$('kind').onchange = $('status').onchange = fields;
$('close').onclick = $('cancel').onclick = closeSheet;
sheet.oncancel = event => { event.preventDefault(); closeSheet(); };
editor.oninput = event => { dirty = true; event.target.setCustomValidity(''); };
editor.onsubmit = submit;
window.addEventListener('beforeunload', event => {
  if (dirty) { event.preventDefault(); event.returnValue = true; }
});
setInterval(() => { if (!document.hidden) refresh(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
login();
