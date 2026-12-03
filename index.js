import { SaveGuard, identity } from './guard.js';

const NAME = 'st_chat_guard';
const DEFAULTS = { enabled: true, saveProtection: true, largeDrop: true, transitionLock: true, reloadWarning: true };
const context = () => SillyTavern.getContext();
function settings() {
    const all = context().extensionSettings;
    all[NAME] = Object.assign({}, DEFAULTS, all[NAME]);
    return all[NAME];
}
const $id = id => document.getElementById(id);
const TRANSITION = '.select_chat_block, .character_select, .group_select, #option_close_chat, #option_start_new_chat, #newChatFromManageScreenButton';
let transition = null;
let reads = 0;
let lastActivity = 0;
let timer = null;
let lastToast = 0;
let blockedEntry = null;
let panelMounted = false;

function toast(message, type = 'warning') {
    if (Date.now() - lastToast < 1800) return;
    lastToast = Date.now();
    if (window.toastr) window.toastr[type](message, '채팅 보호', { escapeHtml: true, timeOut: 6500 });
}

function unlock() {
    transition = null;
    clearTimeout(timer);
    document.body.classList.remove('stcg-busy');
    updateStatus();
}

function checkUnlock() {
    if (!transition) return;
    if (!settings().enabled || !settings().transitionLock) return unlock();
    if (Date.now() >= transition.deadline) return unlock();
    if (!reads && transition.signal && Date.now() - lastActivity >= 1500) return unlock();
    timer = setTimeout(checkUnlock, 120);
}

function lock(close = false) {
    if (!settings().enabled || !settings().transitionLock) return;
    if (transition) return;
    lastActivity = Date.now();
    transition = { deadline: Date.now() + (close ? 8000 : 15000), signal: false };
    document.body.classList.add('stcg-busy');
    clearTimeout(timer);
    timer = setTimeout(checkUnlock, 120);
    updateStatus();
}

function capture(event) {
    if (!settings().enabled || !settings().transitionLock) return;
    if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
    const element = event.target instanceof Element ? event.target.closest(TRANSITION) : null;
    if (!element || element.closest('#past_chat_template, #character_template, #group_template')) return;
    // Rename/export/delete controls inside a chat row must keep their own behavior.
    if (event.target.closest('.select_chat_actions')) return;
    if (transition) {
        event.preventDefault(); event.stopImmediatePropagation();
        toast('채팅을 불러오는 중입니다. 잠시 기다려 주세요.', 'info');
        return;
    }
    if (event.type === 'click') lock(element.id === 'option_close_chat');
}

function activeIdentity() {
    const c = context();
    if (c.groupId !== undefined && c.groupId !== null && c.groupId !== '') {
        return identity({ group: true }, { id: String(c.chatId || '') });
    }
    const character = c.characters?.[c.characterId];
    return identity({ group: false }, { avatar_url: character?.avatar, file_name: c.chatId || character?.chat, ch_name: character?.name });
}

function description(entry) {
    if (entry.reason === 'network') return '서버의 원본 채팅을 확인하지 못해 저장을 보류했습니다. 연결을 확인한 뒤 원본을 다시 불러와 주세요.';
    if (entry.reason === 'parse') return entry.message || '저장 내용을 안전하게 검사할 수 없어 저장을 막았습니다.';
    if (entry.reason === 'load') return '채팅을 불러오는 데 실패한 뒤 저장 요청이 발생해 차단했습니다. 원본을 다시 불러와 주세요.';
    if (entry.reason === 'changed') return entry.message;
    return `기존 ${entry.before}개 메시지가 ${entry.after}개${entry.after <= 1 ? '(빈 채팅 또는 인사말만 남은 상태)' : ''}로 줄어드는 저장을 차단했습니다. 서버에 이 저장 요청을 보내지 않았습니다.`;
}

