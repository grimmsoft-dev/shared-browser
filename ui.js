// Toolbar + the sending side of the live stream.
const $ = (id) => document.getElementById(id);
const url = $('url');

// ---------- toolbar ----------

$('back').onclick = () => api.send('back');
$('fwd').onclick = () => api.send('forward');
$('reload').onclick = () => api.send('reload');
$('toggle').onclick = () => api.send('toggle-share');
$('obs').onclick = () => api.send('toggle-obs');
// After a search finds no one, the address bar takes a connection code instead.
let codeMode = false;
const PLACEHOLDER = url.placeholder;
function setCodeMode(on, hint) {
  codeMode = on;
  url.placeholder = on ? hint || 'Type the code from the other computer and press Enter' : PLACEHOLDER;
  if (on) { url.value = ''; url.focus(); }
}
url.onkeydown = (e) => {
  if (e.key === 'Escape' && codeMode) { setCodeMode(false); url.blur(); return; }
  if (e.key !== 'Enter') return;
  if (codeMode) { api.send('connect-code', url.value); return; }
  api.send('go', url.value);
  url.blur();
};
url.onblur = () => { if (codeMode && !url.value) setCodeMode(false); };
url.onfocus = () => url.select();

let address = '';
let viewerCount = '';
let code = '';
let showingCode = null;
$('live').onclick = () => {
  if (!address) return;
  api.send('copy', address);
  $('count').textContent = code ? `Code: ${code}` : 'Link copied';
  clearTimeout(showingCode);
  showingCode = setTimeout(() => { showingCode = null; $('count').textContent = viewerCount; }, 8000);
};

let watching = false;
let searching = false;
$('connect').onclick = () => api.send(watching ? 'disconnect' : 'connect');

function connectLabel() {
  if (searching) return;
  $('connect').textContent = watching ? 'Disconnect' : 'Connect';
}

api.on('state', (s) => {
  watching = !!s.watching;
  if (document.activeElement !== url && !codeMode) url.value = s.watching ? 'Watching ' + s.watching : s.url;
  $('back').disabled = !s.canBack;
  $('fwd').disabled = !s.canForward;
  $('reload').innerHTML = s.loading ? '&#10005;' : '&#8635;';
  connectLabel();
});
api.on('share', (s) => {
  address = s.address;
  code = s.code;
  viewerCount = `${s.viewers} watching`;
  $('live').hidden = !s.sharing;
  if (!showingCode) $('count').textContent = viewerCount;
  const page = s.sharing && s.mode !== 'obs', obs = s.sharing && s.mode === 'obs';
  $('toggle').textContent = page ? 'Stop sharing' : 'Share';
  $('toggle').classList.toggle('on', page);
  $('obs').textContent = obs ? 'Stop sharing OBS' : 'Share OBS';
  $('obs').classList.toggle('on', obs);
});
api.on('obs-status', () => {
  // OBS is closed, or its plugin is switched off
  const b = $('obs');
  b.textContent = 'OBS is not ready';
  b.disabled = true;
  setTimeout(() => { b.disabled = false; b.textContent = 'Share OBS'; }, 2500);
});
api.on('connect-status', (status) => {
  const b = $('connect');
  if (status === 'searching') { searching = true; b.disabled = true; b.textContent = 'Searching…'; return; }
  b.disabled = false;
  searching = false;
  connectLabel();
  if (status === 'ok') { setCodeMode(false); url.blur(); }
  else if (status === 'none') setCodeMode(true, 'No one found nearby. Type the code from the other computer and press Enter');
  else if (status === 'badcode') setCodeMode(true, 'That code is not right. Codes look like ABCD-1234');
  else if (status === 'unreachable') setCodeMode(true, 'Could not reach that computer. Check the code, or the two wifi networks may be kept apart');
});
api.on('focus-url', () => url.focus());

// ---------- live stream ----------

let stream = null;
let streamPromise = null;
const peers = new Map(); // viewer id -> { pc, dc }

function getStream() {
  if (stream) return Promise.resolve(stream);
  if (!streamPromise) {
    streamPromise = navigator.mediaDevices
      .getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      })
      .then((s) => {
        stream = s;
        const v = s.getVideoTracks()[0];
        if (v) v.contentHint = 'motion';
        const a = s.getAudioTracks()[0];
        if (a) a.contentHint = 'music';
        // If capture ever drops (rare), start again and reconnect everyone.
        if (v) v.onended = () => {
          if (stream !== s) return;
          window.hostStop();
          api.send('rejoin');
        };
        return s;
      })
      .finally(() => (streamPromise = null));
  }
  return streamPromise;
}

