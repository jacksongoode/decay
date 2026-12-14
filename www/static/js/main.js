import { createEncoder, createDecoder, Application, Signal, Bandwidth, EncoderCtl } from "/static/vendor/libopus-wasm/index.js";

const $ = (id) => document.getElementById(id);

// Opus works at 48 kHz; the browser resamples the mic to match. 10 ms frames keep the delay
// low without the quality loss of shorter ones.
const RATE = 48000;
const FRAME = RATE / 100;

const ctx = new AudioContext({ sampleRate: RATE });
await ctx.audioWorklet.addModule("/static/js/worklet.js");
const capture = new AudioWorkletNode(ctx, "capture", { channelCount: 1, channelCountMode: "explicit" });
const playback = new AudioWorkletNode(ctx, "playback", { outputChannelCount: [1] });
capture.connect(ctx.destination); // silent, but keeps it running
playback.connect(ctx.destination);

// Low-delay mode uses only CELT, Opus's music coder, and needs 2.5 ms of look-ahead instead of 6.5 ms.
const encoder = await createEncoder({
  channels: 1,
  sampleRate: RATE,
  frameSize: FRAME,
  application: Application.RestrictedLowDelay,
  signal: Signal.Music,
});
// Keep the full 20 kHz band at every bitrate. Left alone, Opus drops to 4 kHz below about 10 kbps,
// an audible step; forced, it decays gradually by spreading fewer bits over the same band.
encoder.encoderCtl(EncoderCtl.SetBandwidth, Bandwidth.Fullband);
const decoder = await createDecoder({ channels: 1, sampleRate: RATE });

// Once connected, the bitrate falls from 256 to 3 kbps over 60 s, by the same factor every second,
// and then nothing is sent. Below about 3 kbps, Opus has nothing left to code anyway.
const DECAY_SECONDS = 60;
const MAX_BITRATE = 256000;
const MIN_BITRATE = 3000;

const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
ws.binaryType = "arraybuffer";
let me, peer, pc, channel, mic, source, connectedAt, offline, heard;
let incoming = null; // an offer waiting to be answered
let nextSent = 0; // sequence number of the next packet we send
let nextExpected = null; // sequence number we expect to receive next
let users = [];
let pending = [];
let queued = [];

const signal = (msg) => ws.send(JSON.stringify({ to_id: peer, ...msg }));
const elapsed = () => (performance.now() - connectedAt) / 1000;

// Encode captured audio in 10 ms Opus frames, at the bitrate the decay has reached.
capture.port.onmessage = ({ data }) => {
  if (!connectedAt) return;
  queued.push(...data);
  while (queued.length >= FRAME) {
    const pcm = Float32Array.from(queued.splice(0, FRAME));
    const progress = elapsed() / DECAY_SECONDS;
    if (progress >= 1) continue; // decayed to nothing
    encoder.setBitrate(Math.round(MAX_BITRATE * (MIN_BITRATE / MAX_BITRATE) ** progress));

    const packet = encoder.encodeFloat(pcm);
    const message = new Uint8Array(packet.length + 1);
    message[0] = nextSent++ & 255;
    message.set(packet, 1);
    send(message);
  }
};

// Directly when the peers are connected, otherwise through the server's relay, prefixed with the
// peer's id. A full send buffer means the network can't keep up: drop rather than lag.
function send(message) {
  if (channel?.readyState === "open") {
    if (channel.bufferedAmount < 65536) channel.send(message);
  } else if (ws.bufferedAmount < 65536) {
    const frame = new Uint8Array(4 + message.length);
    new DataView(frame.buffer).setUint32(0, peer);
    frame.set(message, 4);
    ws.send(frame);
  }
}

// Each message is a 1-byte sequence number and an Opus packet. A late packet is dropped; for
// missing ones, Opus synthesizes a stand-in (packet loss concealment), up to 50 ms of it.
function receive({ data }) {
  if (!heard) {
    heard = true; // the dot turns green
    render();
  }
  const message = new Uint8Array(data);
  const missing = nextExpected === null ? 0 : (message[0] - nextExpected) & 255;
  if (missing >= 128) return; // older than packets already played
  for (let i = 0; i < Math.min(missing, 5); i++) {
    playback.port.postMessage(decoder.decodePacketLossFloat(FRAME));
  }
  playback.port.postMessage(decoder.decodeFloat(message.subarray(1)));
  nextExpected = (message[0] + 1) & 255;
}

