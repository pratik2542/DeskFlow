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
        return { maxFrameRate: 60, maxWidth: 4096, maxHeight: 4096, maxBitrate: 25_000_000 };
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
    } catch {
      return navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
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
          this.applyBitrate(session, session.quality);
          if (this.getConfig().autoMinimizeHost) {
            window.deskflow.minimizeWindow();
          }
        } else if (pc.connectionState === 'closed') {
          this.closeSession(session.sessionId);
        }
      };
    }

    await session.pc.setRemoteDescription(new RTCSessionDescription(sdp));

    // Attach video track AFTER setRemoteDescription so Unified Plan binds it to the offer's m=video transceiver
    if (!session.videoSender) {
      const track = session.stream.getVideoTracks()[0];
      if (track) {
        track.contentHint = 'text';
        const videoTransceiver = session.pc
          .getTransceivers()
          .find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
        if (videoTransceiver) {
          videoTransceiver.direction = 'sendonly';
          await videoTransceiver.sender.replaceTrack(track);
          if (typeof videoTransceiver.sender.setStreams === 'function') {
            videoTransceiver.sender.setStreams(session.stream);
          }
          session.videoSender = videoTransceiver.sender;
        } else {
          session.videoSender = session.pc.addTrack(track, session.stream);
        }
        this.applyBitrate(session, session.quality);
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
    try {
      const params = session.videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.degradationPreference = 'maintain-resolution';
      params.encodings[0].maxBitrate = maxBitrate;
      params.encodings[0].maxFramerate = maxFrameRate;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      await session.videoSender.setParameters(params);
    } catch {
      // ignore on platforms that restrict setParameters
    }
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
        if (session.allowInput) {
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
        break;

      case 'minimize-host':
        window.deskflow.minimizeWindow();
        break;

      case 'switch-display': {
        const target = session.displays.find((d) => String(d.id) === String(msg.displayId));
        if (!target || !target.sourceId) return;
        try {
          const newStream = await this.captureDisplayStream(target.sourceId, session.quality);
          const newTrack = newStream.getVideoTracks()[0];
          if (newTrack) {
            newTrack.contentHint = 'text';
            if (session.videoSender) {
              await session.videoSender.replaceTrack(newTrack);
            }
            if (session.stream) {
              for (const t of session.stream.getTracks()) t.stop();
            }
            session.stream = newStream;
            session.activeDisplayId = target.id;
            if (session.relayVideoEl) {
              session.relayVideoEl.srcObject = newStream;
            }
            if (session.quality === 'rgb444') {
              this.startWebCodecs444(session);
            }
          }
        } catch (err) {
          console.warn('[Host] Display switch failed:', err);
        }
        break;
      }

      case 'set-quality': {
        session.quality = msg.quality || 'auto';
        if (session.quality === 'rgb444') {
          this.startWebCodecs444(session);
        } else {
          this.stopWebCodecs444(session);
        }
        await this.applyBitrate(session, session.quality);
        const target = session.displays.find((d) => String(d.id) === String(session.activeDisplayId));
        if (target && target.sourceId) {
          try {
            const newStream = await this.captureDisplayStream(target.sourceId, session.quality);
            const newTrack = newStream.getVideoTracks()[0];
            if (newTrack && session.videoSender) {
              newTrack.contentHint = 'text';
              await session.videoSender.replaceTrack(newTrack);
              if (session.stream) {
                for (const t of session.stream.getTracks()) t.stop();
              }
              session.stream = newStream;
              if (session.relayVideoEl) {
                session.relayVideoEl.srcObject = newStream;
              }
              if (session.quality === 'rgb444') {
                this.startWebCodecs444(session);
              }
            }
          } catch {
            // ignore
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
    video.srcObject = session.stream;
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
        bitrate: 40_000_000,
        framerate: 60,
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

    const abortCtrl = new AbortController();
    session.wc444 = { abortCtrl, encoder: null, activeW: 0, activeH: 0, frameIdx: 0 };

    const ensureEncoder = (w, h) => {
      if (!session.wc444 || abortCtrl.signal.aborted) return null;
      if (session.wc444.encoder && session.wc444.activeW === w && session.wc444.activeH === h) {
        return session.wc444.encoder;
      }
      if (session.wc444.encoder) {
        try {
          session.wc444.encoder.close();
        } catch {
          // ignore
        }
      }
      const enc = new VideoEncoder({
        output: (chunk) => {
          const ch = session.video444Channel;
          if (!ch || ch.readyState !== 'open') return;
          if (chunk.type !== 'key' && ch.bufferedAmount > 2_000_000) return;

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
          } catch {
            // ignore
          }
        },
        error: () => {},
      });
      enc.configure({
        codec,
        width: w,
        height: h,
        bitrate: 40_000_000,
        framerate: 60,
        latencyMode: 'realtime',
      });
      session.wc444.encoder = enc;
      session.wc444.activeW = w;
      session.wc444.activeH = h;
      session.wc444.frameIdx = 0;
      return enc;
    };

    try {
      const processor = new MediaStreamTrackProcessor({ track });
      const reader = processor.readable.getReader();
      session.wc444.reader = reader;

      (async () => {
        try {
          while (!abortCtrl.signal.aborted) {
            const { value: frame, done } = await reader.read();
            if (done || !frame) break;
            if (session.quality !== 'rgb444' || abortCtrl.signal.aborted) {
              frame.close();
              break;
            }
            const enc = ensureEncoder(frame.codedWidth || frame.displayWidth, frame.codedHeight || frame.displayHeight);
            if (enc && enc.encodeQueueSize < 3) {
              const isKey = session.wc444.frameIdx % 120 === 0;
              session.wc444.frameIdx += 1;
              enc.encode(frame, { keyFrame: isKey });
            }
            frame.close();
          }
        } catch {
          // stream ended
        }
      })();
    } catch {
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
    window.deskflow.releaseAllInputs();

    if (this.sessions.size === 0) {
      window.deskflow.setSessionPowerLock(false);
      window.deskflow.stopClipboardSync();
      if (this.unsubClipboard) {
        this.unsubClipboard();
        this.unsubClipboard = null;
      }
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