// Ask for full-quality stereo sound instead of voice-call mono.
function stereo(sdp) {
  return sdp.replace(/a=fmtp:(\d+) (.*useinbandfec=1[^\r\n]*)/g, (m, pt, rest) =>
    /stereo=1/.test(rest) ? m : `a=fmtp:${pt} ${rest};stereo=1;sprop-stereo=1;maxaveragebitrate=256000`
  );
}

// WebRTC starts video at a trickle and shrinks the picture when unsure of the
// network. On a home network there is plenty of room, so start high and stay high.
function boost(sdp) {
  const at = sdp.indexOf('m=video');
  if (at < 0) return sdp;
  const end = sdp.indexOf('\r\nm=', at);
  let video = end < 0 ? sdp.slice(at) : sdp.slice(at, end);
  const extra = 'x-google-start-bitrate=10000;x-google-min-bitrate=3000;x-google-max-bitrate=25000';
  for (const m of [...video.matchAll(/a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\/90000/g)]) {
    const pt = m[1];
    const fmtp = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
    if (fmtp.test(video)) video = video.replace(fmtp, (line) => `${line};${extra}`);
    else video = video.replace(m[0], `${m[0]}\r\na=fmtp:${pt} ${extra}`);
  }
  return sdp.slice(0, at) + video + (end < 0 ? '' : sdp.slice(end));
}

// Prefer H.264: graphics cards encode and decode it themselves, which keeps full
// resolution affordable on both computers.
function preferH264(pc) {
  try {
    const tr = pc.getTransceivers().find((t) => t.sender.track?.kind === 'video');
    const codecs = RTCRtpSender.getCapabilities('video').codecs;
    const first = codecs.filter((c) => /h264/i.test(c.mimeType));
    if (tr && first.length) tr.setCodecPreferences([...first, ...codecs.filter((c) => !/h264/i.test(c.mimeType))]);
  } catch (e) {
    console.warn('codec preference', e);
  }
}

function iceDone(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const t = setTimeout(resolve, 1500);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
    });
  });
}

function drop(id) {
  const p = peers.get(id);
  if (!p) return;
  peers.delete(id);
  try { p.pc.close(); } catch {}
}

window.hostJoin = async (id) => {
  drop(id);
  const s = await getStream();
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel('cursor', { ordered: false, maxRetransmits: 0 });
  peers.set(id, { pc, dc });
  s.getTracks().forEach((t) => pc.addTrack(t, s));
  preferH264(pc);
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop(id);
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription({ type: 'offer', sdp: stereo(offer.sdp) });
  await iceDone(pc);
  if (peers.get(id)?.pc !== pc) return;
  api.send('signal-out', id, { type: 'offer', sdp: pc.localDescription.sdp });
};

window.hostStop = () => {
  for (const id of [...peers.keys()]) drop(id);
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
};

api.on('signal-in', async (id, msg) => {
  const p = peers.get(id);
  if (!p || msg.type !== 'answer') return;
  try {
    await p.pc.setRemoteDescription({ type: 'answer', sdp: boost(stereo(msg.sdp)) });
    // Local network: spend bandwidth freely for a sharp picture.
    for (const sender of p.pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      const params = sender.getParameters();
      if (!params.encodings?.length) continue;
      params.degradationPreference = 'maintain-resolution'; // never blur; drop frames first
      params.encodings[0].maxBitrate = 25_000_000;
      params.encodings[0].maxFramerate = 30;
      params.encodings[0].scaleResolutionDownBy = 1;
      await sender.setParameters(params);
    }
  } catch (e) {
    console.error('answer', e);
  }
});

api.on('viewer-leave', (id) => {
  drop(id);
  // Nobody watching: stop capturing so the browser runs at full speed.
  if (peers.size === 0 && stream) window.hostStop();
});

api.on('cursor', (msg) => {
  const text = JSON.stringify(msg);
  for (const { dc } of peers.values()) if (dc.readyState === 'open') dc.send(text);
});