function updateStatus() {
    const status = $id('stcg-status');
    if (status) status.textContent = !settings().enabled ? '보호 꺼짐' : blockedEntry ? '저장 차단됨 — 확인 필요' : transition ? '채팅 전환 중 · 잠금' : '보호 중';
    const banner = $id('stcg-notice');
    if (banner) banner.hidden = !blockedEntry;
    const title = $id('stcg-file');
    if (title) title.textContent = blockedEntry?.label || '';
    const detail = $id('stcg-detail');
    if (detail) detail.textContent = blockedEntry ? description(blockedEntry) : '';
    const approve = $id('stcg-approve');
    if (approve) approve.disabled = !blockedEntry?.serverHash || !blockedEntry?.request;
}

function onBlock(entry) {
    blockedEntry = entry;
    updateStatus();
    toast(`‘${entry.label}’ ${description(entry)} 확장 설정 → 채팅 보호에서 확인해 주세요.`);
}

const previousFetch = window.fetch.bind(window);
const guard = new SaveGuard({
    fetch: previousFetch, settings, onBlock,
    onActivity(delta) {
        reads = Math.max(0, reads + delta);
        lastActivity = Date.now();
        if (delta > 0 && !transition) lock();
        if (transition && delta < 0) transition.signal = true;
    },
    onSaved(key) {
        if (blockedEntry?.key === key) blockedEntry = null;
        updateStatus();
    },
});

window.fetch = function (input, init) {
    // Leave unrelated traffic completely unchanged, including external API calls.
    let url;
    try { url = new URL(input instanceof Request ? input.url : String(input), location.href); }
    catch { return previousFetch(input, init); }
    if (url.origin !== location.origin || !/^\/api\/chats\/(group\/)?(get|save)$/.test(url.pathname) || !settings().enabled) return previousFetch(input, init);
    return guard.intercept(new Request(input instanceof Request ? input : url.href, init));
};

async function confirmAction(title, message) {
    const popup = context().Popup;
    if (popup?.show?.confirm) return !!await popup.show.confirm(title, message);
    return window.confirm(`${title}\n\n${message}`);
}

async function recover() {
    const entry = blockedEntry;
    if (!entry) return;
    if (activeIdentity()?.key !== entry.key) return toast('보호 알림에 표시된 채팅을 먼저 열어 주세요.');
    if (!await confirmAction('원본 다시 불러오기', '현재 화면의 저장되지 않은 변경을 버리고, 서버에 저장된 원본 채팅을 다시 불러옵니다. 계속하시겠습니까?')) return;
    // The confirmation is asynchronous; never act on a different chat.
    if (activeIdentity()?.key !== entry.key) return toast('열려 있는 채팅이 바뀌어 다시 불러오기를 취소했습니다.');
    try {
        lock();
        await context().reloadCurrentChat();
        if (guard.blocked.has(entry.key)) toast('원본을 다시 확인해 주세요. 차단 알림은 아직 해제되지 않았습니다.');
        else toast('서버의 원본 채팅을 다시 불러왔습니다.', 'success');
    } catch (error) { toast(`원본을 불러오지 못했습니다. ${error.message}`); }
}

async function approve() {
    const entry = blockedEntry;
    if (!entry?.serverHash || !entry.request) return;
    if (activeIdentity()?.key !== entry.key) return toast('해당 채팅을 연 상태에서만 변경을 허용할 수 있습니다.');
    const answer = context().Popup?.show?.input
        ? await context().Popup.show.input('직접 삭제한 변경 저장', `차단된 변경(${entry.before}개 → ${entry.after}개)을 서버에 저장합니다. 삭제를 의도하셨다면 아래에 변경 저장을 입력해 주세요.`, '')
        : window.prompt(`차단된 변경(${entry.before}개 → ${entry.after}개)을 저장하려면 변경 저장을 입력하세요.`);
    if (answer !== '변경 저장') return;
    if (entry !== blockedEntry || activeIdentity()?.key !== entry.key) return toast('저장할 대상이 바뀌었습니다. 다시 확인해 주세요.');
    // Edits made since the warning must not be replaced with the old blocked payload.
    const current = context().chat;
    const proposed = entry.data.chat.filter(row => row && Object.hasOwn(row, 'mes'));
    if (JSON.stringify(current) !== JSON.stringify(proposed)) return toast('차단 후 현재 채팅 내용이 바뀌었습니다. 먼저 변경을 다시 저장해 최신 차단 내용을 확인해 주세요.');
    try {
        if (await guard.approve(entry)) toast('직접 확인하신 변경을 저장했습니다.', 'success');
        else toast('저장을 완료하지 못했습니다. 서버 원본과 차단 알림을 다시 확인해 주세요.');
    } catch (error) { toast(`변경을 저장하지 못했습니다. ${error.message}`); }
}

