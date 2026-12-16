'use strict';

class DeskFlowViewer {
  constructor({
    videoEl,
    canvasEl,
    stageEl,
    getConfig,
    sendSignal,
    onRequestPassword,
    onStatusUpdate,
    onDisplaysUpdate,
    onSessionEnded,
  }) {
    this.videoEl = videoEl;
    this.canvasEl = canvasEl;
    this.stageEl = stageEl;
    this.getConfig = getConfig;
    this.sendSignal = sendSignal;
    this.onRequestPassword = onRequestPassword;
    this.onStatusUpdate = onStatusUpdate;
    this.onDisplaysUpdate = onDisplaysUpdate;
    this.onSessionEnded = onSessionEnded;

    this.session = null;
    this.pc = null;
    this.controlChannel = null;
    this.pointerChannel = null;
    this.video444Channel = null;
    this.videoDecoder = null;
    this.wcDecoderCfg = null;
    this.wcNeedsKeyframe = true;
    this.webCodecsActive = false;
    this.nativeDesktopActive = false;
    this.selectedQuality = 'auto';
    this.viewOnly = false;
    this.cursorMode = 'remote';
    this.clipboardEnabled = true;
    this.relayMode = false;

    this.uptimeTimer = null;
    this.pingTimer = null;
    this.iceRestartTimer = null;
    this.iceFallbackTimer = null;
    this.reconnectTimer = null;
    this.pendingIceCandidates = [];
    this.unsubClipboard = null;
    this.startTime = 0;
    this.lastRttMs = null;
    this.lastMoveSentAt = 0;
    this.pendingMove = null;
    this.moveFlushTimer = null;
    this.pointerButtons = new Set();
    this.inputSequence = 0;

    this.bindStageEvents();
  }

