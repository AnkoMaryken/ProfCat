/* HarmonyOS ArkWeb 平台桥：把现有 Tauri invoke 调用转到原生 harmonyBridge。 */
(function () {
  'use strict';
  const native = window.harmonyBridge;
  function errText(e) {
    if (!e) return 'HarmonyOS 原生调用失败';
    if (typeof e === 'string') return e;
    if (e.message) return e.message;
    return String(e);
  }
  window.addEventListener('error', function (e) { console.error('PROFCAT_ERROR ' + (e.message || '') + ' @ ' + (e.filename || '') + ':' + e.lineno); });
  window.addEventListener('unhandledrejection', function (e) { console.error('PROFCAT_REJECTION ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason)); });
  window.__PROFCAT_PLATFORM__ = 'harmony';
  try { document.documentElement.classList.add('harmony'); } catch (_) {}
  var pending = Object.create(null);
  window.__harmonyResolve = function (id, raw) {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    try {
      var data = JSON.parse(raw);
      if (data && data.__error) p.reject(new Error(String(data.__error)));
      else p.resolve(data);
    } catch (e) { p.reject(e); }
  };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { label: 'main' }
    },
    invoke: function (cmd, args) {
      return new Promise(function (resolve, reject) {
        if (!native || typeof native.invoke !== 'function') {
          reject(new Error('HarmonyOS 原生桥未就绪'));
          return;
        }
        var id;
        try { id = String(native.invoke(String(cmd), JSON.stringify(args || {}))); }
        catch (e) { reject(e); return; }
        if (!id || id === '0' || id === 'undefined' || id === 'null') {
          reject(new Error('HarmonyOS 原生桥返回无效请求编号'));
          return;
        }
        pending[id] = { resolve: resolve, reject: reject };
        setTimeout(function () {
          if (pending[id]) { delete pending[id]; reject(new Error('HarmonyOS 原生调用超时')); }
        }, 120000);
      });
    }
  };  var __origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('resource://rawfile/') === 0) {
      var rel = url.substring('resource://rawfile/'.length).split(/[?#]/)[0];
      return window.__TAURI_INTERNALS__.invoke('read_asset', { path: rel }).then(function (text) {
        return new Response(text, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      });
    }
    if (__origFetch) return __origFetch.call(window, input, init);
    return Promise.reject(new Error('fetch unavailable'));
  };
})();