function mountPanel() {
    if (panelMounted) return;
    const container = $id('extensions_settings2') || $id('extensions_settings');
    if (!container) return;
    const panel = document.createElement('div');
    panel.id = 'stcg-settings';
    panel.className = 'extension_container';
    panel.innerHTML = `<div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header"><b>🛡️ 채팅 보호 · Chat Guard</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
      <div class="inline-drawer-content">
        <p id="stcg-status" role="status"></p>
        <label class="checkbox_label"><input id="stcg-enabled" type="checkbox"><span>채팅 보호 사용</span></label>
        <label class="checkbox_label"><input id="stcg-saveProtection" type="checkbox"><span>빈 채팅·인사말 덮어쓰기 차단</span></label>
        <label class="checkbox_label"><input id="stcg-largeDrop" type="checkbox"><span>메시지가 절반 이하로 줄어드는 저장도 차단 (기존 6개 이상)</span></label>
        <label class="checkbox_label"><input id="stcg-transitionLock" type="checkbox"><span>불러오는 동안 채팅 전환·닫기·새 채팅 잠금</span></label>
        <label class="checkbox_label"><input id="stcg-reloadWarning" type="checkbox"><span>불러오기·저장 차단 중 새로고침 경고</span></label>
        <small>저장 전 서버 원본을 한 번 읽어 확인합니다. 생성·번역 API는 호출하지 않습니다. 직접 여러 메시지를 삭제하신 경우 아래 차단 알림에서 해당 변경만 허용할 수 있습니다.</small>
        <div id="stcg-notice" hidden role="alert">
          <b>⚠️ 저장을 차단했습니다</b><div id="stcg-file"></div><p id="stcg-detail"></p>
          <div class="stcg-buttons"><button id="stcg-recover" class="menu_button" type="button">원본 다시 불러오기</button><button id="stcg-approve" class="menu_button" type="button">직접 삭제한 변경 저장</button></div>
        </div>
        <small>v0.1.0 테스트 버전 · 이 기능은 실수로 줄어드는 저장을 막는 장치입니다. 삭제된 파일 복구나 별도 백업 기능은 포함하지 않습니다.</small>
      </div></div>`;
    container.append(panel);
    panelMounted = true;
    for (const key of Object.keys(DEFAULTS)) {
        const input = $id(`stcg-${key}`);
        input.checked = settings()[key];
        input.addEventListener('change', () => {
            settings()[key] = input.checked;
            context().saveSettingsDebounced();
            if (!settings().enabled || !settings().transitionLock) unlock();
            updateStatus();
        });
    }
    $id('stcg-recover').addEventListener('click', recover);
    $id('stcg-approve').addEventListener('click', approve);
    updateStatus();
}

function initialize() {
    mountPanel();
    for (const type of ['click', 'keydown']) document.addEventListener(type, capture, true);
    window.addEventListener('beforeunload', event => {
        if (settings().enabled && settings().reloadWarning && (transition || reads > 0 || blockedEntry)) {
            event.preventDefault(); event.returnValue = '';
        }
    });
    const c = context();
    const { eventSource, eventTypes } = c;
    const changed = () => {
        lastActivity = Date.now();
        if (transition) transition.signal = true;
        // Keep an alert visible when leaving a blocked chat; never silently discard it.
        updateStatus();
    };
    for (const name of ['CHAT_CHANGED', 'CHAT_LOADED']) if (eventTypes[name]) eventSource.on(eventTypes[name], changed);
    if (eventTypes.APP_READY) eventSource.on(eventTypes.APP_READY, mountPanel);
    // Only observe the chat area, without reading all messages on each mutation.
    const chat = $id('chat');
    if (chat) new MutationObserver(() => {
        if (transition) { lastActivity = Date.now(); transition.signal = true; }
    }).observe(chat, { childList: true, subtree: true });
    console.info('[Chat Guard] v0.1.0 initialized');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
else initialize();
