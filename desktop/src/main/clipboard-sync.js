'use strict';

const crypto = require('crypto');
const { clipboard } = require('electron');

class ClipboardSync {
  constructor(onLocalChange) {
    this.onLocalChange = onLocalChange;
    this.timer = null;
    this.lastHash = '';
  }

  hashText(text) {
    return crypto.createHash('sha1').update(String(text || '')).digest('hex');
  }

  start() {
    if (this.timer) return;
    try {
      this.lastHash = this.hashText(clipboard.readText() || '');
    } catch {
      this.lastHash = '';
    }
    this.timer = setInterval(() => {
      try {
        const current = clipboard.readText() || '';
        const h = this.hashText(current);
        if (current && h !== this.lastHash) {
          this.lastHash = h;
          this.onLocalChange(current);
        }
      } catch {
        // ignore transient clipboard lock on Windows
      }
    }, 450);
  }

  applyRemote(text) {
    if (typeof text !== 'string' || !text.length) return;
    const h = this.hashText(text);
    if (h === this.lastHash) return;
    this.lastHash = h;
    try {
      clipboard.writeText(text);
    } catch {
      // ignore
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = { ClipboardSync };
