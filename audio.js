/* ============================================================
 * audio.js — Web Audio ベースのサウンドエンジン
 *  - BGM の再生位置を「正確なクロック」として使う
 *  - SE は AudioBuffer を都度生成せず、事前に合成して使い回す
 * ============================================================ */
(function (global) {
  'use strict';

  // file:// （ローカル保存して直接開いた場合）は Web Audio への
  // メディア接続が無音になるため、要素の直接再生に切り替える
  var IS_FILE = (function () {
    try { return global.location.protocol === 'file:'; } catch (e) { return false; }
  })();

  var AudioEngine = function () {
    this.ctx = null;
    this.bgm = null;          // HTMLAudioElement (decode しない: ストリーミング)
    this.srcNode = null;
    this.gainBgm = null;
    this.startCtxTime = 0;    // ctx.currentTime when playback started
    this.startOffset = 0;     // BGM offset (sec) at start
    this.buffers = {};
    this.seVolume = 0.7;
    this.bgmVolume = 0.85;
    this.playing = false;
    this.duration = 0;
    this.latency = 0;      // 出力レイテンシ補正（秒）
    this.fileMode = IS_FILE;   // file:// 直開きモード
  };

  AudioEngine.prototype.measureLatency = function () {
    // file:// モードはメディア要素の直接再生なので ctx レイテンシ補正は不要
    if (IS_FILE) { this.latency = 0; return 0; }
    if (!this.ctx) return 0;
    var base = this.ctx.baseLatency || 0;
    var out = this.ctx.outputLatency || 0;
    var v = base + out;
    if (!isFinite(v) || v < 0) v = 0;
    // 過剰補正を避ける
    this.latency = Math.min(0.25, v);
    return this.latency;
  };

  AudioEngine.prototype.init = function () {
    if (this.ctx) return;
    var AC = global.AudioContext || global.webkitAudioContext;
    this.ctx = new AC({ latencyHint: 'interactive' });
    this.gainBgm = this.ctx.createGain();
    this.gainBgm.gain.value = this.bgmVolume;
    this.gainBgm.connect(this.ctx.destination);
    this.buildSE();
  };

  AudioEngine.prototype.resume = function () {
    if (!this.ctx) this.init();
    if (this.ctx.state === 'suspended') return this.ctx.resume();
    return Promise.resolve();
  };

  /* ---------- SE synthesis ---------- */
  AudioEngine.prototype._makeBuffer = function (dur, fn) {
    var sr = this.ctx.sampleRate;
    var len = Math.max(1, Math.floor(sr * dur));
    var buf = this.ctx.createBuffer(1, len, sr);
    var d = buf.getChannelData(0);
    for (var i = 0; i < len; i++) d[i] = fn(i / sr, i);
    return buf;
  };

  AudioEngine.prototype._noise = function () {
    return Math.random() * 2 - 1;
  };

  AudioEngine.prototype.buildSE = function () {
    var self = this;
    var sr = this.ctx.sampleRate;

    // --- tap: 短いクリック + 高域の「コッ」
    this.buffers.tap = this._makeBuffer(0.16, function (t) {
      var env = Math.exp(-t * 46);
      var tone = Math.sin(2 * Math.PI * 1180 * t) * 0.55
               + Math.sin(2 * Math.PI * 2360 * t) * 0.22
               + self._noise() * Math.exp(-t * 120) * 0.5;
      return tone * env * 0.62;
    });

    // --- flick: 上昇スイープ（シュッ）
    this.buffers.flick = this._makeBuffer(0.22, function (t) {
      var p = t / 0.22;
      var f = 700 + 2600 * p * p;
      var env = Math.exp(-t * 11) * (1 - Math.exp(-t * 240));
      var tone = Math.sin(2 * Math.PI * f * t) * 0.5
               + Math.sin(2 * Math.PI * f * 1.5 * t) * 0.2;
      return (tone + self._noise() * 0.16) * env * 0.55;
    });

    // --- perfect: 澄んだチャイム（2音）
    this.buffers.perfect = this._makeBuffer(0.5, function (t) {
      var env = Math.exp(-t * 6.5);
      var a = Math.sin(2 * Math.PI * 1046.5 * t) * Math.exp(-t * 8);
      var b = Math.sin(2 * Math.PI * 1568.0 * t) * Math.exp(-t * 10) * 0.7;
      var c = Math.sin(2 * Math.PI * 2093.0 * t) * Math.exp(-t * 14) * 0.35;
      return (a + b + c) * env * 0.34;
    });

    // --- great
    this.buffers.great = this._makeBuffer(0.4, function (t) {
      var env = Math.exp(-t * 9);
      return (Math.sin(2 * Math.PI * 784 * t) * 0.6 + Math.sin(2 * Math.PI * 1175 * t) * 0.3) * env * 0.3;
    });

    // --- good
    this.buffers.good = this._makeBuffer(0.34, function (t) {
      var env = Math.exp(-t * 11);
      return (Math.sin(2 * Math.PI * 587 * t) * 0.7 + Math.sin(2 * Math.PI * 880 * t) * 0.2) * env * 0.28;
    });

    // --- miss: 低いノイズ
    this.buffers.miss = this._makeBuffer(0.3, function (t) {
      var env = Math.exp(-t * 10);
      return (self._noise() * 0.5 + Math.sin(2 * Math.PI * 130 * t) * 0.45) * env * 0.3;
    });

    // --- ui tap
    this.buffers.ui = this._makeBuffer(0.1, function (t) {
      var env = Math.exp(-t * 55);
      return (Math.sin(2 * Math.PI * 1500 * t) * 0.5 + Math.sin(2 * Math.PI * 2250 * t) * 0.2) * env * 0.3;
    });

    // --- countdown tick
    this.buffers.tick = this._makeBuffer(0.18, function (t) {
      var env = Math.exp(-t * 22);
      return (Math.sin(2 * Math.PI * 880 * t) * 0.5 + self._noise() * 0.1) * env * 0.32;
    });
  };

  AudioEngine.prototype.playSE = function (name, volScale) {
    if (!this.ctx || this.seVolume <= 0) return;
    var buf = this.buffers[name];
    if (!buf) return;
    var src = this.ctx.createBufferSource();
    src.buffer = buf;
    var g = this.ctx.createGain();
    g.gain.value = this.seVolume * (volScale == null ? 1 : volScale);
    src.connect(g); g.connect(this.ctx.destination);
    src.start();
  };

  /* ---------- BGM ---------- */
  AudioEngine.prototype.load = function (url) {
    var self = this;
    return new Promise(function (resolve) {
      if (self.bgm) { self.bgm.pause(); self.bgm.src = ''; self.bgm = null; }
      var el = new Audio();
      el.src = url;
      el.preload = 'auto';
      // file:// では crossOrigin を付けると読み込み自体が失敗する
      if (!IS_FILE) el.crossOrigin = 'anonymous';
      el.loop = false;
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        self.duration = el.duration || 0;
        resolve(el);
      }
      el.addEventListener('canplaythrough', finish, { once: true });
      el.addEventListener('loadedmetadata', function(){
        self.duration = el.duration || 0;
        // メタデータが来たら早めに解決（大きいファイルでは canplay を待たない）
        if (el.readyState >= 2) finish();
      });
      el.addEventListener('error', finish, { once: true });
      setTimeout(finish, 15000);
      el.load();
      self.bgm = el;
    });
  };

  AudioEngine.prototype._connectBgm = function () {
    // file:// では MediaElementSource を経由すると無音になるため直結で鳴らす
    if (IS_FILE) return;
    if (this.srcNode || !this.bgm) return;
    try {
      this.srcNode = this.ctx.createMediaElementSource(this.bgm);
      this.srcNode.connect(this.gainBgm);
    } catch (e) {
      this.srcNode = null;
    }
  };

  AudioEngine.prototype.playAt = function (offsetSec) {
    if (!this.ctx) this.init();
    this._connectBgm();
    if (!this.bgm) return;
    offsetSec = Math.max(0, offsetSec || 0);
    try { this.bgm.currentTime = offsetSec; } catch (e) {}
    this.measureLatency();
    this.startCtxTime = this.ctx.currentTime;
    this.startOffset = offsetSec;
    this.playing = true;
    // file:// モードでは要素の音量を直接制御する
    if (IS_FILE) {
      try { this.bgm.volume = this.bgmVolume; } catch (e) {}
      this.bgm.muted = false;
    }
    var p = this.bgm.play();
    if (p && p.catch) p.catch(function () {});
  };

  /* 現在の再生位置（秒）。BGM の currentTime を優先し、
     停止/バッファリング時は ctx ベースで補間する */
  AudioEngine.prototype.time = function () {
    if (!this.bgm || !this.playing) return this.startOffset;
    var t = this.bgm.currentTime;
    if (this.bgm.paused || this.bgm.readyState < 2) {
      t = this.startOffset + (this.ctx.currentTime - this.startCtxTime);
    }
    // 出力レイテンシ分だけ「耳に届いている音」は遅れている
    t -= this.latency;
    return t < 0 ? 0 : t;
  };

  AudioEngine.prototype.pause = function () {
    if (!this.bgm) return;
    this.startOffset = this.time();
    this.bgm.pause();
    this.playing = false;
  };

  AudioEngine.prototype.resumePlay = function () {
    if (!this.bgm) return;
    this.playAt(this.startOffset);
  };

  AudioEngine.prototype.stop = function () {
    this.playing = false;
    if (this.bgm) { try { this.bgm.pause(); this.bgm.currentTime = 0; } catch (e) {} }
  };

  AudioEngine.prototype.setBgmVolume = function (v) {
    this.bgmVolume = v;
    if (this.gainBgm) this.gainBgm.gain.value = v;
    if (IS_FILE && this.bgm) { try { this.bgm.volume = v; } catch (e) {} }
  };

  AudioEngine.prototype.setSEVolume = function (v) {
    this.seVolume = Math.max(0, Math.min(1, v));
  };

  global.AudioEngine = AudioEngine;
})(window);
