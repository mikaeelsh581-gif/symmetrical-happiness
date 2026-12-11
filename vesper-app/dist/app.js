(() => {
  'use strict';

  const isTauri = Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);

  const STORAGE_KEY = 'vesper_profile_v1';
  const defaultWsUrl =
    window.location.protocol.startsWith('http') && window.location.host
      ? `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`
      : 'ws://127.0.0.1:8787/ws';

  function loadProfile() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && saved.userId && saved.roomCode) return saved;
    } catch (_) {}
    return {
      userId: 'u_' + Math.random().toString(36).slice(2, 10),
      displayName: '',
      roomCode: 'VESPER-01',
      wsUrl: defaultWsUrl,
      accessToken: '',
      cfToken: '',
      idleMinutes: 5,
    };
  }

  function saveProfile(p) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  }

  const state = {
    profile: loadProfile(),
    connection: 'disconnected',
    myStatus: 'online',
    myLocation: 'At Desk',
    myNote: '',
    myReturnAt: null,
    peers: new Map(),
    messages: [],
    schedules: [],
    firedScheduleAlerts: new Set(),
    autoIdleTriggered: false,
    lastActivityMs: Date.now(),
    typingTimer: null,
    isTypingSent: false,
    ws: null,
    reconnectTimer: null,
    voiceRecordingMode: null, // 'status' | 'chat' | null
    recognition: null,
    voiceTranscript: '',
  };

  // DOM References
  const el = {
    connDot: document.getElementById('connDot'),
    connLabel: document.getElementById('connLabel'),
    roomCodeBadge: document.getElementById('roomCodeBadge'),
    openSettingsBtn: document.getElementById('openSettingsBtn'),
    closeSettingsBtn: document.getElementById('closeSettingsBtn'),
    settingsModal: document.getElementById('settingsModal'),
    settingsForm: document.getElementById('settingsForm'),
    displayNameInput: document.getElementById('displayNameInput'),
    roomCodeInput: document.getElementById('roomCodeInput'),
    serverUrlInput: document.getElementById('serverUrlInput'),
    accessTokenInput: document.getElementById('accessTokenInput'),
    cfTokenInput: document.getElementById('cfTokenInput'),
    testCfTokenBtn: document.getElementById('testCfTokenBtn'),
    cfTestResult: document.getElementById('cfTestResult'),
    testServerBtn: document.getElementById('testServerBtn'),
    serverTestResult: document.getElementById('serverTestResult'),
    idleMinutesInput: document.getElementById('idleMinutesInput'),
    myDisplayNameLabel: document.getElementById('myDisplayNameLabel'),

    friendAvatar: document.getElementById('friendAvatar'),
    friendStatusDot: document.getElementById('friendStatusDot'),
    friendName: document.getElementById('friendName'),
    friendStatusBadge: document.getElementById('friendStatusBadge'),
    friendLocation: document.getElementById('friendLocation'),
    friendNote: document.getElementById('friendNote'),
    friendVoiceTag: document.getElementById('friendVoiceTag'),
    friendReturnTimer: document.getElementById('friendReturnTimer'),
    friendLastSeen: document.getElementById('friendLastSeen'),
    nudgeFriendBtn: document.getElementById('nudgeFriendBtn'),
    nudgeBanner: document.getElementById('nudgeBanner'),
    nudgeBannerText: document.getElementById('nudgeBannerText'),

    speechLangSelect: document.getElementById('speechLangSelect'),
    voiceStatusBtn: document.getElementById('voiceStatusBtn'),
    voiceBtnTitle: document.getElementById('voiceBtnTitle'),
    voiceBtnSub: document.getElementById('voiceBtnSub'),
    voicePreviewBox: document.getElementById('voicePreviewBox'),
    voicePreviewText: document.getElementById('voicePreviewText'),

    statusChips: Array.from(document.querySelectorAll('.status-chip')),
    locationChips: Array.from(document.querySelectorAll('.loc-chip')),
    customStatusForm: document.getElementById('customStatusForm'),
    customNoteInput: document.getElementById('customNoteInput'),
    returnPills: Array.from(document.querySelectorAll('[data-return]')),

    chatHeaderTitle: document.getElementById('chatHeaderTitle'),
    typingIndicator: document.getElementById('typingIndicator'),
    messageList: document.getElementById('messageList'),
    chatEmptyState: document.getElementById('chatEmptyState'),
    chatComposer: document.getElementById('chatComposer'),
    chatInput: document.getElementById('chatInput'),
    voiceChatBtn: document.getElementById('voiceChatBtn'),

    plansRail: document.getElementById('plansRail'),
    togglePlansDrawerBtn: document.getElementById('togglePlansDrawerBtn'),
    toggleNewPlanBtn: document.getElementById('toggleNewPlanBtn'),
    cancelPlanFormBtn: document.getElementById('cancelPlanFormBtn'),
    newPlanForm: document.getElementById('newPlanForm'),
    planTitleInput: document.getElementById('planTitleInput'),
    planTimeInput: document.getElementById('planTimeInput'),
    planNoteInput: document.getElementById('planNoteInput'),
    quickTimeButtons: Array.from(document.querySelectorAll('[data-offset-min]')),
    scheduleList: document.getElementById('scheduleList'),
    plansEmptyState: document.getElementById('plansEmptyState'),
    toastStack: document.getElementById('toastStack'),
  };

  // ---------- Transport Abstraction (Tauri v2 Rust Bridge OR Browser WebSocket) ----------
  async function tauriInvoke(cmd, args) {
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
      return window.__TAURI_INTERNALS__.invoke(cmd, args);
    }
    if (window.__TAURI__?.core?.invoke) {
      return window.__TAURI__.core.invoke(cmd, args);
    }
    throw new Error('Tauri invoke unavailable');
  }

  async function initTransport() {
    if (isTauri && window.__TAURI__?.event?.listen) {
      await window.__TAURI__.event.listen('vesper:connection', (e) => {
        setConnectionState(String(e.payload));
      });
      await window.__TAURI__.event.listen('vesper:packet', (e) => {
        handleServerPacket(e.payload);
      });
    }
  }

  function buildEndpointUrl(rawUrl, roomCode, accessToken) {
    let input = (rawUrl || defaultWsUrl).trim();
    if (!/^[a-zA-Z]+:\/\//.test(input)) {
      input = (input.startsWith('localhost') || input.startsWith('127.0.0.1'))
        ? 'ws://' + input
        : 'wss://' + input;
    }
    input = input.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const url = new URL(input);
    if (url.pathname === '' || url.pathname === '/') {
      url.pathname = '/ws';
    }
    url.searchParams.set('room', (roomCode || 'VESPER-01').trim().toUpperCase());
    if (accessToken && accessToken.trim()) {
      url.searchParams.set('token', accessToken.trim());
    }
    return url.toString();
  }

  async function connectToServer() {
    const { wsUrl, roomCode, userId, displayName, accessToken } = state.profile;
    const resolvedWsUrl = buildEndpointUrl(wsUrl, roomCode, accessToken);
    el.roomCodeBadge.textContent = roomCode.toUpperCase();
    el.myDisplayNameLabel.textContent = displayName || 'You';

    if (isTauri) {
      try {
        setConnectionState('connecting');
        await tauriInvoke('connect_server', {
          wsUrl: resolvedWsUrl,
          roomCode,
          userId,
          displayName: displayName || 'User',
        });
        return;
      } catch (err) {
        console.warn('Falling back to direct WebSocket:', err);
      }
    }

    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
    }

    setConnectionState('connecting');
    try {
      const ws = new WebSocket(resolvedWsUrl);
      state.ws = ws;

      ws.onopen = () => {
        setConnectionState('connected');
        wsSend({
          type: 'join',
          room_code: roomCode,
          user_id: userId,
          display_name: displayName || 'User',
        });
      };

      ws.onmessage = (evt) => {
        try {
          const pkt = JSON.parse(evt.data);
          handleServerPacket(pkt);
        } catch (_) {}
      };

      ws.onclose = () => {
        setConnectionState('reconnecting');
        state.reconnectTimer = setTimeout(connectToServer, 3000);
      };

      ws.onerror = () => {
        setConnectionState('reconnecting');
      };
    } catch (_) {
      setConnectionState('reconnecting');
      state.reconnectTimer = setTimeout(connectToServer, 3000);
    }
  }

  function wsSend(packet) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(packet));
    }
  }

  async function sendChat(body) {
    if (!body.trim()) return;
    if (isTauri) {
      try {
        await tauriInvoke('send_chat', { body });
        return;
      } catch (_) {}
    }
    wsSend({ type: 'send_message', body });
  }

  async function sendTyping(isTyping) {
    if (isTauri) {
      try {
        await tauriInvoke('set_typing', { isTyping });
        return;
      } catch (_) {}
    }
    wsSend({ type: 'typing', is_typing: isTyping });
  }

  async function publishPresence(updatedViaVoice = false) {
    const payload = {
      status: state.myStatus,
      location: state.myLocation,
      customNote: state.myNote,
      returnAt: state.myReturnAt ? state.myReturnAt.toISOString() : null,
      updatedViaVoice,
    };

    if (isTauri) {
      try {
        await tauriInvoke('update_presence', payload);
        return;
      } catch (_) {}
    }

    wsSend({
      type: 'update_presence',
      status: payload.status,
      location: payload.location,
      custom_note: payload.customNote,
      return_at: payload.returnAt,
      updated_via_voice: payload.updatedViaVoice,
    });
  }

  // Browser mirror of Rust's deterministic zero-AI parser (used when running outside Tauri)
  function parseVoiceLocalJs(raw) {
    const cleaned = raw.trim().replace(/^(set my status to|update my status to|my status is|hey|um|uh)\s+/i, '');
    const lower = cleaned.toLowerCase();

    let status = 'online';
    if (/(afk|away from keyboard|brb|be right back|stepped away|dinner|lunch|food|shower)/i.test(lower)) {
      status = 'afk';
    } else if (/(heading to|going to|going out|heading out|outside|commuting|driving|gym|cafe|coffee|store|mall|work|class)/i.test(lower)) {
      status = 'out';
    } else if (/(busy|meeting|call|studying|focusing|dnd|do not disturb|coding|sleeping|bed)/i.test(lower)) {
      status = 'busy';
    } else if (/(idle|chilling|relaxing|watching|lurking)/i.test(lower)) {
      status = 'idle';
    } else if (/(going offline|signing off|logging off|goodnight|good night)/i.test(lower)) {
      status = 'offline';
    }

    let location = status === 'out' ? 'Outside' : status === 'afk' ? 'Away' : 'At Desk';
    if (/(gym|workout)/i.test(lower)) location = 'At Gym';
    else if (/(cafe|coffee)/i.test(lower)) location = 'Grabbing Coffee';
    else if (/(car|driving|bus|train|commuting|on my way)/i.test(lower)) location = 'Commuting';
    else if (/(game|gaming|ranked|match|minecraft|valorant)/i.test(lower)) location = 'Gaming';
    else if (/(study|studying|library|class|university)/i.test(lower)) location = 'Studying';
    else if (/(sleep|sleeping|bed|nap)/i.test(lower)) location = 'Sleeping';
    else if (/(outside|walk|store|mall)/i.test(lower)) location = 'Outside';

    let durationMinutes = null;
    const match = lower.match(/(\d+)\s*(min|minute|minutes|m|hour|hours|hr|hrs|h)\b/);
    if (match) {
      const n = parseInt(match[1], 10);
      durationMinutes = match[2].startsWith('h') ? n * 60 : n;
    } else if (/half an? hour/i.test(lower)) {
      durationMinutes = 30;
    } else if (/an hour|one hour/i.test(lower)) {
      durationMinutes = 60;
    }

    const returnAt = durationMinutes ? new Date(Date.now() + durationMinutes * 60000) : null;
    const customNote = cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : 'Updated via voice';
    return { status, location, customNote, returnAt };
  }

  async function publishVoiceTranscript(transcript) {
    if (!transcript.trim()) return;

    if (isTauri) {
      try {
        const parsed = await tauriInvoke('parse_and_publish_voice_status', { transcript });
        state.myStatus = parsed.status;
        state.myLocation = parsed.location;
        state.myNote = parsed.custom_note;
        state.myReturnAt = parsed.return_at ? new Date(parsed.return_at) : null;
        syncMyControlsUI();
        showToast(`Status updated: ${parsed.status.toUpperCase()} — ${parsed.location}`);
        return;
      } catch (_) {}
    }

    const parsed = parseVoiceLocalJs(transcript);
    state.myStatus = parsed.status;
    state.myLocation = parsed.location;
    state.myNote = parsed.customNote;
    state.myReturnAt = parsed.returnAt;
    syncMyControlsUI();
    await publishPresence(true);
    showToast(`Status updated: ${parsed.status.toUpperCase()} — ${parsed.location}`);
  }

  // ---------- Server Packet Handling ----------
  function handleServerPacket(pkt) {
    if (!pkt || !pkt.type) return;

    switch (pkt.type) {
      case 'room_snapshot':
        state.peers.clear();
        (pkt.peers || []).forEach((p) => state.peers.set(p.user_id, p));
        state.messages = pkt.messages || [];
        state.schedules = pkt.schedules || [];
        renderFriendCard();
        renderMessages();
        renderSchedules();
        markUnreadMessages();
        break;

      case 'presence_changed':
        if (pkt.presence) {
          state.peers.set(pkt.presence.user_id, pkt.presence);
          renderFriendCard();
        }
        break;

      case 'message_received':
        if (pkt.message) {
          state.messages.push(pkt.message);
          renderMessages();
          if (pkt.message.sender_id !== state.profile.userId) {
            playTone(620, 0.08);
            markUnreadMessages();
          }
        }
        break;

      case 'messages_read':
        for (const msg of state.messages) {
          if ((pkt.message_ids || []).includes(msg.id) && !msg.read_by.includes(pkt.reader_id)) {
            msg.read_by.push(pkt.reader_id);
          }
        }
        renderMessages();
        break;

      case 'peer_typing':
        if (pkt.user_id !== state.profile.userId) {
          el.typingIndicator.textContent = pkt.is_typing
            ? `${pkt.display_name} is typing...`
            : 'End-to-end room sync active';
        }
        break;

      case 'schedule_upserted':
        if (pkt.schedule) {
          const idx = state.schedules.findIndex((s) => s.id === pkt.schedule.id);
          if (idx >= 0) state.schedules[idx] = pkt.schedule;
          else state.schedules.push(pkt.schedule);
          renderSchedules();
          if (pkt.schedule.created_by !== state.profile.userId) {
            playTone(740, 0.12);
            showToast(`New synced plan: ${pkt.schedule.title}`);
          }
        }
        break;

      case 'schedule_removed':
        state.schedules = state.schedules.filter((s) => s.id !== pkt.schedule_id);
        renderSchedules();
        break;

      case 'nudge_received':
        if (pkt.from_user_id !== state.profile.userId) {
          playTone(880, 0.14);
          el.nudgeBannerText.textContent = `${pkt.from_name} pinged you${pkt.reason ? `: ${pkt.reason}` : ''}`;
          el.nudgeBanner.classList.remove('hidden');
          setTimeout(() => el.nudgeBanner.classList.add('hidden'), 6000);
        }
        break;
    }
  }

  function markUnreadMessages() {
    const unread = state.messages
      .filter((m) => m.sender_id !== state.profile.userId && !(m.read_by || []).includes(state.profile.userId))
      .map((m) => m.id);
    if (!unread.length) return;
    if (isTauri) {
      tauriInvoke('mark_read', { messageIds: unread }).catch(() => {});
    } else {
      wsSend({ type: 'mark_read', message_ids: unread });
    }
  }

  // ---------- Built-in Web Speech API (Zero AI, Zero API Key) ----------
  function startOrStopVoice(mode) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast('Speech recognition is not supported in this WebView/browser.');
      return;
    }

    // Stop if already recording
    if (state.voiceRecordingMode) {
      if (state.recognition) {
        try { state.recognition.stop(); } catch (_) {}
      }
      return;
    }

    const rec = new SpeechRec();
    rec.lang = el.speechLangSelect.value || 'en-US';
    rec.continuous = true;
    rec.interimResults = true;

    state.recognition = rec;
    state.voiceRecordingMode = mode;
    state.voiceTranscript = '';

    if (mode === 'status') {
      el.voiceStatusBtn.classList.add('is-recording');
      el.voiceBtnTitle.textContent = 'Listening... Tap to Publish';
      el.voiceBtnSub.textContent = 'Say where you are or when you will be back';
      el.voicePreviewBox.classList.remove('hidden');
      el.voicePreviewText.textContent = 'Listening...';
    } else {
      el.voiceChatBtn.classList.add('is-recording');
    }

    rec.onresult = (event) => {
      let full = '';
      for (let i = 0; i < event.results.length; i++) {
        full += event.results[i][0].transcript;
      }
      state.voiceTranscript = full.trim();
      if (mode === 'status') {
        el.voicePreviewText.textContent = state.voiceTranscript || 'Listening...';
      } else {
        el.chatInput.value = state.voiceTranscript;
      }
    };

    rec.onerror = (event) => {
      if (event.error !== 'no-speech' && event.error !== 'aborted') {
        showToast(`Microphone error: ${event.error}`);
      }
      cleanupVoiceUI();
    };

    rec.onend = () => {
      const captured = state.voiceTranscript;
      const prevMode = state.voiceRecordingMode;
      cleanupVoiceUI();
      if (prevMode === 'status' && captured) {
        publishVoiceTranscript(captured);
      }
    };

    try {
      rec.start();
    } catch (_) {
      cleanupVoiceUI();
      showToast('Could not access microphone.');
    }
  }

  function cleanupVoiceUI() {
    state.voiceRecordingMode = null;
    state.recognition = null;
    el.voiceStatusBtn.classList.remove('is-recording');
    el.voiceChatBtn.classList.remove('is-recording');
    el.voiceBtnTitle.textContent = 'Speak Status Update';
    el.voiceBtnSub.textContent = 'Tap to speak, tap again to publish';
    el.voicePreviewBox.classList.add('hidden');
  }

  // ---------- UI Rendering ----------
  function setConnectionState(status) {
    state.connection = status;
    el.connDot.className = 'conn-dot';
    if (status === 'connected') {
      el.connDot.classList.add('is-online');
      el.connLabel.textContent = 'Synced';
    } else if (status === 'connecting' || status === 'reconnecting') {
      el.connDot.classList.add('is-connecting');
      el.connLabel.textContent = status === 'connecting' ? 'Connecting' : 'Reconnecting';
    } else {
      el.connLabel.textContent = 'Offline';
    }
  }

  function getFriendPeer() {
    for (const [id, peer] of state.peers.entries()) {
      if (id !== state.profile.userId) return peer;
    }
    return null;
  }

  function formatStatusLabel(s) {
    const map = {
      online: 'Online',
      idle: 'Idle',
      afk: 'AFK',
      busy: 'Busy',
      out: 'Out',
      offline: 'Offline',
    };
    return map[s] || 'Offline';
  }

  function renderFriendCard() {
    const friend = getFriendPeer();
    if (!friend) {
      el.friendAvatar.textContent = '--';
      el.friendName.textContent = 'Waiting for friend';
      el.chatHeaderTitle.textContent = 'Direct Channel';
      el.friendStatusDot.className = 'status-dot status-offline';
      el.friendStatusBadge.textContent = 'Offline';
      el.friendLocation.textContent = 'Not connected yet';
      el.friendNote.textContent = `Share room code ${state.profile.roomCode.toUpperCase()} so your friend can sync with you.`;
      el.friendVoiceTag.classList.add('hidden');
      el.friendReturnTimer.classList.add('hidden');
      el.friendLastSeen.textContent = 'Last seen --';
      return;
    }

    const initials = friend.display_name
      .split(/\s+/)
      .map((w) => w[0] || '')
      .join('')
      .slice(0, 2)
      .toUpperCase();

    el.friendAvatar.textContent = initials || 'FR';
    el.friendName.textContent = friend.display_name;
    el.chatHeaderTitle.textContent = friend.display_name;
    el.friendStatusDot.className = `status-dot status-${friend.status}`;
    el.friendStatusBadge.textContent = formatStatusLabel(friend.status);
    el.friendLocation.textContent = friend.location || 'No location';
    el.friendNote.textContent = friend.custom_note || 'No active note.';
    el.friendVoiceTag.classList.toggle('hidden', !friend.updated_via_voice);
    el.friendLastSeen.textContent =
      friend.status === 'offline'
        ? `Last seen ${formatTimeShort(friend.last_seen)}`
        : `Updated ${formatTimeShort(friend.last_seen)}`;

    updateFriendReturnCountdown();
  }

  function updateFriendReturnCountdown() {
    const friend = getFriendPeer();
    if (!friend || !friend.return_at) {
      el.friendReturnTimer.classList.add('hidden');
      return;
    }
    const diffMs = new Date(friend.return_at).getTime() - Date.now();
    if (diffMs <= 0) {
      el.friendReturnTimer.classList.add('hidden');
      return;
    }
    el.friendReturnTimer.textContent = `Back in ${formatCountdown(diffMs)}`;
    el.friendReturnTimer.classList.remove('hidden');
  }

  function renderMessages() {
    const hasMessages = state.messages.length > 0;
    el.chatEmptyState.classList.toggle('hidden', hasMessages);

    const existingRows = el.messageList.querySelectorAll('.msg-row');
    existingRows.forEach((n) => n.remove());

    for (const msg of state.messages) {
      const isMe = msg.sender_id === state.profile.userId;
      const row = document.createElement('div');
      row.className = `msg-row ${isMe ? 'is-me' : 'is-peer'}`;

      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';
      bubble.textContent = msg.body;

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      const timeStr = formatTimeShort(msg.timestamp);
      const readByOther = (msg.read_by || []).some((id) => id !== msg.sender_id);
      meta.textContent = isMe ? `${timeStr} · ${readByOther ? 'Read' : 'Sent'}` : `${msg.sender_name} · ${timeStr}`;

      row.appendChild(bubble);
      row.appendChild(meta);
      el.messageList.appendChild(row);
    }

    el.messageList.scrollTop = el.messageList.scrollHeight;
  }

  function renderSchedules() {
    const sorted = [...state.schedules].sort(
      (a, b) => new Date(a.scheduled_for).getTime() - new Date(b.scheduled_for).getTime()
    );
    el.plansEmptyState.classList.toggle('hidden', sorted.length > 0);
    el.scheduleList.querySelectorAll('.plan-card').forEach((n) => n.remove());

    for (const sched of sorted) {
      const card = document.createElement('article');
      card.className = 'plan-card';
      card.dataset.scheduleId = sched.id;

      const diffMs = new Date(sched.scheduled_for).getTime() - Date.now();
      if (diffMs <= 0 && sched.status !== 'declined' && sched.status !== 'cancelled') {
        card.classList.add('is-due');
      }

      const top = document.createElement('div');
      top.className = 'plan-top';

      const title = document.createElement('h3');
      title.className = 'plan-title';
      title.textContent = sched.title;

      const badge = document.createElement('span');
      badge.className = `plan-status-tag ${sched.status === 'accepted' ? 'is-accepted' : ''}`;
      badge.textContent = sched.status;

      top.appendChild(title);
      top.appendChild(badge);

      const countdown = document.createElement('div');
      countdown.className = 'plan-countdown';
      countdown.dataset.countdownFor = sched.id;
      countdown.textContent = diffMs > 0 ? formatCountdown(diffMs) : 'TIME REACHED';

      const sub = document.createElement('div');
      sub.className = 'plan-sub';
      sub.textContent = `${formatDateTimeShort(sched.scheduled_for)} · by ${sched.created_by_name}${sched.note ? ` — ${sched.note}` : ''}`;

      const actions = document.createElement('div');
      actions.className = 'plan-actions';

      const isMine = sched.created_by === state.profile.userId;
      if (!isMine && sched.status !== 'accepted') {
        actions.appendChild(makeActionBtn('Accept', 'btn-white-sm', () => respondSchedule(sched.id, 'accepted', null)));
      }
      actions.appendChild(makeActionBtn('+10m', 'mini-pill', () => respondSchedule(sched.id, 'snoozed', 10)));
      if (!isMine && sched.status !== 'declined') {
        actions.appendChild(makeActionBtn('Decline', 'mini-pill', () => respondSchedule(sched.id, 'declined', null)));
      }
      actions.appendChild(makeActionBtn('Remove', 'mini-pill', () => cancelSchedule(sched.id)));

      card.appendChild(top);
      card.appendChild(countdown);
      card.appendChild(sub);
      card.appendChild(actions);
      el.scheduleList.appendChild(card);
    }
  }

  function makeActionBtn(label, cls, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  async function createSchedule(title, note, scheduledDate) {
    const iso = scheduledDate.toISOString();
    if (isTauri) {
      try {
        await tauriInvoke('create_schedule', { title, note, scheduledFor: iso });
        return;
      } catch (_) {}
    }
    wsSend({ type: 'create_schedule', title, note, scheduled_for: iso });
  }

  async function respondSchedule(scheduleId, status, snoozeMinutes) {
    if (isTauri) {
      try {
        await tauriInvoke('respond_schedule', { scheduleId, status, snoozeMinutes });
        return;
      } catch (_) {}
    }
    wsSend({ type: 'respond_schedule', schedule_id: scheduleId, status, snooze_minutes: snoozeMinutes });
  }

  async function cancelSchedule(scheduleId) {
    if (isTauri) {
      try {
        await tauriInvoke('cancel_schedule', { scheduleId });
        return;
      } catch (_) {}
    }
    wsSend({ type: 'cancel_schedule', schedule_id: scheduleId });
  }

  async function sendNudge() {
    if (isTauri) {
      try {
        await tauriInvoke('send_nudge', { reason: 'Checking in' });
        showToast('Ping sent to your friend');
        return;
      } catch (_) {}
    }
    wsSend({ type: 'nudge', reason: 'Checking in' });
    showToast('Ping sent to your friend');
  }

  function syncMyControlsUI() {
    el.statusChips.forEach((b) => b.classList.toggle('is-active', b.dataset.status === state.myStatus));
    el.locationChips.forEach((b) => b.classList.toggle('is-active', b.dataset.loc === state.myLocation));
    el.customNoteInput.value = state.myNote;
  }

  // ---------- Timers, Auto-Idle & Utilities ----------
  function tickCountdowns() {
    updateFriendReturnCountdown();

    for (const sched of state.schedules) {
      const node = document.querySelector(`[data-countdown-for="${sched.id}"]`);
      const diffMs = new Date(sched.scheduled_for).getTime() - Date.now();
      if (node) {
        node.textContent = diffMs > 0 ? formatCountdown(diffMs) : 'TIME REACHED';
      }
      if (
        diffMs <= 0 &&
        diffMs > -60000 &&
        sched.status !== 'declined' &&
        !state.firedScheduleAlerts.has(sched.id)
      ) {
        state.firedScheduleAlerts.add(sched.id);
        playTone(820, 0.22);
        showToast(`Scheduled plan reached: ${sched.title}`);
        renderSchedules();
      }
    }

    // Auto-Idle check
    const idleLimitMs = Math.max(1, Number(state.profile.idleMinutes || 5)) * 60000;
    if (state.myStatus === 'online' && Date.now() - state.lastActivityMs > idleLimitMs) {
      state.myStatus = 'idle';
      state.autoIdleTriggered = true;
      syncMyControlsUI();
      publishPresence(false);
    }
  }

  function recordUserActivity() {
    state.lastActivityMs = Date.now();
    if (state.autoIdleTriggered && state.myStatus === 'idle') {
      state.autoIdleTriggered = false;
      state.myStatus = 'online';
      syncMyControlsUI();
      publishPresence(false);
    }
  }

  function formatCountdown(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  }

  function formatTimeShort(iso) {
    if (!iso) return '--';
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatDateTimeShort(iso) {
    const d = new Date(iso);
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function toLocalInputValue(date) {
    const off = date.getTimezoneOffset();
    const local = new Date(date.getTime() - off * 60000);
    return local.toISOString().slice(0, 16);
  }

  function playTone(freq, duration) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + duration);
    } catch (_) {}
  }

  function showToast(text) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = text;
    el.toastStack.appendChild(t);
    setTimeout(() => t.remove(), 3400);
  }

  // ---------- Event Wiring ----------
  el.statusChips.forEach((btn) => {
    btn.addEventListener('click', () => {
      state.autoIdleTriggered = false;
      state.myStatus = btn.dataset.status;
      syncMyControlsUI();
      publishPresence(false);
    });
  });

  el.locationChips.forEach((btn) => {
    btn.addEventListener('click', () => {
      state.myLocation = btn.dataset.loc;
      syncMyControlsUI();
      publishPresence(false);
    });
  });

  el.returnPills.forEach((btn) => {
    btn.addEventListener('click', () => {
      const mins = Number(btn.dataset.return);
      state.myReturnAt = mins > 0 ? new Date(Date.now() + mins * 60000) : null;
      el.returnPills.forEach((p) => p.classList.toggle('is-active', p === btn && mins > 0));
      publishPresence(false);
      showToast(mins > 0 ? `Return timer set for ${mins} min` : 'Return timer cleared');
    });
  });

  el.customStatusForm.addEventListener('submit', (e) => {
    e.preventDefault();
    state.myNote = el.customNoteInput.value.trim();
    publishPresence(false);
    showToast('Status note updated');
  });

  el.voiceStatusBtn.addEventListener('click', () => startOrStopVoice('status'));
  el.voiceChatBtn.addEventListener('click', () => startOrStopVoice('chat'));
  el.nudgeFriendBtn.addEventListener('click', sendNudge);

  el.chatComposer.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.chatInput.value.trim();
    if (!text) return;
    el.chatInput.value = '';
    sendChat(text);
    if (state.isTypingSent) {
      state.isTypingSent = false;
      sendTyping(false);
    }
  });

  el.chatInput.addEventListener('input', () => {
    if (!state.isTypingSent) {
      state.isTypingSent = true;
      sendTyping(true);
    }
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => {
      state.isTypingSent = false;
      sendTyping(false);
    }, 1800);
  });

  el.togglePlansDrawerBtn.addEventListener('click', () => {
    el.plansRail.classList.toggle('is-open');
  });

  el.toggleNewPlanBtn.addEventListener('click', () => {
    el.newPlanForm.classList.toggle('hidden');
    if (!el.newPlanForm.classList.contains('hidden')) {
      el.planTimeInput.value = toLocalInputValue(new Date(Date.now() + 30 * 60000));
      el.planTitleInput.focus();
    }
  });

  el.cancelPlanFormBtn.addEventListener('click', () => {
    el.newPlanForm.classList.add('hidden');
  });

  el.quickTimeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const mins = Number(btn.dataset.offsetMin);
      el.planTimeInput.value = toLocalInputValue(new Date(Date.now() + mins * 60000));
    });
  });

  el.newPlanForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = el.planTitleInput.value.trim();
    const timeVal = el.planTimeInput.value;
    const note = el.planNoteInput.value.trim();
    if (!title || !timeVal) return;
    const targetDate = new Date(timeVal);
    if (isNaN(targetDate.getTime())) return;
    await createSchedule(title, note, targetDate);
    el.planTitleInput.value = '';
    el.planNoteInput.value = '';
    el.newPlanForm.classList.add('hidden');
    showToast('Plan synced to your friend');
  });

  // Settings Modal
  function openSettings() {
    el.displayNameInput.value = state.profile.displayName || '';
    el.roomCodeInput.value = state.profile.roomCode || 'VESPER-01';
    el.serverUrlInput.value = state.profile.wsUrl || defaultWsUrl;
    el.accessTokenInput.value = state.profile.accessToken || '';
    el.cfTokenInput.value = state.profile.cfToken || '';
    el.cfTestResult.classList.add('hidden');
    el.serverTestResult.classList.add('hidden');
    el.idleMinutesInput.value = state.profile.idleMinutes || 5;
    el.settingsModal.classList.remove('hidden');
  }

  el.openSettingsBtn.addEventListener('click', openSettings);
  el.closeSettingsBtn.addEventListener('click', () => el.settingsModal.classList.add('hidden'));

  el.settingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    state.profile.displayName = el.displayNameInput.value.trim() || 'User';
    state.profile.roomCode = (el.roomCodeInput.value.trim() || 'VESPER-01').toUpperCase();
    state.profile.wsUrl = el.serverUrlInput.value.trim() || defaultWsUrl;
    state.profile.accessToken = el.accessTokenInput.value.trim();
    state.profile.cfToken = el.cfTokenInput.value.trim();
    state.profile.idleMinutes = Math.max(1, Number(el.idleMinutesInput.value || 5));
    saveProfile(state.profile);
    el.settingsModal.classList.add('hidden');
    connectToServer();
    showToast('Connected to room ' + state.profile.roomCode);
  });


  function setTestBadge(node, ok, text) {
    node.textContent = text;
    node.classList.remove('hidden', 'is-ok', 'is-err');
    node.classList.add(ok ? 'is-ok' : 'is-err');
  }

  el.testCfTokenBtn.addEventListener('click', async () => {
    const token = el.cfTokenInput.value.trim();
    if (!token) {
      setTestBadge(el.cfTestResult, false, 'Paste a Cloudflare API token first.');
      return;
    }
    el.cfTestResult.textContent = 'Verifying token with Cloudflare...';
    el.cfTestResult.classList.remove('hidden', 'is-ok', 'is-err');

    try {
      let res;
      if (isTauri) {
        res = await tauriInvoke('verify_cloudflare_token', { token });
      } else {
        const resp = await fetch('/api/verify-cf-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        res = await resp.json();
      }
      if (res && res.valid) {
        state.profile.cfToken = token;
        saveProfile(state.profile);
        setTestBadge(el.cfTestResult, true, `Valid (${res.status}): ${res.message}`);
      } else {
        setTestBadge(el.cfTestResult, false, `Failed (${res?.status || 'invalid'}): ${res?.message || 'Check token'}`);
      }
    } catch (err) {
      setTestBadge(el.cfTestResult, false, `Verify error: ${err.message || err}`);
    }
  });

  el.testServerBtn.addEventListener('click', async () => {
    const rawUrl = el.serverUrlInput.value.trim();
    const room = (el.roomCodeInput.value.trim() || 'VESPER-01').toUpperCase();
    const accessToken = el.accessTokenInput.value.trim();
    if (!rawUrl) {
      setTestBadge(el.serverTestResult, false, 'Enter a Server URL first.');
      return;
    }
    el.serverTestResult.textContent = 'Testing WebSocket handshake...';
    el.serverTestResult.classList.remove('hidden', 'is-ok', 'is-err');

    try {
      const wsEndpoint = buildEndpointUrl(rawUrl, room, accessToken);
      const started = performance.now();
      await new Promise((resolve, reject) => {
        const probe = new WebSocket(wsEndpoint);
        const timeout = setTimeout(() => {
          try { probe.close(); } catch (_) {}
          reject(new Error('Connection timed out (5s)'));
        }, 5000);
        probe.onopen = () => {
          clearTimeout(timeout);
          probe.close();
          resolve();
        };
        probe.onerror = () => {
          clearTimeout(timeout);
          reject(new Error('WebSocket rejected or unreachable'));
        };
      });
      const ms = Math.round(performance.now() - started);
      setTestBadge(el.serverTestResult, true, `Connected OK (${ms}ms) — Ready to chat`);
    } catch (err) {
      setTestBadge(el.serverTestResult, false, err.message || 'Server unreachable');
    }
  });

  ['mousemove', 'keydown', 'mousedown', 'touchstart'].forEach((ev) => {
    window.addEventListener(ev, recordUserActivity, { passive: true });
  });

  // Boot
  (async () => {
    await initTransport();
    syncMyControlsUI();
    setInterval(tickCountdowns, 1000);
    if (!state.profile.displayName) {
      openSettings();
    } else {
      connectToServer();
    }
  })();
})();
