'use strict';

class DeskFlowHost {
  constructor({ getConfig, sendSignal, onInteractivePrompt, onHostStateChange }) {
    this.getConfig = getConfig;
    this.sendSignal = sendSignal;
    this.onInteractivePrompt = onInteractivePrompt;
    this.onHostStateChange = onHostStateChange;

    this.pendingChallenges = new Map(); // sessionId -> { nonce, fromId, transport, lanClientId, authMode }
    this.sessions = new Map(); // sessionId -> sessionObj
    this.unsubClipboard = null;
    this.unsubNativeDesktop = null;
    this.nativeSecure = false;
    this.nativeGeneration = 0;
    this.processingNativeFrame = false;
    this.nativeStatus = { state: 'idle' };
  }

  async handleSignal(msg) {
    if (!msg || !msg.type) return;
    const cfg = this.getConfig();

    switch (msg.type) {
      case 'connect-request': {
        const sessionId = msg.sessionId;
        const fromId = msg.fromId;
        const transport = msg._lanClientId ? 'lan' : 'signaling';
        const replyMeta = {
          targetId: fromId,
          sessionId,
          _lanClientId: msg._lanClientId,
        };

        if (msg.authMode === 'unattended') {
          if (!cfg.unattendedEnabled || !cfg.hasPassword) {
            // Fall back to interactive prompt if unattended is disabled
            await this.promptInteractive(msg, transport);
            return;
          }
          const challenge = await window.deskflow.createAuthChallenge();
          this.pendingChallenges.set(sessionId, {
            nonce: challenge.nonce,
            fromId,
            fromName: msg.fromName || 'Remote Viewer',
            fromPlatform: msg.fromPlatform || 'unknown',
            transport,
            lanClientId: msg._lanClientId || null,
          });
          this.sendSignal({
            type: 'auth-challenge',
            ...replyMeta,
            nonce: challenge.nonce,
            salt: challenge.salt,
            alg: challenge.alg || 'pbkdf2',
            hostName: cfg.deviceName,
            hostPlatform: window.deskflow.platform,
          });
        } else {
          await this.promptInteractive(msg, transport);
        }
        break;
      }

      case 'auth-response': {
        const pending = this.pendingChallenges.get(msg.sessionId);
        if (!pending) return;
        const ok = await window.deskflow.verifyAuthResponse(pending.nonce, msg.signature);
        this.pendingChallenges.delete(msg.sessionId);

        if (!ok) {
          this.sendSignal({
            type: 'connect-reject',
            targetId: pending.fromId,
            sessionId: msg.sessionId,
            _lanClientId: pending.lanClientId,
            code: 'BAD_PASSWORD',
            message: 'Incorrect unattended access password.',
          });
          return;
        }

        await this.acceptSession({
          sessionId: msg.sessionId,
          fromId: pending.fromId,
          fromName: pending.fromName,
          fromPlatform: pending.fromPlatform,
          transport: pending.transport,
          lanClientId: pending.lanClientId,
          allowInput: true,
          allowClipboard: true,
        });
        break;
      }

      case 'webrtc-offer': {
        const session = this.sessions.get(msg.sessionId);
        if (!session) return;
        await this.handleOffer(session, msg.sdp);
        break;
      }

      case 'webrtc-ice': {
        const session = this.sessions.get(msg.sessionId);
        if (!session || !msg.candidate) return;
        if (!session.pc || !session.pc.remoteDescription) {
          session.pendingIceCandidates.push(msg.candidate);
          return;
        }
        try {
          await session.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {
          // ignore late/duplicate ICE candidate
        }
        break;
      }

      case 'relay-mode': {
        const session = this.sessions.get(msg.sessionId);
        if (!session) return;
        if (msg.enabled) {
          this.startRelayLoop(session);
        } else {
          this.stopRelayLoop(session);
        }
        break;
      }

      case 'relay-control': {
        const session = this.sessions.get(msg.sessionId);
        if (!session) return;
        this.handleControlMessage(session, msg.payload);
        break;
      }

      case 'session-end': {
        this.closeSession(msg.sessionId);
        break;
      }

      case 'lan-client-disconnected': {
        for (const [sid, s] of this.sessions.entries()) {
          if (s.lanClientId === msg._lanClientId) {
            this.closeSession(sid);
          }
        }
        break;
      }

      default:
        break;
    }
  }

  async promptInteractive(msg, transport) {
    window.deskflow.focusWindow();
    const decision = await this.onInteractivePrompt({
      fromId: msg.fromId,
      fromName: msg.fromName || 'Remote Device',
      fromPlatform: msg.fromPlatform || 'unknown',
    });

    if (!decision || !decision.accepted) {
      this.sendSignal({
        type: 'connect-reject',
        targetId: msg.fromId,
        sessionId: msg.sessionId,
        _lanClientId: msg._lanClientId,
        code: 'REJECTED',
        message: 'Connection declined by the remote user.',
      });
      return;
    }

    await this.acceptSession({
      sessionId: msg.sessionId,
      fromId: msg.fromId,
      fromName: msg.fromName || 'Remote Device',
      fromPlatform: msg.fromPlatform || 'unknown',
      transport,
      lanClientId: msg._lanClientId || null,
      allowInput: Boolean(decision.allowInput),
      allowClipboard: Boolean(decision.allowClipboard),
    });
  }

  async acceptSession(info) {
    // Close any prior session from the same peer to avoid duplicate streams on reconnect
    for (const [existingId, existing] of this.sessions.entries()) {
      if (existing.fromId === info.fromId && existingId !== info.sessionId) {
        this.closeSession(existingId);
      }
    }

    const cfg = this.getConfig();
    const displays = await window.deskflow.getDisplays();
    const primary = displays.find((d) => d.isPrimary) || displays[0];
    if (!primary || !primary.sourceId) {
      this.sendSignal({
        type: 'connect-reject',
        targetId: info.fromId,
        sessionId: info.sessionId,
        _lanClientId: info.lanClientId,
        code: 'NO_SCREEN',
        message: 'Host could not capture any display. Check Screen Recording permissions.',
      });
      return;
    }

    const session = {
      ...info,
      displays,
      activeDisplayId: primary.id,
      stream: null,
      pc: null,
      videoSender: null,
      controlChannel: null,
      pendingIceCandidates: [],
      relayTimer: null,
      relayVideoEl: null,
      relayCanvas: null,
      quality: 'auto',
    };

    try {
      session.stream = await this.captureDisplayStream(primary.sourceId, 'auto');
    } catch (err) {
      this.sendSignal({
        type: 'connect-reject',
        targetId: info.fromId,
        sessionId: info.sessionId,
        _lanClientId: info.lanClientId,
        code: 'CAPTURE_FAILED',
        message: `Screen capture failed: ${err.message}`,
      });
      return;
    }

    this.sessions.set(info.sessionId, session);
    if (window.deskflow.platform === 'win32' && window.deskflow.onNativeDesktop) {
      if (!this.unsubNativeDesktop) {
        this.unsubNativeDesktop = window.deskflow.onNativeDesktop((message) => {
          this.handleNativeDesktop(message).catch((error) => {
            console.error('[Host] Native desktop failed:', error);
            this.nativeGeneration++;
            this.nativeSecure = false;
            this.nativeStatus = { state: 'failed', message: error.message };
            for (const s of this.sessions.values()) {
              s.nativeFailed = true;
              this.sendControlToViewer(s, { t: 'native-status', state: 'failed', message: error.message });
            }
          });
        });
      }
      window.deskflow.startNativeDesktop(info.sessionId);
    }
    await window.deskflow.setSessionPowerLock(true);
    await window.deskflow.startClipboardSync();

    if (!this.unsubClipboard) {
      this.unsubClipboard = window.deskflow.onClipboardChange((text) => {
        for (const s of this.sessions.values()) {
          if (s.allowClipboard) {
            this.sendControlToViewer(s, { t: 'clipboard', text });
          }
        }
      });
    }

    this.onHostStateChange(this.getActiveSummary());

    this.sendSignal({
      type: 'connect-accept',
      targetId: info.fromId,
      sessionId: info.sessionId,
      _lanClientId: info.lanClientId,
      hostName: cfg.deviceName,
      hostPlatform: window.deskflow.platform,
      activeDisplayId: primary.id,
      displays: displays.map((d) => ({
        id: d.id,
        index: d.index,
        label: d.label,
        isPrimary: d.isPrimary,
        size: d.size,
        bounds: d.bounds,
      })),
    });

    if (cfg.autoMinimizeHost) {
      window.deskflow.minimizeWindow();
    }
  }

  getQualityConstraints(quality) {
    switch (quality) {
      case 'rgb444':
        return { maxFrameRate: 30, maxWidth: 4096, maxHeight: 4096, maxBitrate: 20_000_000 };
      case 'max120':
        return { maxFrameRate: 120, maxWidth: 4096, maxHeight: 4096, maxBitrate: 50_000_000 };
      case 'ultra':
        return { maxFrameRate: 60, maxWidth: 4096, maxHeight: 4096, maxBitrate: 35_000_000 };
      case 'balanced':
        return { maxFrameRate: 30, maxWidth: 2560, maxHeight: 2560, maxBitrate: 12_000_000 };
      case 'low':
        return { maxFrameRate: 15, maxWidth: 1280, maxHeight: 1280, maxBitrate: 2_500_000 };
      case 'auto':
      default:
        return { maxFrameRate: 60, maxWidth: 2560, maxHeight: 2560, maxBitrate: 12_000_000 };
    }
  }

  async setSessionVideoTrack(session) {
    const update = (session.videoTrackUpdate || Promise.resolve()).then(async () => {
      if (session.closed) return;
      const stream = session.nativeActive ? session.nativeStream : session.stream;
      const track = stream?.getVideoTracks()[0];
      if (!track) throw new Error('Host output video track is unavailable');
      if (session.relayVideoEl) session.relayVideoEl.srcObject = stream;
      if (!session.videoSender) return;
      await session.videoSender.replaceTrack(track);
    });
    // Keep later restoration attempts possible while surfacing this failure to its caller.
    session.videoTrackUpdate = update.catch((error) => {
      console.error('[Host] Output video track replacement failed:', error);
    });
    await update;
  }

  async replaceCaptureStream(session, stream) {
    if (session.closed) {
      for (const track of stream.getTracks()) track.stop();
      return false;
    }
    const previous = session.stream;
    session.stream = stream;
    try {
      await this.setSessionVideoTrack(session);
    } catch (error) {
      if (session.stream === stream) session.stream = previous;
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
    if (previous && previous !== stream) {
      for (const track of previous.getTracks()) track.stop();
    }
    return !session.closed;
  }

  async updateCapture(session, target, quality) {
    const generation = (session.captureGeneration || 0) + 1;
    session.captureGeneration = generation;
    const stream = await this.captureDisplayStream(target.sourceId, quality);
    if (session.closed || session.captureGeneration !== generation) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const track = stream.getVideoTracks()[0];
    if (!track) {
      for (const unused of stream.getTracks()) unused.stop();
      throw new Error('Screen capture returned no video track');
    }
    track.contentHint = quality === 'auto' ? 'motion' : 'text';
    if (!await this.replaceCaptureStream(session, stream)) return;
    if (session.captureGeneration !== generation) return;
    session.activeDisplayId = target.id;
    if (quality === 'rgb444') await this.startWebCodecs444(session);
  }

  async handleNativeDesktop(message) {
    if (message.t === 'status') {
      this.nativeStatus = message;
      for (const session of this.sessions.values()) {
        this.sendControlToViewer(session, { ...message, t: 'native-status' });
      }
      if (message.state === 'failed' || message.state === 'unavailable') {
        const wasSecure = this.nativeSecure;
        this.nativeGeneration++;
        this.nativeSecure = false;
        // Do not silently restore a frozen ordinary capture if the privileged agent failed.
        for (const session of this.sessions.values()) {
          if (session.nativeActive || wasSecure) session.nativeFailed = true;
        }
      }
      return;
    }
    if (message.t === 'desktop') {
      this.nativeGeneration++;
      this.nativeSecure = message.secure;
      if (message.secure) window.deskflow.releaseAllInputs();
      if (!message.secure) {
        for (const session of this.sessions.values()) {
          if (!session.nativeActive) continue;
          session.nativeActive = false;
          session.nativeFailed = false;
          await this.setSessionVideoTrack(session);
          if (session.closed) continue;
          this.sendControlToViewer(session, { t: 'native-desktop', active: false });
          if (session.nativeCanvas) session.nativeCanvas.getContext('2d').clearRect(
            0, 0, session.nativeCanvas.width, session.nativeCanvas.height);
          if (session.quality === 'rgb444') await this.startWebCodecs444(session);
        }
      }
      return;
    }
    if (message.t !== 'frame' || !this.nativeSecure || this.processingNativeFrame) return;
    const generation = this.nativeGeneration;
    this.processingNativeFrame = true;
    let image;
    try {
      image = await createImageBitmap(new Blob([message.jpeg], { type: 'image/jpeg' }));
      if (generation !== this.nativeGeneration || !this.nativeSecure) return;
      const bounds = message.bounds;
      for (const session of this.sessions.values()) {
        const display = session.displays.find((d) => String(d.id) === String(session.activeDisplayId));
        const target = display?.inputBounds || display?.bounds;
        if (!target) throw new Error('Native output display bounds are unavailable');
        if (target.x < bounds.x || target.y < bounds.y ||
            target.x + target.width > bounds.x + bounds.width ||
            target.y + target.height > bounds.y + bounds.height) {
          throw new Error('Selected monitor is unavailable on the protected desktop');
        }
        if (!session.nativeCanvas) session.nativeCanvas = document.createElement('canvas');
        const canvas = session.nativeCanvas;
        if (canvas.width !== target.width || canvas.height !== target.height) {
          canvas.width = target.width;
          canvas.height = target.height;
        }
        canvas.getContext('2d').drawImage(image,
          (target.x - bounds.x) * image.width / bounds.width,
          (target.y - bounds.y) * image.height / bounds.height,
          target.width * image.width / bounds.width, target.height * image.height / bounds.height,
          0, 0, canvas.width, canvas.height);
        if (!session.nativeStream) session.nativeStream = canvas.captureStream(10);
        if (!session.nativeActive) {
          session.nativeActive = true;
          this.stopWebCodecs444(session);
          await this.setSessionVideoTrack(session);
          if (session.closed || generation !== this.nativeGeneration) continue;
          this.sendControlToViewer(session, { t: 'native-desktop', active: true });
        }
      }
    } finally {
      image?.close();
      this.processingNativeFrame = false;
    }
  }

  async captureDisplayStream(sourceId, quality) {
    const q = this.getQualityConstraints(quality);
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            maxWidth: q.maxWidth,
            maxHeight: q.maxHeight,
            maxFrameRate: q.maxFrameRate,
          },
        },
      });
    } catch (error) {
      console.warn('[Host] Screen capture size constraints failed; retrying with the selected FPS limit:', error);
      return navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            maxFrameRate: q.maxFrameRate,
          },
        },
      });
    }
  }

  async handleOffer(session, sdp) {
    const cfg = this.getConfig();
    if (!session.pc) {
      const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
      session.pc = pc;

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          this.sendSignal({
            type: 'webrtc-ice',
            targetId: session.fromId,
            sessionId: session.sessionId,
            _lanClientId: session.lanClientId,
            candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid,
              sdpMLineIndex: ev.candidate.sdpMLineIndex,
            },
          });
        }
      };

      pc.ondatachannel = (ev) => {
        const ch = ev.channel;
        if (ch.label === 'control') {
          session.controlChannel = ch;
        } else if (ch.label === 'video444') {
          ch.binaryType = 'arraybuffer';
          session.video444Channel = ch;
          return;
        }
        ch.onmessage = (msgEv) => {
          let payload;
          try {
            payload = JSON.parse(msgEv.data);
          } catch {
            return;
          }
          this.handleControlMessage(session, payload);
        };
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          if (this.getConfig().autoMinimizeHost) {
            window.deskflow.minimizeWindow();
          }
        } else if (pc.connectionState === 'closed') {
          this.closeSession(session.sessionId);
        } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
          window.deskflow.releaseAllInputs();
        }
      };
    }

    await session.pc.setRemoteDescription(new RTCSessionDescription(sdp));

    // Attach video track AFTER setRemoteDescription so Unified Plan binds it to the offer's m=video transceiver
    if (!session.videoSender) {
      const track = session.stream.getVideoTracks()[0];
      if (track) {
        track.contentHint = session.quality === 'auto' ? 'motion' : 'text';
        const videoTransceiver = session.pc
          .getTransceivers()
          .find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
        if (videoTransceiver) {
          videoTransceiver.direction = 'sendonly';
          session.videoSender = videoTransceiver.sender;
          await this.setSessionVideoTrack(session);
          if (typeof videoTransceiver.sender.setStreams === 'function') {
            videoTransceiver.sender.setStreams(session.stream);
          }
          session.videoSender = videoTransceiver.sender;
        } else {
          const output = session.nativeActive ? session.nativeStream : session.stream;
          session.videoSender = session.pc.addTrack(output.getVideoTracks()[0], output);
        }
      }
    }

    while (session.pendingIceCandidates.length > 0) {
      const cand = session.pendingIceCandidates.shift();
      try {
        await session.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // ignore
      }
    }
    const answer = await session.pc.createAnswer();
    await session.pc.setLocalDescription(answer);
    await this.applyBitrate(session, session.quality);

    this.sendSignal({
      type: 'webrtc-answer',
      targetId: session.fromId,
      sessionId: session.sessionId,
      _lanClientId: session.lanClientId,
      sdp: {
        type: session.pc.localDescription.type,
        sdp: session.pc.localDescription.sdp,
      },
    });
  }

  async applyBitrate(session, quality) {
    if (!session.videoSender) return;
    const { maxBitrate, maxFrameRate } = this.getQualityConstraints(quality);
    const update = (session.bitrateUpdate || Promise.resolve()).then(async () => {
      try {
        const sender = session.videoSender;
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          console.warn('[Host] Video sender not negotiated yet; deferring quality settings');
          return;
        }
        params.degradationPreference = quality === 'auto' ? 'maintain-framerate' : 'maintain-resolution';
        params.encodings[0].maxBitrate = maxBitrate;
        params.encodings[0].maxFramerate = maxFrameRate;
        params.encodings[0].priority = 'high';
        params.encodings[0].networkPriority = 'high';
        await sender.setParameters(params);
      } catch (err) {
        console.warn('[Host] Could not apply video sender parameters:', err);
      }
    });
    session.bitrateUpdate = update;
    await update;
  }

  sendControlToViewer(session, payload) {
    if (session.controlChannel && session.controlChannel.readyState === 'open') {
      try {
        session.controlChannel.send(JSON.stringify(payload));
        return;
      } catch {
        // fall through
      }
    }
    if (session.relayTimer) {
      this.sendSignal({
        type: 'relay-control',
        targetId: session.fromId,
        sessionId: session.sessionId,
        _lanClientId: session.lanClientId,
        payload,
      });
    }
  }

  async handleControlMessage(session, msg) {
    if (!msg || !msg.t) return;

    switch (msg.t) {
      case 'move':
      case 'down':
      case 'up':
      case 'wheel':
      case 'key':
        if (session.allowInput && !session.nativeFailed && (!this.nativeSecure || session.nativeActive)) {
          if (Number.isSafeInteger(msg.seq)) {
            const last = session.lastPointerSequence || 0;
            if (msg.t === 'move' && msg.seq <= last) return;
            session.lastPointerSequence = Math.max(last, msg.seq);
          }
          window.deskflow.dispatchInput({
            ...msg,
            displayId: session.activeDisplayId,
          });
        }
        break;

      case 'release_all':
        if (session.allowInput) {
          window.deskflow.releaseAllInputs();
        }
        break;

      case 'clipboard':
        if (session.allowClipboard && typeof msg.text === 'string') {
          window.deskflow.writeClipboard(msg.text);
        }
        break;

      case 'ping':
        this.sendControlToViewer(session, { t: 'pong', ts: msg.ts });
        if (this.nativeStatus.state !== 'idle') {
          this.sendControlToViewer(session, { ...this.nativeStatus, t: 'native-status' });
        }
        if (session.nativeActive && !session.nativeFailed) {
          this.sendControlToViewer(session, { t: 'native-desktop', active: true });
        }
        break;

      case 'video-keyframe':
        if (session.wc444) session.wc444.needsKeyframe = true;
        break;

      case 'minimize-host':
        window.deskflow.minimizeWindow();
        break;

      case 'switch-display': {
        if (session.nativeActive) {
          this.sendControlToViewer(session, {
            t: 'native-status',
            state: session.nativeFailed ? 'failed' : 'notice',
            message: session.nativeFailed ? this.nativeStatus.message
              : 'Return to the normal Windows desktop before switching monitors.',
          });
          return;
        }
        const target = session.displays.find((d) => String(d.id) === String(msg.displayId));
        if (!target || !target.sourceId) return;
        try {
          await this.updateCapture(session, target, session.quality);
        } catch (err) {
          console.warn('[Host] Display switch failed:', err);
        }
        break;
      }

      case 'set-quality': {
        const quality = msg.quality || 'auto';
        if (!['auto', 'ultra', 'max120', 'rgb444', 'balanced', 'low'].includes(quality)) {
          console.warn('[Host] Unsupported stream quality:', quality);
          return;
        }
        session.quality = quality;
        if (session.nativeActive) {
          this.sendControlToViewer(session, session.nativeFailed
            ? { ...this.nativeStatus, t: 'native-status' }
            : { t: 'native-desktop', active: true });
          return;
        }
        this.stopWebCodecs444(session);
        await this.applyBitrate(session, session.quality);
        const target = session.displays.find((d) => String(d.id) === String(session.activeDisplayId));
        if (target && target.sourceId) {
          try {
            await this.updateCapture(session, target, quality);
          } catch (error) {
            console.warn('[Host] Quality capture change failed:', error);
          }
        }
        break;
      }

      default:
        break;
    }
  }

  startRelayLoop(session) {
    if (session.relayTimer || !session.stream) return;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(video);
    video.srcObject = session.nativeActive ? session.nativeStream : session.stream;
    video.play().catch(() => {});

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    session.relayVideoEl = video;
    session.relayCanvas = canvas;

    session.relayTimer = setInterval(() => {
      if (!video.videoWidth || !video.videoHeight) return;
      const maxW = 1280;
      const scale = Math.min(1, maxW / video.videoWidth);
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/webp', 0.65);
      this.sendSignal({
        type: 'relay-frame',
        targetId: session.fromId,
        sessionId: session.sessionId,
        _lanClientId: session.lanClientId,
        dataUrl,
      });
    }, 85); // ~12 FPS fallback relay when UDP/WebRTC is completely blocked
  }

  async startWebCodecs444(session) {
    this.stopWebCodecs444(session);
    if (session.nativeActive || session.closed) return;
    if (
      !session.stream ||
      !session.video444Channel ||
      typeof VideoEncoder === 'undefined' ||
      typeof MediaStreamTrackProcessor === 'undefined'
    ) {
      return;
    }
    const track = session.stream.getVideoTracks()[0];
    if (!track) return;

    const abortCtrl = new AbortController();
    const state = {
      abortCtrl, encoder: null, activeW: 0, activeH: 0, frameIdx: 0, needsKeyframe: true,
    };
    session.wc444 = state;
    // Stop encoding new frames above this backlog (~100 ms at target bitrate)
    // so latency stays bounded without discarding already-encoded frames.
    const encodeBudget = 256 * 1024;
    // Already-encoded DELTAS are only dropped past this hard cap; KEYFRAMES
    // are always sent because they are the recovery mechanism — dropping them
    // is what freezes the stream permanently.
    const deltaDropBudget = 1024 * 1024;
    // Software VP9 4:4:4 cannot sustain high bitrates at 60 FPS in real time;
    // scale with the captured area and trade frame rate for sharpness.
    const bitrateFor = (w, h) => Math.min(20_000_000, Math.max(4_000_000, w * h * 8));
    const settings = track.getSettings ? track.getSettings() : {};
    const initW = settings.width || 1920;
    const initH = settings.height || 1080;

    let codec = 'vp09.01.41.08';
    let codecFlag = 1;
    try {
      const sup444 = await VideoEncoder.isConfigSupported({
        codec,
        width: initW,
        height: initH,
        bitrate: bitrateFor(initW, initH),
        framerate: 30,
        latencyMode: 'realtime',
      });
      if (!sup444.supported) {
        codec = 'vp09.00.41.08';
        codecFlag = 0;
      }
    } catch {
      codec = 'vp09.00.41.08';
      codecFlag = 0;
    }

    if (abortCtrl.signal.aborted) return;

    const ensureEncoder = (w, h) => {
      if (session.wc444 !== state || abortCtrl.signal.aborted) return null;
      if (state.encoder?.state === 'configured' && state.activeW === w && state.activeH === h) {
        return state.encoder;
      }
      if (state.encoder && state.encoder.state !== 'closed') {
        state.encoder.close();
      }
      state.needsKeyframe = true;
      const enc = new VideoEncoder({
        output: (chunk) => {
          if (abortCtrl.signal.aborted) return;
          const ch = session.video444Channel;
          if (!ch || ch.readyState !== 'open') return;
          if (chunk.type !== 'key') {
            if (state.needsKeyframe) return;
            if (ch.bufferedAmount > deltaDropBudget) {
              state.needsKeyframe = true;
              return;
            }
          }

          const headerLen = 17;
          const out = new Uint8Array(headerLen + chunk.byteLength);
          const view = new DataView(out.buffer);
          out[0] = chunk.type === 'key' ? 1 : 0;
          view.setUint32(1, w, true);
          view.setUint32(5, h, true);
          view.setFloat64(9, chunk.timestamp || 0, true);
          // Bit 1 of byte 0 carries codecFlag (4:4:4 vs 4:2:0)
          if (codecFlag === 1) out[0] |= 2;
          chunk.copyTo(out.subarray(headerLen));
          try {
            ch.send(out.buffer);
            if (chunk.type === 'key') state.needsKeyframe = false;
          } catch (err) {
            state.needsKeyframe = true;
            console.warn('[Host] True Color frame send failed:', err);
          }
        },
        error: (err) => {
          state.needsKeyframe = true;
          console.warn('[Host] True Color encoder failed:', err);
        },
      });
      enc.configure({
        codec,
        width: w,
        height: h,
        bitrate: bitrateFor(w, h),
        framerate: 30,
        latencyMode: 'realtime',
      });
      state.encoder = enc;
      state.activeW = w;
      state.activeH = h;
      state.frameIdx = 0;
      return enc;
    };

    try {
      const processor = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 });
      const reader = processor.readable.getReader();
      state.reader = reader;

      (async () => {
        try {
          while (!abortCtrl.signal.aborted) {
            const { value: frame, done } = await reader.read();
            if (done || !frame) break;
            if (session.quality !== 'rgb444' || abortCtrl.signal.aborted) {
              frame.close();
              break;
            }
            try {
              const ch = session.video444Channel;
              if (!ch || ch.readyState !== 'open' || ch.bufferedAmount > encodeBudget) continue;
              const enc = ensureEncoder(frame.codedWidth || frame.displayWidth, frame.codedHeight || frame.displayHeight);
              if (enc && enc.encodeQueueSize < 2) {
                const isKey = state.needsKeyframe || state.frameIdx % 120 === 0;
                state.frameIdx += 1;
                enc.encode(frame, { keyFrame: isKey });
              }
            } finally {
              frame.close();
            }
          }
        } catch (err) {
          if (!abortCtrl.signal.aborted) console.warn('[Host] True Color capture failed:', err);
        }
      })();
    } catch (err) {
      console.warn('[Host] True Color capture setup failed:', err);
      this.stopWebCodecs444(session);
    }
  }

  stopWebCodecs444(session) {
    if (!session.wc444) return;
    try {
      session.wc444.abortCtrl.abort();
    } catch {
      // ignore
    }
    if (session.wc444.reader) {
      session.wc444.reader.cancel().catch(() => {});
    }
    if (session.wc444.encoder) {
      try {
        session.wc444.encoder.close();
      } catch {
        // ignore
      }
    }
    session.wc444 = null;
  }

  stopRelayLoop(session) {
    if (session.relayTimer) {
      clearInterval(session.relayTimer);
      session.relayTimer = null;
    }
    if (session.relayVideoEl) {
      session.relayVideoEl.srcObject = null;
      session.relayVideoEl.remove();
      session.relayVideoEl = null;
    }
    session.relayCanvas = null;
  }

  closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    session.closed = true;
    if (window.deskflow.platform === 'win32' && window.deskflow.stopNativeDesktop) {
      window.deskflow.stopNativeDesktop(sessionId);
    }
    this.stopWebCodecs444(session);
    this.stopRelayLoop(session);

    if (session.pc) {
      try {
        session.pc.close();
      } catch {
        // ignore
      }
    }
    if (session.stream) {
      for (const t of session.stream.getTracks()) t.stop();
    }
    if (session.nativeStream) {
      for (const track of session.nativeStream.getTracks()) track.stop();
    }
    session.nativeCanvas = null;
    window.deskflow.releaseAllInputs();

    if (this.sessions.size === 0) {
      window.deskflow.setSessionPowerLock(false);
      window.deskflow.stopClipboardSync();
      if (this.unsubClipboard) {
        this.unsubClipboard();
        this.unsubClipboard = null;
      }
      if (this.unsubNativeDesktop) {
        this.unsubNativeDesktop();
        this.unsubNativeDesktop = null;
      }
      this.nativeSecure = false;
      this.nativeGeneration++;
    }
    this.onHostStateChange(this.getActiveSummary());
  }

  closeAll() {
    for (const sid of Array.from(this.sessions.keys())) {
      const s = this.sessions.get(sid);
      if (s) {
        this.sendSignal({
          type: 'session-end',
          targetId: s.fromId,
          sessionId: sid,
          _lanClientId: s.lanClientId,
        });
      }
      this.closeSession(sid);
    }
  }

  getActiveSummary() {
    const list = Array.from(this.sessions.values());
    if (list.length === 0) return { active: false, peerLabel: '' };
    return {
      active: true,
      peerLabel: list.map((s) => `${s.fromName} (${s.fromId})`).join(', '),
    };
  }
}

window.DeskFlowHost = DeskFlowHost;