async function start(id) {
  peer = id;
  ctx.resume(); // allowed here: start() always follows a click
  pc = new RTCPeerConnection(await (await fetch("/api/ice-servers")).json());
  pc.onicecandidate = ({ candidate }) => candidate && signal({ type: "Candidate", candidate });

  // Unordered and never resent, so a lost packet holds nothing up; receive() restores the order.
  channel = pc.createDataChannel("audio", { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
  channel.binaryType = "arraybuffer";
  channel.onmessage = receive;

  mic = await navigator.mediaDevices.getUserMedia({
    // "all" also cancels our Web Audio playback, not just WebRTC tracks; older browsers read it as true.
    audio: { echoCancellation: "all", noiseSuppression: false, autoGainControl: false },
  });
  source = ctx.createMediaStreamSource(mic);
  source.connect(capture);
}

async function call(id) {
  await start(id);
  await pc.setLocalDescription();
  signal({ type: "Offer", description: pc.localDescription });
}

async function answer({ from_id, description }) {
  await start(from_id);
  await setRemote(description);
  await pc.setLocalDescription();
  signal({ type: "Answer", description: pc.localDescription });
  connectedAt = performance.now();
}

// Candidates can arrive before the remote description is set; hold them until it is.
async function setRemote(description) {
  await pc.setRemoteDescription(description);
  for (const candidate of pending.splice(0)) await pc.addIceCandidate(candidate);
}

async function addCandidate(candidate) {
  if (pc?.remoteDescription) await pc.addIceCandidate(candidate);
  else pending.push(candidate);
}

// The caller gave up (or left) before we answered.
function stopRinging() {
  incoming = null;
  pending = [];
}

function hangup(notify = true) {
  if (notify && peer) signal({ type: "Hangup" });
  mic?.getTracks().forEach((track) => track.stop());
  source?.disconnect();
  pc?.close();
  peer = pc = channel = mic = source = nextExpected = connectedAt = heard = null;
  nextSent = 0;
  pending = [];
}

ws.onmessage = async ({ data }) => {
  // Binary messages are relayed audio, prefixed with the sender's id.
  if (data instanceof ArrayBuffer) {
    if (new DataView(data).getUint32(0) === peer) receive({ data: data.slice(4) });
    return;
  }

  const m = JSON.parse(data);
  const fromPeer = m.from_id === peer;

  try {
    if (m.type === "Welcome") me = m.user_id;
    if (m.type === "UserList") users = m.users.sort((a, b) => a - b);
    if (m.type === "Offer" && !peer && !incoming) incoming = m; // rings until answered
    if (m.type === "Answer" && fromPeer) {
      await setRemote(m.description);
      connectedAt = performance.now();
    }
    if (m.type === "Candidate" && (fromPeer || m.from_id === incoming?.from_id)) await addCandidate(m.candidate);
    if (m.type === "Hangup" && fromPeer) hangup(false);
    if (m.type === "Hangup" && m.from_id === incoming?.from_id) stopRinging();
  } catch (error) {
    console.error(error);
    hangup();
  }

  if (peer && !users.includes(peer)) hangup(false);
  if (incoming && !users.includes(incoming.from_id)) stopRinging();
  render();
};

ws.onclose = () => {
  offline = true;
  render();
};
document.onclick = () => ctx.resume();
ctx.onstatechange = render;
// The signal icon's four bars (after its dot), dimmed one by one over the decay.
const bars = [...$("signal").querySelectorAll("path")].slice(1);

// When the decay has run its course, the call ends.
setInterval(() => {
  if (connectedAt && elapsed() >= DECAY_SECONDS) {
    hangup();
    render();
  }
  showDecay();
}, 200);

function showDecay() {
  const left = connectedAt ? DECAY_SECONDS - elapsed() : null;
  const lit = left === null ? 0 : Math.ceil((bars.length * left) / DECAY_SECONDS);
  $("signal").style.display = left === null ? "none" : "";
  bars.forEach((bar, i) => (bar.style.opacity = i < lit ? 1 : 0.2));

  if (peer && ctx.state !== "running") $("time-left").textContent = "tap for audio";
  else if (incoming || (peer && left === null)) $("time-left").textContent = "ringing";
  else $("time-left").textContent = left === null ? "" : `${Math.ceil(left)} s`;
}

// The dot: grey idle, amber while ringing or until the peer's audio arrives (by either path),
// then green; red offline.
function callState() {
  if (offline) return "lost";
  if (!peer) return incoming ? "connecting" : "idle";
  return heard ? "connected" : "connecting";
}

function render() {
  document.querySelector("main").hidden = !users.length && !offline; // until we know who's here
  const dot = Object.assign(document.createElement("span"), { className: `dot ${callState()}` });
  $("status").replaceChildren(dot, offline ? "offline" : users.length > 1 ? "You" : "no one's there");
  showDecay();

  $("users").replaceChildren(
    ...users
      .filter((id) => id !== me)
      .map((id) => {
        const ringing = id === incoming?.from_id;
        const button = document.createElement("button");
        button.textContent = id === peer ? "disconnect" : ringing ? "answer" : "connect";
        button.className = id === peer ? "end" : ringing ? "answer" : "";
        button.disabled = Boolean((peer || incoming) && id !== peer && !ringing);
        // Answering takes a click too, which is what lets the browser start audio.
        button.onclick = async () => {
          if (id === peer) hangup();
          else {
            const offer = incoming;
            incoming = null;
            await (offer ? answer(offer) : call(id)).catch(() => hangup());
          }
          render();
        };
        const li = document.createElement("li");
        li.append(`User ${id}`, button);
        return li;
      }),
  );
}