  async startSession({ targetSpec, authMode = 'unattended', explicitPassword = '', _reconnectState = null }) {
    this.cleanupConnection(false);

    const sessionId = `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let lanWs = null;

    this.session = {
      sessionId,
      targetSpec,
      authMode,
      password: explicitPassword,
      hostName: targetSpec.label || targetSpec.deviceId || 'Remote PC',
      hostPlatform: 'unknown',
      lanWs: null,
      userCancelled: false,
      connectedOnce: _reconnectState ? _reconnectState.connectedOnce : false,
      reconnectAttempts: _reconnectState ? _reconnectState.reconnectAttempts : 0,
    };

    this.startTime = _reconnectState ? _reconnectState.startTime : Date.now();
    this.onStatusUpdate({
      phase: 'connecting',
      title: 'Connecting...',
      subtitle: targetSpec.mode === 'lan'
        ? `Connecting directly over LAN to ${targetSpec.label}`
        : `Reaching ${targetSpec.label} via signaling server`,
      transportLabel: targetSpec.mode === 'lan' ? 'LAN Direct' : 'P2P WebRTC',
      peerLabel: this.session.hostName,
    });

    if (targetSpec.mode === 'lan') {
      try {
        lanWs = await this.openLanWebSocket(targetSpec.wsUrl);
        this.session.lanWs = lanWs;
      } catch (err) {
        if (!this.session.connectedOnce) {
          this.disconnect(
            false,
            `Could not reach ${targetSpec.label} (${err.message}). Make sure DeskFlow is running on that computer and Windows Firewall / macOS Firewall allows DeskFlow on port 47770.`
          );
          return;
        }
        this.handleConnectionLost(`Could not reach ${targetSpec.label}: ${err.message}`);
        return;
      }
    }

    this.onStatusUpdate({
      phase: 'connecting',
      title: 'Authenticating...',
      subtitle: `Waiting for ${this.session.hostName} to verify session`,
      transportLabel: targetSpec.mode === 'lan' ? 'LAN Direct' : 'P2P WebRTC',
      peerLabel: this.session.hostName,
    });

    this.sendSessionSignal({
      type: 'connect-request',
      targetId: targetSpec.deviceId || 'lan-host',
      sessionId,
      authMode,
    });
  }

  openLanWebSocket(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('LAN connection timed out'));
      }, 5000);

      ws.onopen = () => {
        clearTimeout(timeout);
        resolve(ws);
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Connection refused'));
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          this.handleSignal(msg);
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (this.session && this.session.lanWs === ws && !this.session.userCancelled) {
          this.handleConnectionLost('LAN link interrupted. Reconnecting...');
        }
      };
    });
  }

  sendSessionSignal(payload) {
    if (!this.session) return;
    if (this.session.lanWs && this.session.lanWs.readyState === WebSocket.OPEN) {
      this.session.lanWs.send(JSON.stringify(payload));
      return;
    }
    this.sendSignal(payload);
  }

  async handleSignal(msg) {
    if (!this.session || !msg || !msg.type) return;
    if (msg.sessionId && msg.sessionId !== this.session.sessionId) return;

    switch (msg.type) {
      case 'auth-challenge': {
        this.session.hostName = msg.hostName || this.session.hostName;
        this.session.hostPlatform = msg.hostPlatform || 'unknown';
        const deskKey = this.session.targetSpec.deviceId || this.session.targetSpec.wsUrl;

        let password = this.session.password;
        if (!password) {
          password = await window.deskflow.getDeskPassword(deskKey);
        }
        if (!password) {
          const prompted = await this.onRequestPassword({
            hostName: this.session.hostName,
            deskKey,
          });
          if (!prompted) {
            this.disconnect(true);
            return;
          }
          password = prompted.password;
          this.session.password = password;
          this.session.savePasswordChoice = prompted.save;
        }

        const signature = await window.deskflow.signAuthChallenge(
          msg.nonce,
          msg.salt,
          password,
          msg.alg || 'pbkdf2'
        );
        this.sendSessionSignal({
          type: 'auth-response',
          targetId: this.session.targetSpec.deviceId || 'lan-host',
          sessionId: this.session.sessionId,
          signature,
        });
        break;
      }

      case 'connect-reject': {
        if (msg.code === 'BAD_PASSWORD') {
          this.session.password = '';
          const deskKey = this.session.targetSpec.deviceId || this.session.targetSpec.wsUrl;
          await window.deskflow.saveDesk({ target: deskKey, password: null });
          // Re-prompt cleanly
          const prompted = await this.onRequestPassword({
            hostName: this.session.hostName,
            deskKey,
            errorText: 'Incorrect password. Please try again.',
          });
          if (prompted) {
            this.session.password = prompted.password;
            this.session.savePasswordChoice = prompted.save;
            this.sendSessionSignal({
              type: 'connect-request',
              targetId: this.session.targetSpec.deviceId || 'lan-host',
              sessionId: this.session.sessionId,
              authMode: 'unattended',
            });
            return;
          }
        }
        this.disconnect(true, msg.message || 'Connection rejected.');
        break;
      }

      case 'connect-error': {
        if (this.session.connectedOnce && !this.session.userCancelled) {
          this.handleConnectionLost(msg.message || 'Host temporarily unreachable. Retrying...');
        } else {
          this.handleConnectionLost(msg.message || 'Could not connect.');
        }
        break;
      }

      case 'connect-accept': {
        this.session.hostName = msg.hostName || this.session.hostName;
        this.session.hostPlatform = msg.hostPlatform || 'unknown';
        this.session.connectedOnce = true;
        this.session.reconnectAttempts = 0;

        const deskKey = this.session.targetSpec.deviceId || this.session.targetSpec.wsUrl;
        await window.deskflow.saveDesk({
          target: deskKey,
          label: this.session.hostName,
          platform: this.session.hostPlatform,
          password: this.session.savePasswordChoice ? this.session.password : undefined,
        });

        this.onDisplaysUpdate(msg.displays || [], msg.activeDisplayId);
        await this.startWebRTC();
        break;
      }

      case 'webrtc-answer': {
        if (!this.pc || !msg.sdp) return;
        await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        while (this.pendingIceCandidates.length > 0) {
          const cand = this.pendingIceCandidates.shift();
          try {
            await this.pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch {
            // ignore
          }
        }
        break;
      }

      case 'webrtc-ice': {
        if (!msg.candidate) return;
        if (!this.pc || !this.pc.remoteDescription) {
          this.pendingIceCandidates.push(msg.candidate);
          return;
        }
        try {
          await this.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {
          // ignore
        }
        break;
      }

      case 'relay-frame': {
        this.renderRelayFrame(msg.dataUrl);
        break;
      }

      case 'relay-control': {
        this.handleIncomingControl(msg.payload);
        break;
      }

      case 'session-end': {
        this.disconnect(true, 'Remote host ended the session.');
        break;
      }

      default:
        break;
    }
  }

  async startWebRTC() {
    const cfg = this.getConfig();
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // ignore
      }
    }

    this.relayMode = false;
    this.pendingIceCandidates = [];
    this.videoEl.hidden = false;
    this.canvasEl.hidden = true;

    this.onStatusUpdate({
      phase: 'connecting',
      title: 'Starting Video Stream...',
      subtitle: `Negotiating WebRTC with ${this.session.hostName}`,
      transportLabel: this.session.targetSpec.mode === 'lan' ? 'LAN Direct' : 'P2P WebRTC',
      peerLabel: this.session.hostName,
    });

    const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
    this.pc = pc;

    // If P2P UDP is blocked by Windows Firewall / symmetric NAT, fall back to WS Relay after 6s
    clearTimeout(this.iceFallbackTimer);
    this.iceFallbackTimer = setTimeout(() => {
      if (this.session && !this.session.userCancelled && !this.relayMode) {
        const st = this.pc ? this.pc.iceConnectionState : '';
        if (st !== 'connected' && st !== 'completed') {
          this.activateRelayFallback();
        }
      }
    }, 6000);

    const videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
    if (typeof videoTransceiver.setCodecPreferences === 'function' && typeof RTCRtpReceiver.getCapabilities === 'function') {
      try {
        const caps = RTCRtpReceiver.getCapabilities('video');
        if (caps && Array.isArray(caps.codecs)) {
          const scoreCodec = (c) => {
            const m = (c.mimeType || '').toLowerCase();
            const fmtp = (c.sdpFmtpLine || '').toLowerCase();
            if (m === 'video/h264') {
              if (fmtp.includes('profile-level-id=42e0')) return 100;
              return 95;
            }
            if (m === 'video/vp8') return 90;
            if (m === 'video/vp9') return 80;
            if (m === 'video/av1') return 70;
            return 10;
          };
          const sorted = [...caps.codecs].sort((a, b) => scoreCodec(b) - scoreCodec(a));
          if (sorted.length > 0) {
            videoTransceiver.setCodecPreferences(sorted);
          }
        }
      } catch {
        // ignore if unsupported
      }
    }

    const controlCh = pc.createDataChannel('control', { ordered: true });
    const pointerCh = pc.createDataChannel('pointer', { ordered: false, maxRetransmits: 0 });
    const video444Ch = pc.createDataChannel('video444', { ordered: true });
    video444Ch.binaryType = 'arraybuffer';
    this.controlChannel = controlCh;
    this.pointerChannel = pointerCh;
    this.video444Channel = video444Ch;

    video444Ch.onmessage = (ev) => {
      if (this.webCodecsActive && ev.data instanceof ArrayBuffer) {
        this.handleWebCodecsChunk(ev.data);
      }
    };

    controlCh.onopen = () => {
      this.updateVideoPresentation();
      this.sendControl({ t: 'set-quality', quality: this.selectedQuality });
      this.startHeartbeatAndClipboard();
    };
    controlCh.onmessage = (ev) => {
      try {
        this.handleIncomingControl(JSON.parse(ev.data));
      } catch {
        // ignore
      }
    };

    pc.ontrack = (ev) => {
      clearTimeout(this.iceFallbackTimer);
      if (ev.receiver) {
        try {
          if ('playoutDelayHint' in ev.receiver) ev.receiver.playoutDelayHint = 0;
          if ('jitterBufferTarget' in ev.receiver) ev.receiver.jitterBufferTarget = 0;
        } catch {
          // ignore
        }
      }
      const stream = (ev.streams && ev.streams[0]) || (ev.track ? new MediaStream([ev.track]) : null);
      if (stream) {
        this.videoEl.disablePictureInPicture = true;
        this.videoEl.srcObject = stream;
        this.videoEl.play().catch(() => {});
      }
      this.stageEl.classList.toggle('remote-cursor-active', this.cursorMode === 'remote' && !this.viewOnly);
      this.onStatusUpdate({
        phase: 'connected',
        transportLabel: this.session.targetSpec.mode === 'lan' ? 'LAN P2P' : 'P2P WebRTC',
        peerLabel: this.session.hostName,
      });
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSessionSignal({
          type: 'webrtc-ice',
          targetId: this.session.targetSpec.deviceId || 'lan-host',
          sessionId: this.session.sessionId,
          candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
          },
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (!this.session || this.session.userCancelled) return;
      const state = pc.iceConnectionState;

      if (state === 'connected' || state === 'completed') {
        clearTimeout(this.iceRestartTimer);
        clearTimeout(this.iceFallbackTimer);
        this.onStatusUpdate({
          phase: 'connected',
          transportLabel: this.session.targetSpec.mode === 'lan' ? 'LAN P2P' : 'P2P WebRTC',
          peerLabel: this.session.hostName,
        });
      } else if (state === 'disconnected') {
        clearTimeout(this.iceRestartTimer);
        this.iceRestartTimer = setTimeout(() => {
          this.triggerIceRestart();
        }, 3500);
      } else if (state === 'failed') {
        // Switch automatically to WebSocket Frame Relay Fallback so session stays alive!
        this.activateRelayFallback();
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    this.sendSessionSignal({
      type: 'webrtc-offer',
      targetId: this.session.targetSpec.deviceId || 'lan-host',
      sessionId: this.session.sessionId,
      sdp: {
        type: pc.localDescription.type,
        sdp: pc.localDescription.sdp,
      },
    });
  }

  async triggerIceRestart() {
    if (!this.pc || !this.session || this.session.userCancelled) return;
    try {
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      this.sendSessionSignal({
        type: 'webrtc-offer',
        targetId: this.session.targetSpec.deviceId || 'lan-host',
        sessionId: this.session.sessionId,
        sdp: {
          type: this.pc.localDescription.type,
          sdp: this.pc.localDescription.sdp,
        },
      });
    } catch {
      this.activateRelayFallback();
    }
  }

  activateRelayFallback() {
    if (!this.session || this.relayMode) return;
    this.relayMode = true;
    this.videoEl.hidden = true;
    this.canvasEl.hidden = false;

    this.sendSessionSignal({
      type: 'relay-mode',
      targetId: this.session.targetSpec.deviceId || 'lan-host',
      sessionId: this.session.sessionId,
      enabled: true,
    });

    this.startHeartbeatAndClipboard();
    this.onStatusUpdate({
      phase: 'connected',
      transportLabel: 'WS Relay Fallback',
      peerLabel: this.session.hostName,
    });
  }

  renderRelayFrame(dataUrl) {
    if (!dataUrl || !this.canvasEl) return;
    const img = new Image();
    img.onload = () => {
      if (this.canvasEl.width !== img.width || this.canvasEl.height !== img.height) {
        this.canvasEl.width = img.width;
        this.canvasEl.height = img.height;
      }
      const ctx = this.canvasEl.getContext('2d');
      ctx.drawImage(img, 0, 0);
    };
    img.src = dataUrl;
  }

  startHeartbeatAndClipboard() {
    clearInterval(this.uptimeTimer);
    clearInterval(this.pingTimer);

    this.uptimeTimer = setInterval(() => {
      if (!this.session) return;
      const elapsedSec = Math.floor((Date.now() - this.startTime) / 1000);
      const h = String(Math.floor(elapsedSec / 3600)).padStart(2, '0');
      const m = String(Math.floor((elapsedSec % 3600) / 60)).padStart(2, '0');
      const s = String(elapsedSec % 60).padStart(2, '0');
      const rtt = this.lastRttMs !== null ? `${this.lastRttMs} ms` : '-- ms';
      this.onStatusUpdate({
        phase: 'metrics',
        metricsText: `${h}:${m}:${s} · ${rtt}`,
      });
    }, 1000);

    this.pingTimer = setInterval(() => {
      this.sendControl({ t: 'ping', ts: performance.now() });
    }, 3000);

    window.deskflow.startClipboardSync();
    if (!this.unsubClipboard) {
      this.unsubClipboard = window.deskflow.onClipboardChange((text) => {
        if (this.clipboardEnabled) {
          this.sendControl({ t: 'clipboard', text });
        }
      });
    }
  }

  handleIncomingControl(msg) {
    if (!msg || !msg.t) return;
    if (msg.t === 'native-desktop') {
      const active = msg.active === true;
      if (active !== this.nativeDesktopActive) {
        this.nativeDesktopActive = active;
        this.updateVideoPresentation();
      }
      this.onStatusUpdate({
        phase: 'native-status',
        message: active ? 'Protected Windows desktop — native capture (up to 10 FPS)' : '',
      });
    } else if (msg.t === 'native-status') {
      if (!this.nativeDesktopActive || ['failed', 'unavailable', 'notice'].includes(msg.state)) {
        this.onStatusUpdate({
          phase: 'native-status',
          message: msg.message || (msg.state === 'connecting' ? 'Connecting Windows native service...' : ''),
        });
      }
    } else if (msg.t === 'pong' && typeof msg.ts === 'number') {
      this.lastRttMs = Math.max(1, Math.round(performance.now() - msg.ts));
    } else if (msg.t === 'clipboard' && this.clipboardEnabled && typeof msg.text === 'string') {
      window.deskflow.writeClipboard(msg.text);
    }
  }

  sendControl(payload) {
    if (!this.session) return;
    if (payload.t === 'down' || payload.t === 'up') {
      payload = { ...payload, seq: ++this.inputSequence };
    } else if (payload.t === 'release_all') {
      this.pointerButtons.clear();
    }
    if (this.relayMode) {
      this.sendSessionSignal({
        type: 'relay-control',
        targetId: this.session.targetSpec.deviceId || 'lan-host',
        sessionId: this.session.sessionId,
        payload,
      });
      return;
    }
    if (this.controlChannel && this.controlChannel.readyState === 'open') {
      try {
        this.controlChannel.send(JSON.stringify(payload));
      } catch {
        // ignore
      }
    }
  }

  sendPointerMove(nx, ny) {
    if (this.viewOnly || !this.session) return;
    const payload = { t: 'move', nx, ny, seq: ++this.inputSequence };
    if (this.pointerButtons.size > 0) {
      if (this.controlChannel && this.controlChannel.bufferedAmount > 1024) return;
      this.sendControl(payload);
      return;
    }
    if (!this.relayMode && this.pointerChannel && this.pointerChannel.readyState === 'open') {
      if (this.pointerChannel.bufferedAmount > 1024) return;
      try {
        this.pointerChannel.send(JSON.stringify(payload));
        return;
      } catch {
        // fall through
      }
    }
    this.sendControl(payload);
  }

  /**
   * Computes exact normalized (0..1, 0..1) coordinates inside the rendered remote video,
   * accounting for object-fit: contain letterboxing/pillarboxing.
   */
  getNormalizedCoords(clientX, clientY) {
    const useCanvas = this.relayMode || this.webCodecsActive;
    const el = useCanvas ? this.canvasEl : this.videoEl;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;

    const intrinsicW = useCanvas ? el.width : el.videoWidth;
    const intrinsicH = useCanvas ? el.height : el.videoHeight;
    if (!intrinsicW || !intrinsicH) return null;

    const styleFit = getComputedStyle(el).objectFit;
    let drawW = rect.width;
    let drawH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (styleFit === 'contain') {
      const boxRatio = rect.width / rect.height;
      const vidRatio = intrinsicW / intrinsicH;
      if (vidRatio > boxRatio) {
        drawW = rect.width;
        drawH = rect.width / vidRatio;
        offsetY = (rect.height - drawH) / 2;
      } else {
        drawH = rect.height;
        drawW = rect.height * vidRatio;
        offsetX = (rect.width - drawW) / 2;
      }
    }

    const relX = (clientX - rect.left - offsetX) / drawW;
    const relY = (clientY - rect.top - offsetY) / drawH;
    return {
      nx: Math.min(1, Math.max(0, relX)),
      ny: Math.min(1, Math.max(0, relY)),
    };
  }

  bindStageEvents() {
    const stage = this.stageEl;
    let activeMouseButton = null;

    stage.addEventListener('pointermove', (ev) => {
      if (this.viewOnly || !this.session) return;
      const pt = this.getNormalizedCoords(ev.clientX, ev.clientY);
      if (!pt) return;
      const now = performance.now();
      if (now - this.lastMoveSentAt >= 6) {
        this.lastMoveSentAt = now;
        this.pendingMove = null;
        clearTimeout(this.moveFlushTimer);
        this.sendPointerMove(pt.nx, pt.ny);
      } else {
        this.pendingMove = pt;
        clearTimeout(this.moveFlushTimer);
        this.moveFlushTimer = setTimeout(() => {
          if (this.pendingMove && !this.viewOnly && this.session) {
            this.lastMoveSentAt = performance.now();
            this.sendPointerMove(this.pendingMove.nx, this.pendingMove.ny);
            this.pendingMove = null;
          }
        }, 7);
      }
    });

    stage.addEventListener('pointerdown', (ev) => {
      if (!this.session) return;
      stage.focus({ preventScroll: true });
      if (this.viewOnly) return;
      const pt = this.getNormalizedCoords(ev.clientX, ev.clientY);
      if (!pt) return;
      activeMouseButton = ev.button;
      this.pointerButtons.add(ev.button);
      this.pendingMove = null;
      clearTimeout(this.moveFlushTimer);
      try {
        stage.setPointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      this.sendControl({ t: 'down', nx: pt.nx, ny: pt.ny, btn: ev.button });
    });

    const releasePointer = (ev) => {
      try {
        if (stage.hasPointerCapture(ev.pointerId)) {
          stage.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // ignore
      }
      if (this.viewOnly || !this.session) {
        activeMouseButton = null;
        return;
      }
      const pt = this.getNormalizedCoords(ev.clientX, ev.clientY);
      const btn = activeMouseButton !== null ? activeMouseButton : ev.button;
      activeMouseButton = null;
      this.pointerButtons.delete(btn);
      this.pendingMove = null;
      clearTimeout(this.moveFlushTimer);
      if (pt) {
        this.sendControl({ t: 'up', nx: pt.nx, ny: pt.ny, btn });
      } else {
        this.sendControl({ t: 'release_all' });
      }
    };

    stage.addEventListener('pointerup', releasePointer);
    stage.addEventListener('pointercancel', releasePointer);

    stage.addEventListener('contextmenu', (ev) => {
      if (this.session) ev.preventDefault();
    });

    stage.addEventListener(
      'wheel',
      (ev) => {
        if (this.viewOnly || !this.session) return;
        ev.preventDefault();
        this.sendControl({
          t: 'wheel',
          dx: Math.round(ev.deltaX),
          dy: Math.round(ev.deltaY),
        });
      },
      { passive: false }
    );

    const handleKey = (ev, down) => {
      if (this.viewOnly || !this.session) return;
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'SELECT' || activeTag === 'TEXTAREA') return;

      ev.preventDefault();
      ev.stopPropagation();

      const cfg = this.getConfig();
      let code = ev.code;

      // Ergonomic Cmd <-> Ctrl swap between macOS and Windows/Linux when enabled
      const localIsMac = window.deskflow.platform === 'darwin';
      const remoteIsMac = this.session.hostPlatform === 'darwin';
      if (cfg.mapMacCmdToCtrlOnWin && localIsMac !== remoteIsMac) {
        if (code === 'MetaLeft') code = 'ControlLeft';
        else if (code === 'MetaRight') code = 'ControlRight';
        else if (code === 'ControlLeft') code = 'MetaLeft';
        else if (code === 'ControlRight') code = 'MetaRight';
      }

      const mods = [];
      if (ev.shiftKey) mods.push('shift');
      if (ev.altKey) mods.push('alt');
      if (localIsMac !== remoteIsMac && cfg.mapMacCmdToCtrlOnWin) {
        if (ev.metaKey) mods.push('ctrl');
        if (ev.ctrlKey) mods.push('cmd');
      } else {
        if (ev.ctrlKey) mods.push('ctrl');
        if (ev.metaKey) mods.push('cmd');
      }

      this.sendControl({
        t: 'key',
        code,
        down,
        mods,
        key: ev.key,
      });
    };

    stage.addEventListener('keydown', (ev) => handleKey(ev, true));
    stage.addEventListener('keyup', (ev) => handleKey(ev, false));

    window.addEventListener('blur', () => {
      if (this.session) this.sendControl({ t: 'release_all' });
    });
  }

  switchDisplay(displayId) {
    this.sendControl({ t: 'switch-display', displayId });
  }

  setQuality(quality) {
    this.selectedQuality = quality;
    this.updateVideoPresentation();
    this.sendControl({ t: 'set-quality', quality });
  }

  updateVideoPresentation() {
    if (!this.nativeDesktopActive && this.selectedQuality === 'rgb444' && typeof VideoDecoder !== 'undefined') {
      this.webCodecsActive = true;
      this.wcNeedsKeyframe = true;
      this.videoEl.hidden = true;
      this.canvasEl.hidden = false;
    } else {
      this.stopWebCodecsDecoder();
      if (!this.relayMode) {
        this.videoEl.hidden = false;
        this.canvasEl.hidden = true;
      }
    }
  }

  handleWebCodecsChunk(buf) {
    if (buf.byteLength <= 17 || typeof VideoDecoder === 'undefined') return;
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    const flags = bytes[0];
    const isKey = (flags & 1) === 1;
    const is444 = (flags & 2) === 2;
    const w = view.getUint32(1, true);
    const h = view.getUint32(5, true);
    const ts = view.getFloat64(9, true);
    const codec = is444 ? 'vp09.01.41.08' : 'vp09.00.41.08';

    if (this.videoDecoder && this.videoDecoder.decodeQueueSize > 2) {
      this.requestWebCodecsKeyframe();
    }
    if (this.wcNeedsKeyframe && !isKey) return;
    if (isKey) this.wcNeedsKeyframe = false;

    const cfgKey = `${codec}:${w}x${h}`;
    if (!this.videoDecoder || this.wcDecoderCfg !== cfgKey) {
      if (this.videoDecoder) {
        try {
          this.videoDecoder.close();
        } catch {
          // ignore
        }
      }
      this.wcDecoderCfg = cfgKey;
      this.videoDecoder = new VideoDecoder({
        output: (frame) => {
          const cw = frame.displayWidth || frame.codedWidth;
          const ch = frame.displayHeight || frame.codedHeight;
          if (this.canvasEl.width !== cw || this.canvasEl.height !== ch) {
            this.canvasEl.width = cw;
            this.canvasEl.height = ch;
          }
          const ctx = this.canvasEl.getContext('2d');
          ctx.drawImage(frame, 0, 0, cw, ch);
          frame.close();
        },
        error: (err) => this.requestWebCodecsKeyframe(err),
      });
      this.videoDecoder.configure({
        codec,
        codedWidth: w,
        codedHeight: h,
        optimizeForLatency: true,
      });
    }

    try {
      this.videoDecoder.decode(
        new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: ts,
          data: bytes.subarray(17),
        })
      );
    } catch (err) {
      this.requestWebCodecsKeyframe(err);
    }
  }

  requestWebCodecsKeyframe(error) {
    if (error) console.warn('[Viewer] True Color decoding failed:', error);
    if (this.videoDecoder && this.videoDecoder.state !== 'closed') this.videoDecoder.close();
    this.videoDecoder = null;
    this.wcDecoderCfg = null;
    this.wcNeedsKeyframe = true;
    this.sendControl({ t: 'video-keyframe' });
  }

  stopWebCodecsDecoder() {
    this.webCodecsActive = false;
    this.wcDecoderCfg = null;
    this.wcNeedsKeyframe = true;
    if (this.videoDecoder) {
      try {
        this.videoDecoder.close();
      } catch {
        // ignore
      }
      this.videoDecoder = null;
    }
  }

  setViewOnly(enabled) {
    this.viewOnly = Boolean(enabled);
    this.stageEl.classList.toggle(
      'remote-cursor-active',
      this.cursorMode === 'remote' && !this.viewOnly && Boolean(this.session)
    );
    if (this.viewOnly) this.sendControl({ t: 'release_all' });
  }

  setCursorMode(mode) {
    this.cursorMode = mode === 'remote' ? 'remote' : 'instant';
    this.stageEl.classList.toggle(
      'remote-cursor-active',
      this.cursorMode === 'remote' && !this.viewOnly && Boolean(this.session)
    );
  }

  minimizeHost() {
    this.sendControl({ t: 'minimize-host' });
  }

  setClipboardEnabled(enabled) {
    this.clipboardEnabled = Boolean(enabled);
  }

  releaseKeys() {
    this.sendControl({ t: 'release_all' });
  }

  handleConnectionLost(reason) {
    if (!this.session || this.session.userCancelled) return;

    this.cleanupConnection(false);
    this.session.reconnectAttempts += 1;
    const delayMs = Math.min(10000, 1500 * Math.pow(1.4, Math.min(5, this.session.reconnectAttempts)));

    this.onStatusUpdate({
      phase: 'reconnecting',
      title: 'Reconnecting...',
      subtitle: `${reason} (Attempt ${this.session.reconnectAttempts})`,
    });

    clearTimeout(this.reconnectTimer);
    const snap = {
      connectedOnce: this.session.connectedOnce,
      reconnectAttempts: this.session.reconnectAttempts,
      startTime: this.startTime,
    };
    this.reconnectTimer = setTimeout(() => {
      if (!this.session || this.session.userCancelled) return;
      this.startSession({
        targetSpec: this.session.targetSpec,
        authMode: this.session.authMode,
        explicitPassword: this.session.password,
        _reconnectState: snap,
      });
    }, delayMs);
  }

  cleanupConnection(clearSession = true) {
    this.stageEl.classList.remove('remote-cursor-active');
    clearInterval(this.uptimeTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.iceRestartTimer);
    clearTimeout(this.iceFallbackTimer);
    clearTimeout(this.reconnectTimer);
    this.pendingIceCandidates = [];
    clearTimeout(this.moveFlushTimer);
    this.moveFlushTimer = null;
    this.pendingMove = null;
    this.lastMoveSentAt = 0;
    this.pointerButtons.clear();
    this.inputSequence = 0;

    if (this.unsubClipboard) {
      this.unsubClipboard();
      this.unsubClipboard = null;
    }
    window.deskflow.stopClipboardSync();

    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }
    this.stopWebCodecsDecoder();
    this.nativeDesktopActive = false;
    this.selectedQuality = 'auto';
    this.controlChannel = null;
    this.pointerChannel = null;
    this.video444Channel = null;
    this.videoEl.srcObject = null;
    this.lastRttMs = null;

    if (clearSession && this.session) {
      if (this.session.lanWs) {
        try {
          this.session.lanWs.close();
        } catch {
          // ignore
        }
      }
      this.session = null;
    }
  }

  disconnect(notifyPeer = true, reason = '') {
    if (this.session) {
      this.session.userCancelled = true;
      if (notifyPeer) {
        this.sendSessionSignal({
          type: 'session-end',
          targetId: this.session.targetSpec.deviceId || 'lan-host',
          sessionId: this.session.sessionId,
        });
      }
    }
    this.cleanupConnection(true);
    this.onSessionEnded(reason);
  }
}

window.DeskFlowViewer = DeskFlowViewer;
