/** Empty-transcript diagnostics. Never changes capture or recognition state. */
export class CaptureInfo {
  constructor({ box, title, site, audio, heading = null }, tabs = chrome.tabs) {
    // `heading` is the capture row's copy of the title, visible in every state.
    this.el = { box, title, site, audio, heading };
    this.tabs = tabs;
    this.tabId = null;
    this.targetVersion = 0;
    this.source = null;
    this.analyser = null;
    this.timer = null;
    this.track = null;
    this.context = null;
    this.lastAudioAt = -Infinity;
    tabs.onUpdated.addListener((tabId, changes, tab) => {
      // Navigation can expose only status after the metadata grant is revoked.
      if (tabId !== this.tabId
          || (!('title' in changes) && !('url' in changes) && !('status' in changes))) return;
      this.targetVersion += 1;
      this.showTarget(tab);
    });
  }

  async setTarget(tabId, title = '') {
    const version = ++this.targetVersion;
    this.tabId = tabId;
    this.showTarget({ title });
    try {
      const tab = await this.tabs.get(tabId);
      if (version === this.targetVersion) this.showTarget({ ...tab, title: tab.title || title });
    } catch (e) { /* Metadata is optional; failure must not interrupt capture. */ }
  }

  showTarget(tab) {
    this.el.title.textContent = tab.title || 'Tab title unavailable';
    if (this.el.heading) {
      this.el.heading.textContent = this.el.title.textContent;
      // The row shortens a long title with an ellipsis; the tooltip has it whole.
      this.el.heading.title = this.el.title.textContent;
    }
    let site = '';
    try {
      const url = new URL(tab.url);
      // Display only the host, never meeting IDs, tokens, or local file paths.
      if (url.protocol === 'https:' || url.protocol === 'http:') site = url.host;
    } catch (e) { /* Chrome may withhold the URL without an activeTab grant. */ }
    this.el.site.textContent = site;
    this.el.site.hidden = !site;
  }

  connect(stream, context) {
    this.disconnect();
    this.track = stream.getAudioTracks()[0];
    this.context = context;
    this.lastAudioAt = -Infinity;
    try {
      // Sample the captured input, not recognition's synthetic preroll or
      // keep-alive frames. This branch never connects to an output device.
      this.source = context.createMediaStreamSource(stream);
      this.analyser = context.createAnalyser();
      this.analyser.fftSize = 2048;
      this.samples = new Float32Array(this.analyser.fftSize);
      this.source.connect(this.analyser);
    } catch (e) {
      this.releaseMeter();
    }
    this.sample();
    this.timer = setInterval(() => this.sample(), 250);
  }

  sample() {
    // Once text arrives, the hidden diagnostics need no audio analysis.
    if (this.el.box.style.display === 'none') return;
    if (this.track?.readyState !== 'live' || this.context?.state === 'closed') {
      this.showAudio('disconnected', 'Tab audio not connected');
      return;
    }
    if (this.context.state !== 'running' || this.track.muted) {
      this.lastAudioAt = -Infinity;
      this.showAudio('paused', 'Capture connected · audio paused');
      return;
    }
    if (!this.analyser) {
      this.showAudio('unavailable', 'Capture connected · audio level unavailable');
      return;
    }
    try {
      this.analyser.getFloatTimeDomainData(this.samples);
      let energy = 0;
      for (const sample of this.samples) energy += sample * sample;
      // This is sound detection, not voice activity detection. Hold briefly
      // across pauses so the label does not flicker between spoken words.
      const now = performance.now();
      if (energy / this.samples.length > 0.000001) this.lastAudioAt = now;
      const audible = now - this.lastAudioAt < 1200;
      this.showAudio(audible ? 'audio' : 'silent', audible
        ? 'Capture connected · audio detected'
        : 'Capture connected · no audio detected');
    } catch (e) {
      this.releaseMeter();
      this.showAudio('unavailable', 'Capture connected · audio level unavailable');
    }
  }

  showAudio(state, text) {
    this.el.audio.dataset.state = state;
    if (this.el.audio.textContent !== text) this.el.audio.textContent = text;
  }

  releaseMeter() {
    try { this.source?.disconnect(); } catch (e) { /* already disconnected */ }
    try { this.analyser?.disconnect(); } catch (e) { /* already disconnected */ }
    this.source = this.analyser = this.samples = null;
  }

  disconnect() {
    clearInterval(this.timer);
    this.timer = null;
    this.releaseMeter();
    this.track = this.context = null;
    this.showAudio('disconnected', 'Tab audio not connected');
  }
}
