'use strict';
/**
 * Isolated bridge for the glow renderer: one inbound channel, one ready ping.
 * The renderer never gets Node access.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('glowBridge', {
  /** Subscribe to main-process messages; returns an unsubscribe function. */
  on(listener) {
    const handler = (_event, message) => listener(message);
    ipcRenderer.on('glow', handler);
    return () => ipcRenderer.off('glow', handler);
  },
  /** Report the first paint metrics so main can answer the host. */
  ready(payload) {
    ipcRenderer.send('glow-ready', payload);
  },
  /** Periodic renderer metrics (drop to zero frames when paused). */
  metric(payload) {
    ipcRenderer.send('glow-metric', payload);
  },
  /** Unrecoverable renderer fault (lost GL context, shader failure). */
  error(payload) {
    ipcRenderer.send('glow-error', payload);
  },
});
