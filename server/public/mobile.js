'use strict';

(() => {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  const connectScreen = document.getElementById('connect-screen');
  const viewerScreen = document.getElementById('viewer-screen');
  const modeHint = document.getElementById('mode-hint');
  const targetIdField = document.getElementById('target-id-field');
  const serverSecretField = document.getElementById('server-secret-field');
  const inputTargetId = document.getElementById('input-target-id');
  const inputPassword = document.getElementById('input-password');
  const inputSecret = document.getElementById('input-secret');
  const connectForm = document.getElementById('mobile-connect-form');
  const mobileError = document.getElementById('mobile-error');
  const recentList = document.getElementById('recent-list');
  const btnInstallPwa = document.getElementById('btn-install-pwa');
  const mobileHeader = document.getElementById('mobile-header');

  const viewerHostName = document.getElementById('viewer-host-name');
  const viewerStats = document.getElementById('viewer-stats');
  const viewerMonitor = document.getElementById('viewer-monitor');
  const btnTouchMode = document.getElementById('btn-touch-mode');
  const btnZoom = document.getElementById('btn-zoom');
  const btnKeyboard = document.getElementById('btn-keyboard');
  const btnViewerDisconnect = document.getElementById('btn-viewer-disconnect');
  const touchStage = document.getElementById('touch-stage');
  const viewerVideo = document.getElementById('viewer-video');
  const viewerCanvas = document.getElementById('viewer-canvas');
  const virtualCursor = document.getElementById('virtual-cursor');
  const viewerOverlay = document.getElementById('viewer-overlay');
  const viewerOverlayTitle = document.getElementById('viewer-overlay-title');
  const viewerOverlaySub = document.getElementById('viewer-overlay-sub');
  const btnOverlayCancel = document.getElementById('btn-overlay-cancel');
  const kbdSink = document.getElementById('mobile-kbd-sink');
  const btnRightClick = document.getElementById('btn-right-click');

  let hostInfo = { mode: 'signaling', deviceId: '', deviceName: '' };
  let ws = null;
  let pc = null;
  let controlCh = null;
  let pointerCh = null;
  let sessionId = '';
  let targetId = '';
  let myId = `9${Math.floor(10000000 + Math.random() * 89999999)}`;
  let currentPassword = '';
  let trackpadMode = true;
  let zoomLevel = 1;
  let cursorNorm = { nx: 0.5, ny: 0.5 };
  let relayMode = false;
  let userCancelled = false;
  let startTime = 0;
  let lastRttMs = null;
  let uptimeTimer = null;
  let pingTimer = null;
  let iceFallbackTimer = null;
  let reconnectTimer = null;
  let pendingIceCandidates = [];
  let deferredInstallPrompt = null;
  const stickyMods = new Set();

  // PWA install prompt
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev;
    btnInstallPwa.hidden = false;
  });

  btnInstallPwa.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    btnInstallPwa.hidden = true;
  });

  // Detect whether we are served by a LAN desktop host or a cloud signaling server
  fetch('/api/info')
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => {
      if (info && info.mode === 'lan-host') {
        hostInfo = info;
        targetIdField.hidden = true;
        serverSecretField.hidden = true;
        modeHint.textContent = `Direct LAN Host detected: ${info.deviceName} (${formatId(info.deviceId)})`;
      }
    })
    .catch(() => {});

  function formatId(d) {
    return String(d || '').replace(/\D+/g, '').replace(/(\d{3})(?=\d)/g, '$1 ').trim();
  }

  function loadRecents() {
    try {
      return JSON.parse(localStorage.getItem('deskflow_recent') || '[]');
    } catch {
      return [];
    }
  }

  function saveRecent(entry) {
    const list = loadRecents().filter((x) => x.id !== entry.id);
    list.unshift(entry);
    localStorage.setItem('deskflow_recent', JSON.stringify(list.slice(0, 10)));
    renderRecents();
  }

  function renderRecents() {
    const list = loadRecents();
    recentList.innerHTML = '';
    if (list.length === 0) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = 'Your recent computers will appear here for 1-tap connect.';
      recentList.appendChild(p);
      return;
    }
    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'recent-row';
      const info = document.createElement('div');
      const name = document.createElement('div');
      name.style.fontWeight = '600';
      name.textContent = item.name || formatId(item.id);
      const sub = document.createElement('div');
      sub.className = 'hint mono';
      sub.textContent = formatId(item.id);
      info.append(name, sub);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-primary';
      btn.textContent = 'Connect';
      btn.addEventListener('click', () => {
        inputTargetId.value = formatId(item.id);
        startConnect(item.id, inputPassword.value);
      });
      row.append(info, btn);
      recentList.appendChild(row);
    }
  }
  renderRecents();

  connectForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const id = hostInfo.mode === 'lan-host'
      ? hostInfo.deviceId
      : inputTargetId.value.replace(/\D+/g, '');
    if (id.length < 6) {
      showErr('Enter a valid 9-digit DeskFlow ID.');
      return;
    }
    startConnect(id, inputPassword.value);
  });

  function showErr(msg) {
    mobileError.textContent = msg;
    mobileError.hidden = false;
  }

  function startConnect(id, password) {
    mobileError.hidden = true;
    targetId = id;
    currentPassword = password || '';
    userCancelled = false;
    sessionId = `mob-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    startTime = Date.now();

    mobileHeader.hidden = true;
    connectScreen.hidden = true;
    viewerScreen.hidden = false;
    viewerOverlay.hidden = false;
    viewerOverlayTitle.textContent = 'Connecting...';
    viewerOverlaySub.textContent = 'Reaching your desktop';
    viewerHostName.textContent = hostInfo.deviceName || formatId(id);

    openWebSocket();
  }

  function openWebSocket() {
    cleanupSession(false);
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.onopen = () => {
      if (hostInfo.mode === 'lan-host') {
        ws.send(JSON.stringify({
          type: 'connect-request',
          targetId,
          fromId: myId,
          sessionId,
          authMode: currentPassword ? 'unattended' : 'interactive',
        }));
      } else {
        ws.send(JSON.stringify({
          type: 'register',
          deviceId: myId,
          name: 'Mobile Viewer',
          platform: 'mobile',
          unattendedEnabled: false,
          serverSecret: inputSecret.value || '',
        }));
      }
    };

    ws.onmessage = async (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (msg.type === 'registered') {
        ws.send(JSON.stringify({
          type: 'connect-request',
          targetId,
          sessionId,
          authMode: currentPassword ? 'unattended' : 'interactive',
        }));
        return;
      }

      if (msg.type === 'register-error' || msg.type === 'connect-reject' || msg.type === 'connect-error') {
        endToHome(msg.message || 'Connection failed.');
        return;
      }

      if (msg.type === 'auth-challenge') {
        if (!currentPassword) {
          const entered = window.prompt(`Enter password for ${msg.hostName || formatId(targetId)}:`);
          if (!entered) {
            endToHome('Password cancelled.');
            return;
          }
          currentPassword = entered;
        }
        const derived = window.DeskFlowCrypto.pbkdf2Sha256Hex(currentPassword, msg.salt, 20000, 32);
        const signature = window.DeskFlowCrypto.hmacSha256Hex(derived, msg.nonce);
        ws.send(JSON.stringify({
          type: 'auth-response',
          targetId,
          sessionId,
          signature,
        }));
        return;
      }

      if (msg.type === 'connect-accept') {
        viewerHostName.textContent = msg.hostName || formatId(targetId);
        saveRecent({ id: targetId, name: msg.hostName || formatId(targetId) });
        viewerMonitor.innerHTML = '';
        (msg.displays || []).forEach((d) => {
          const opt = document.createElement('option');
          opt.value = d.id;
          opt.textContent = `Display ${d.index}`;
          if (String(d.id) === String(msg.activeDisplayId)) opt.selected = true;
          viewerMonitor.appendChild(opt);
        });
        await startWebRTC();
        return;
      }

      if (msg.type === 'webrtc-answer' && pc && msg.sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        while (pendingIceCandidates.length > 0) {
          const cand = pendingIceCandidates.shift();
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch {
            // ignore
          }
        }
        return;
      }

      if (msg.type === 'webrtc-ice' && msg.candidate) {
        if (!pc || !pc.remoteDescription) {
          pendingIceCandidates.push(msg.candidate);
          return;
        }
        try {
          await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {
          // ignore
        }
        return;
      }

      if (msg.type === 'relay-frame' && msg.dataUrl) {
        renderRelayFrame(msg.dataUrl);
        return;
      }

      if (msg.type === 'relay-control' && msg.payload?.t === 'pong') {
        lastRttMs = Math.max(1, Math.round(performance.now() - msg.payload.ts));
        return;
      }

      if (msg.type === 'session-end') {
        endToHome('Host ended the session.');
      }
    };

    ws.onclose = () => {
      if (!userCancelled && viewerScreen.hidden === false) {
        viewerOverlay.hidden = false;
        viewerOverlayTitle.textContent = 'Reconnecting...';
        viewerOverlaySub.textContent = 'Connection interrupted, retrying automatically';
        reconnectTimer = setTimeout(() => {
          if (!userCancelled) openWebSocket();
        }, 2500);
      }
    };
  }

  async function startWebRTC() {
    relayMode = false;
    pendingIceCandidates = [];
    viewerVideo.hidden = false;
    viewerCanvas.hidden = true;

    const activateRelay = () => {
      if (relayMode || userCancelled) return;
      relayMode = true;
      viewerVideo.hidden = true;
      viewerCanvas.hidden = false;
      viewerOverlay.hidden = true;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'relay-mode', targetId, sessionId, enabled: true }));
      }
      startTimers();
    };

    clearTimeout(iceFallbackTimer);
    iceFallbackTimer = setTimeout(() => {
      if (!relayMode && !userCancelled) {
        const st = pc ? pc.iceConnectionState : '';
        if (st !== 'connected' && st !== 'completed') activateRelay();
      }
    }, 6000);

    pc = new RTCPeerConnection({
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' },
      ],
    });
    pc.addTransceiver('video', { direction: 'recvonly' });

    controlCh = pc.createDataChannel('control', { ordered: true });
    pointerCh = pc.createDataChannel('pointer', { ordered: false, maxRetransmits: 0 });
    controlCh.onopen = () => startTimers();
    controlCh.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.t === 'pong') {
          lastRttMs = Math.max(1, Math.round(performance.now() - msg.ts));
        }
      } catch {
        // ignore
      }
    };

    pc.ontrack = (ev) => {
      clearTimeout(iceFallbackTimer);
      const stream = (ev.streams && ev.streams[0]) || (ev.track ? new MediaStream([ev.track]) : null);
      if (stream) {
        viewerVideo.srcObject = stream;
        viewerVideo.play().catch(() => {});
      }
      viewerOverlay.hidden = true;
      updateCursorVisual();
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate && ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'webrtc-ice', targetId, sessionId, candidate: ev.candidate }));
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        clearTimeout(iceFallbackTimer);
      } else if (pc.iceConnectionState === 'failed') {
        activateRelay();
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ws.send(JSON.stringify({ type: 'webrtc-offer', targetId, sessionId, sdp: pc.localDescription }));
  }

  function renderRelayFrame(dataUrl) {
    const img = new Image();
    img.onload = () => {
      if (viewerCanvas.width !== img.width || viewerCanvas.height !== img.height) {
        viewerCanvas.width = img.width;
        viewerCanvas.height = img.height;
      }
      viewerCanvas.getContext('2d').drawImage(img, 0, 0);
      viewerOverlay.hidden = true;
    };
    img.src = dataUrl;
  }

  function startTimers() {
    clearInterval(uptimeTimer);
    clearInterval(pingTimer);
    uptimeTimer = setInterval(() => {
      const sec = Math.floor((Date.now() - startTime) / 1000);
      const h = String(Math.floor(sec / 3600)).padStart(2, '0');
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      viewerStats.textContent = `${h}:${m}:${s}${lastRttMs ? ` · ${lastRttMs}ms` : ''}`;
    }, 1000);
    pingTimer = setInterval(() => sendControl({ t: 'ping', ts: performance.now() }), 3000);
  }

  function sendControl(payload) {
    if (relayMode && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'relay-control', targetId, sessionId, payload }));
      return;
    }
    if (controlCh && controlCh.readyState === 'open') {
      controlCh.send(JSON.stringify(payload));
    }
  }

  function sendMove(nx, ny) {
    cursorNorm = {
      nx: Math.min(1, Math.max(0, nx)),
      ny: Math.min(1, Math.max(0, ny)),
    };
    updateCursorVisual();
    const msg = { t: 'move', nx: cursorNorm.nx, ny: cursorNorm.ny };
    if (!relayMode && pointerCh && pointerCh.readyState === 'open') {
      pointerCh.send(JSON.stringify(msg));
    } else {
      sendControl(msg);
    }
  }

  function updateCursorVisual() {
    if (!trackpadMode) {
      virtualCursor.hidden = true;
      return;
    }
    const el = relayMode ? viewerCanvas : viewerVideo;
    const rect = el.getBoundingClientRect();
    const stageRect = touchStage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    virtualCursor.hidden = false;
    virtualCursor.style.left = `${rect.left - stageRect.left + cursorNorm.nx * rect.width}px`;
    virtualCursor.style.top = `${rect.top - stageRect.top + cursorNorm.ny * rect.height}px`;
  }

  // Touch & Trackpad pointer handling
  const activeTouches = new Map();
  let lastTouchPos = null;
  let movedDistance = 0;
  let touchStartTime = 0;
  let twoFingerMoved = false;

  touchStage.addEventListener('pointerdown', (ev) => {
    if (viewerScreen.hidden) return;
    activeTouches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (activeTouches.size === 1) {
      lastTouchPos = { x: ev.clientX, y: ev.clientY };
      movedDistance = 0;
      touchStartTime = Date.now();
      twoFingerMoved = false;
      if (!trackpadMode) {
        const pt = clientToNorm(ev.clientX, ev.clientY);
        if (pt) {
          cursorNorm = pt;
          sendControl({ t: 'down', nx: pt.nx, ny: pt.ny, btn: ev.button || 0 });
        }
      }
    }
  });

  touchStage.addEventListener('pointermove', (ev) => {
    if (!activeTouches.has(ev.pointerId)) return;
    const prev = activeTouches.get(ev.pointerId);
    const dx = ev.clientX - prev.x;
    const dy = ev.clientY - prev.y;
    activeTouches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (activeTouches.size === 2) {
      twoFingerMoved = true;
      sendControl({ t: 'wheel', dx: Math.round(dx * 2), dy: Math.round(dy * 2) });
      return;
    }

    if (activeTouches.size === 1 && lastTouchPos) {
      movedDistance += Math.hypot(dx, dy);
      if (trackpadMode) {
        const rect = touchStage.getBoundingClientRect();
        const sensitivity = 1.35 / zoomLevel;
        sendMove(
          cursorNorm.nx + (dx / Math.max(200, rect.width)) * sensitivity,
          cursorNorm.ny + (dy / Math.max(200, rect.height)) * sensitivity
        );
      } else {
        const pt = clientToNorm(ev.clientX, ev.clientY);
        if (pt) sendMove(pt.nx, pt.ny);
      }
    }
  });

  touchStage.addEventListener('pointerup', (ev) => {
    const countBefore = activeTouches.size;
    activeTouches.delete(ev.pointerId);

    if (trackpadMode) {
      if (countBefore === 2 && !twoFingerMoved) {
        sendControl({ t: 'down', nx: cursorNorm.nx, ny: cursorNorm.ny, btn: 2 });
        sendControl({ t: 'up', nx: cursorNorm.nx, ny: cursorNorm.ny, btn: 2 });
      } else if (countBefore === 1 && movedDistance < 10 && Date.now() - touchStartTime < 350) {
        sendControl({ t: 'down', nx: cursorNorm.nx, ny: cursorNorm.ny, btn: 0 });
        sendControl({ t: 'up', nx: cursorNorm.nx, ny: cursorNorm.ny, btn: 0 });
      }
    } else if (countBefore === 1) {
      const pt = clientToNorm(ev.clientX, ev.clientY) || cursorNorm;
      sendControl({ t: 'up', nx: pt.nx, ny: pt.ny, btn: ev.button || 0 });
    }
  });

  touchStage.addEventListener('pointercancel', (ev) => activeTouches.delete(ev.pointerId));

  function clientToNorm(clientX, clientY) {
    const el = relayMode ? viewerCanvas : viewerVideo;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      nx: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      ny: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
    };
  }

  // Toolbar controls
  btnTouchMode.addEventListener('click', () => {
    trackpadMode = !trackpadMode;
    btnTouchMode.setAttribute('aria-pressed', String(trackpadMode));
    btnTouchMode.textContent = trackpadMode ? 'Trackpad' : 'Direct Tap';
    updateCursorVisual();
  });

  btnZoom.addEventListener('click', () => {
    zoomLevel = zoomLevel === 1 ? 1.6 : zoomLevel === 1.6 ? 2.2 : 1;
    btnZoom.textContent = `${zoomLevel}x`;
    viewerVideo.style.transform = `scale(${zoomLevel})`;
    viewerCanvas.style.transform = `scale(${zoomLevel})`;
  });

  viewerMonitor.addEventListener('change', () => {
    sendControl({ t: 'switch-display', displayId: viewerMonitor.value });
  });

  btnKeyboard.addEventListener('click', () => {
    kbdSink.focus();
  });

  function charToCode(ch) {
    if (/^[a-zA-Z]$/.test(ch)) return `Key${ch.toUpperCase()}`;
    if (/^[0-9]$/.test(ch)) return `Digit${ch}`;
    const map = {
      ' ': 'Space', '.': 'Period', ',': 'Comma', '/': 'Slash', '\\': 'Backslash',
      '-': 'Minus', '=': 'Equal', ';': 'Semicolon', "'": 'Quote', '[': 'BracketLeft',
      ']': 'BracketRight', '`': 'Backquote',
    };
    return map[ch] || '';
  }

  kbdSink.addEventListener('input', () => {
    const val = kbdSink.value;
    if (!val) return;
    for (const ch of val) {
      const code = charToCode(ch);
      const mods = Array.from(stickyMods);
      if (ch >= 'A' && ch <= 'Z' && !mods.includes('shift')) mods.push('shift');
      sendControl({ t: 'key', code, down: true, key: ch, mods });
      sendControl({ t: 'key', code, down: false, key: ch, mods });
    }
    kbdSink.value = '';
  });

  kbdSink.addEventListener('keydown', (ev) => {
    if (ev.key === 'Backspace' || ev.key === 'Enter') {
      ev.preventDefault();
      const code = ev.key === 'Backspace' ? 'Backspace' : 'Enter';
      sendControl({ t: 'key', code, down: true, mods: Array.from(stickyMods) });
      sendControl({ t: 'key', code, down: false, mods: Array.from(stickyMods) });
    }
  });

  document.querySelectorAll('.key-pill[data-code]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.code;
      sendControl({ t: 'key', code, down: true, mods: Array.from(stickyMods) });
      sendControl({ t: 'key', code, down: false, mods: Array.from(stickyMods) });
    });
  });

  document.querySelectorAll('.key-pill[data-mod]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mod = btn.dataset.mod;
      if (stickyMods.has(mod)) {
        stickyMods.delete(mod);
        btn.setAttribute('aria-pressed', 'false');
      } else {
        stickyMods.add(mod);
        btn.setAttribute('aria-pressed', 'true');
      }
    });
  });

  btnRightClick.addEventListener('click', () => {
    sendControl({ t: 'down', nx: cursorNorm.nx, ny: cursorNorm.ny, btn: 2 });
    sendControl({ t: 'up', nx: cursorNorm.nx, ny: cursorNorm.ny, btn: 2 });
  });

  btnViewerDisconnect.addEventListener('click', () => endToHome(''));
  btnOverlayCancel.addEventListener('click', () => endToHome(''));

  function cleanupSession(closeWs = true) {
    clearInterval(uptimeTimer);
    clearInterval(pingTimer);
    clearTimeout(iceFallbackTimer);
    clearTimeout(reconnectTimer);
    pendingIceCandidates = [];
    if (pc) {
      try { pc.close(); } catch {}
      pc = null;
    }
    if (closeWs && ws) {
      try { ws.close(); } catch {}
      ws = null;
    }
    viewerVideo.srcObject = null;
  }

  function endToHome(errMsg) {
    userCancelled = true;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'session-end', targetId, sessionId }));
    }
    cleanupSession(true);
    viewerScreen.hidden = true;
    viewerOverlay.hidden = true;
    connectScreen.hidden = false;
    mobileHeader.hidden = false;
    if (errMsg) showErr(errMsg);
  }
})();
