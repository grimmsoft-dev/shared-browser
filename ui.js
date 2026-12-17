// Toolbar + the sending side of the live stream.
const $ = (id) => document.getElementById(id);
const url = $('url');

// ---------- toolbar ----------

$('back').onclick = () => api.send('back');
$('fwd').onclick = () => api.send('forward');
$('reload').onclick = () => api.send('reload');
$('toggle').onclick = () => api.send('toggle-share');
url.onkeydown = (e) => {
  if (e.key === 'Enter') { api.send('go', url.value); url.blur(); }
};
url.onfocus = () => url.select();

let address = '';
$('addr').onclick = () => {
  if (!address) return;
  api.send('copy', address);
  $('addr').textContent = 'copied!';
  setTimeout(() => ($('addr').textContent = address.replace('http://', '')), 900);
};

api.on('state', (s) => {
  if (document.activeElement !== url) url.value = s.url;
  $('back').disabled = !s.canBack;
  $('fwd').disabled = !s.canForward;
  $('reload').innerHTML = s.loading ? '&#10005;' : '&#8635;';
});
api.on('share', (s) => {
  address = s.address;
  $('share').classList.toggle('live', s.sharing);
  $('addr').textContent = s.address.replace('http://', '');
  $('count').textContent = s.sharing ? `· ${s.viewers} watching` : '· sharing off';
  $('toggle').textContent = s.sharing ? 'Stop' : 'Share';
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
    await p.pc.setRemoteDescription({ type: 'answer', sdp: stereo(msg.sdp) });
    // Local network: spend bandwidth freely for a sharp picture.
    for (const sender of p.pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      const params = sender.getParameters();
      if (!params.encodings?.length) continue;
      params.encodings[0].maxBitrate = 12_000_000;
      params.encodings[0].maxFramerate = 30;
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
