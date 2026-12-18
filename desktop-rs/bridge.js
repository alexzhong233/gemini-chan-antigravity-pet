// @author zhongzhaorui
// Injected into every Tauri WebView via initialization_script.
// Exposes window.pet / window.hub / window.stack with the same signatures as
// desktop/preload.cjs, desktop/hub-preload.cjs and desktop/stack-preload.cjs.
(function () {
  'use strict';

  var EVENT_NAMES = [
    'pet:update', 'pet:quote', 'pet:chime', 'pet:cursor', 'pet:ring-layout',
    'pet:dismiss-report', 'pet:measure', 'hub:update', 'stack:update'
  ];
  var listeners = Object.create(null);
  var pending = Object.create(null);
  var registered = Object.create(null);

  function rawInvoke(command, args) {
    var internals = window.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      return internals.invoke(command, args);
    }
    var core = window.__TAURI__ && window.__TAURI__.core;
    if (core && typeof core.invoke === 'function') {
      return core.invoke(command, args);
    }
    return Promise.reject(new Error('Tauri IPC is unavailable'));
  }

  function ipcInvoke(channel, payload) {
    return rawInvoke('ipc_invoke', {
      channel: channel,
      payload: payload === undefined ? null : payload
    });
  }

  function ipcSend(channel, payload) {
    try {
      rawInvoke('ipc_send', {
        channel: channel,
        payload: payload === undefined ? null : payload
      }).catch(function () {});
    } catch (_error) {
      // Fire-and-forget channels ignore transport failures.
    }
  }

  function extractPayload(event) {
    if (event && typeof event === 'object' &&
        Object.prototype.hasOwnProperty.call(event, 'event') &&
        Object.prototype.hasOwnProperty.call(event, 'id') &&
        Object.prototype.hasOwnProperty.call(event, 'payload')) {
      return event.payload;
    }
    return event;
  }

  function dispatch(name, event) {
    var payload = extractPayload(event);
    var set = listeners[name];
    if (!set || set.size === 0) {
      var queue = pending[name] || (pending[name] = []);
      queue.push(payload);
      if (queue.length > 32) queue.shift();
      return;
    }
    set.forEach(function (callback) {
      try {
        callback(payload);
      } catch (error) {
        console.error('Bridge listener error for ' + name, error);
      }
    });
  }

  function currentWindowLabel() {
    var meta = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.metadata;
    if (meta && meta.currentWindow && meta.currentWindow.label) {
      return meta.currentWindow.label;
    }
    var ww = window.__TAURI__ && window.__TAURI__.webviewWindow;
    if (ww && typeof ww.getCurrentWebviewWindow === 'function') {
      try {
        var win = ww.getCurrentWebviewWindow();
        if (win && win.label) return win.label;
      } catch (_error) {}
    }
    try {
      var kind = new URLSearchParams(window.location.search).get('kind');
      if (kind === 'quota' || kind === 'context') return kind;
    } catch (_error) {}
    if (window.location.pathname.indexOf('hub.html') !== -1) return 'hub';
    if (window.location.pathname.indexOf('stack.html') !== -1) return 'stack';
    return 'character';
  }

  function ensureListeners() {
    var tauri = window.__TAURI__;
    if (!tauri || !tauri.event || typeof tauri.event.listen !== 'function') return;
    var prefix = currentWindowLabel() + ':';
    EVENT_NAMES.forEach(function (name) {
      if (registered[name]) return;
      registered[name] = true;
      try {
        Promise.resolve(tauri.event.listen(prefix + name, function (event) {
          dispatch(name, event);
        })).catch(function () {
          registered[name] = false;
        });
      } catch (_error) {
        registered[name] = false;
      }
    });
  }

  function addListener(name, callback) {
    if (typeof callback !== 'function') return function () {};
    var set = listeners[name] || (listeners[name] = new Set());
    set.add(callback);
    ensureListeners();
    var queued = pending[name];
    if (queued && queued.length) {
      pending[name] = [];
      queued.forEach(function (payload) {
        try { callback(payload); } catch (error) { console.error(error); }
      });
    }
    return function () { set.delete(callback); };
  }

  window.pet = {
    init: function () { return ipcInvoke('pet:init'); },
    ready: function () { return ipcSend('pet:ready'); },
    onUpdate: function (callback) { return addListener('pet:update', callback); },
    onQuote: function (callback) { return addListener('pet:quote', callback); },
    onChime: function (callback) { return addListener('pet:chime', callback); },
    onCursor: function (callback) { return addListener('pet:cursor', callback); },
    onRingLayout: function (callback) { return addListener('pet:ring-layout', callback); },
    onDismissReport: function (callback) { return addListener('pet:dismiss-report', callback); },
    onMeasure: function (callback) { return addListener('pet:measure', callback); },
    setHitRegions: function (rects) { return ipcSend('pet:hit-regions', rects); },
    toyNear: function (manual) { return ipcSend('pet:toy-near', manual); },
    putToyAway: function () { return ipcSend('pet:toy-away'); },
    openReport: function () { return ipcSend('pet:report-open'); },
    reportQuota: function () { return ipcSend('pet:report-quota'); },
    oneShotEnded: function (token) { return ipcSend('pet:one-shot-ended', token); },
    headpat: function () { return ipcSend('pet:headpat'); },
    startDrag: function (point) { return ipcSend('pet:drag-start', point); },
    moveDrag: function (point) { return ipcSend('pet:drag-move', point); },
    finishDrag: function (point) { return ipcInvoke('pet:drag-end', point); },
    cancelDrag: function () { return ipcSend('pet:drag-cancel'); },
    menu: function () { return ipcSend('pet:menu'); },
    toggleClickOverlays: function () { return ipcSend('pet:toggle-click-overlays'); },
    toggleHub: function () { return ipcSend('pet:hub-toggle'); },
    openHub: function () { return ipcSend('pet:hub-open'); }
  };

  window.hub = {
    init: function () { return ipcInvoke('hub:init'); },
    refresh: function () { return ipcInvoke('hub:refresh'); },
    close: function () { return ipcSend('hub:close'); },
    focus: function () { return ipcSend('hub:focus'); },
    reply: function (payload) { return ipcInvoke('hub:reply', payload); },
    newChat: function (payload) { return ipcInvoke('hub:new-chat', payload); },
    decideApproval: function (payload) { return ipcInvoke('hub:decide-approval', payload); },
    onUpdate: function (callback) { return addListener('hub:update', callback); }
  };

  window.stack = {
    init: function () { return ipcInvoke('stack:init'); },
    onUpdate: function (callback) { return addListener('stack:update', callback); },
    resize: function (height) { return ipcSend('stack:resize', height); },
    openConversation: function (conversationId) {
      return ipcSend('stack:open-conversation', { conversationId: conversationId, tab: 'conversations' });
    },
    openNewChat: function () {
      return ipcSend('stack:open-conversation', { tab: 'new-chat' });
    },
    openHub: function () {
      return ipcSend('stack:open-conversation', { tab: 'conversations' });
    },
    collapse: function () { return ipcSend('stack:collapse'); },
    decideApproval: function (payload) { return ipcInvoke('stack:decide-approval', payload); }
  };

  ensureListeners();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureListeners);
  }
  window.addEventListener('load', ensureListeners);
})();
