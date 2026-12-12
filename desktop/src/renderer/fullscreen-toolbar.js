'use strict';

/**
 * Fullscreen session-toolbar reveal state machine.
 *
 * The toolbar must never steal the pointer from the remote desktop by
 * accident: the remote Windows taskbar lives exactly where the toolbar
 * appears, so an instant hover-reveal freezes the remote cursor while the
 * user hovers taskbar icons. Instead:
 *
 *   hidden -> peek : pointer rests on the extreme bottom edge (no buttons).
 *                    The bar becomes VISIBLE but stays click-through, so
 *                    remote input keeps flowing underneath it.
 *   peek -> open   : pointer then rests on the visible bar body (above the
 *                    edge strip). Only now does the bar capture the pointer.
 *   any  -> hidden : pointer moves above the bar, a remote click/drag starts,
 *                    or fullscreen exits.
 */
class ToolbarReveal {
  constructor({ peekDelayMs = 400, armDelayMs = 300, edgeSize = 8, onChange }) {
    this.peekDelayMs = peekDelayMs;
    this.armDelayMs = armDelayMs;
    this.edgeSize = edgeSize;
    this.onChange = onChange || (() => {});
    this.state = 'hidden';
    this.peekTimer = null;
    this.armTimer = null;
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.onChange(state);
  }

  clearTimers() {
    clearTimeout(this.peekTimer);
    clearTimeout(this.armTimer);
    this.peekTimer = null;
    this.armTimer = null;
  }

  reset() {
    this.clearTimers();
    this.setState('hidden');
  }

  pointerMove({ y, buttons, viewportHeight, barTop }) {
    const onEdge = y >= viewportHeight - this.edgeSize;
    const onBarBody = y >= barTop && !onEdge;

    if (this.state === 'open') {
      if (y < barTop) this.reset();
      return;
    }

    if (this.state === 'peek') {
      if (y < barTop) {
        this.reset();
        return;
      }
      // Resting on the bottom edge keeps the bar passive forever; only a
      // deliberate idle pause on the visible bar body makes it interactive.
      if (onBarBody && buttons === 0) {
        if (!this.armTimer) {
          this.armTimer = setTimeout(() => {
            this.armTimer = null;
            this.setState('open');
          }, this.armDelayMs);
        }
      } else {
        clearTimeout(this.armTimer);
        this.armTimer = null;
      }
      return;
    }

    if (onEdge && buttons === 0) {
      if (!this.peekTimer) {
        this.peekTimer = setTimeout(() => {
          this.peekTimer = null;
          this.setState('peek');
        }, this.peekDelayMs);
      }
    } else {
      clearTimeout(this.peekTimer);
      this.peekTimer = null;
    }
  }

  pointerDown(insideToolbar) {
    if (this.state === 'open' && insideToolbar) return;
    this.reset();
  }
}

window.DeskFlowToolbarReveal = ToolbarReveal;
