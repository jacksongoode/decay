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
let me, peer, pc, channel, mic, source, connectedAt, offline;
let nextSent = 0; // sequence number of the next packet we send
let nextExpected = null; // sequence number we expect to receive next
let users = [];
let pending = [];
let queued = [];

const send = (msg) => ws.send(JSON.stringify({ to_id: peer, ...msg }));
const elapsed = () => (performance.now() - connectedAt) / 1000;

// Encode captured audio in 10 ms Opus frames, at the bitrate the decay has reached.
capture.port.onmessage = ({ data }) => {
  if (channel?.readyState !== "open") return;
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
    if (channel.bufferedAmount > 65536) continue; // the network can't keep up; drop rather than lag
    channel.send(message);
  }
};

// Each message is a 1-byte sequence number and an Opus packet. A late packet is dropped; for
// missing ones, Opus synthesizes a stand-in (packet loss concealment), up to 50 ms of it.
function receive({ data }) {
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
  ctx.resume();
  pc = new RTCPeerConnection(await (await fetch("/api/ice-servers")).json());
  pc.onicecandidate = ({ candidate }) => candidate && send({ type: "Candidate", candidate });
  pc.onconnectionstatechange = render;

  // Unordered and never resent, so a lost packet holds nothing up; receive() restores the order.
  channel = pc.createDataChannel("audio", { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
  channel.binaryType = "arraybuffer";
  channel.onmessage = receive;
  channel.onopen = () => (connectedAt = performance.now());

  mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  source = ctx.createMediaStreamSource(mic);
  source.connect(capture);
}

async function call(id) {
  await start(id);
  await pc.setLocalDescription();
  send({ type: "Offer", description: pc.localDescription });
}

async function answer({ from_id, description }) {
  await start(from_id);
  await setRemote(description);
  await pc.setLocalDescription();
  send({ type: "Answer", description: pc.localDescription });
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

function hangup(notify = true) {
  if (notify && peer) send({ type: "Hangup" });
  mic?.getTracks().forEach((track) => track.stop());
  source?.disconnect();
  pc?.close();
  peer = pc = channel = mic = source = nextExpected = connectedAt = null;
  nextSent = 0;
  pending = [];
}

ws.onmessage = async ({ data }) => {
  const m = JSON.parse(data);
  const fromPeer = m.from_id === peer;

  try {
    if (m.type === "Welcome") me = m.user_id;
    if (m.type === "UserList") users = m.users.sort((a, b) => a - b);
    if (m.type === "Offer" && !peer) await answer(m);
    if (m.type === "Answer" && fromPeer) await setRemote(m.description);
    if (m.type === "Candidate" && fromPeer) await addCandidate(m.candidate);
    if (m.type === "Hangup" && fromPeer) hangup(false);
  } catch (error) {
    console.error(error);
    hangup();
  }

  if (peer && !users.includes(peer)) hangup(false);
  render();
};

ws.onclose = () => {
  offline = true;
  render();
};
document.onclick = () => ctx.resume();
ctx.onstatechange = render;
setInterval(showTimeLeft, 200);

function showTimeLeft() {
  const left = connectedAt ? DECAY_SECONDS - elapsed() : null;
  if (peer && ctx.state !== "running") $("time-left").textContent = "tap for audio";
  else if (left === null) $("time-left").textContent = "";
  else $("time-left").textContent = left > 0 ? `${Math.ceil(left)} s` : "gone";
}

// The dot: grey idle, amber connecting, green connected, red lost (or no server).
function callState() {
  if (offline) return "lost";
  if (!peer) return "idle";
  if (pc?.connectionState === "connected") return "connected";
  return ["failed", "disconnected", "closed"].includes(pc?.connectionState) ? "lost" : "connecting";
}

function render() {
  const dot = Object.assign(document.createElement("span"), { className: `dot ${callState()}` });
  $("status").replaceChildren(dot, offline ? "offline" : "You");
  showTimeLeft();

  $("users").replaceChildren(
    ...users
      .filter((id) => id !== me)
      .map((id) => {
        const button = document.createElement("button");
        button.textContent = id === peer ? "Disconnect" : "Connect";
        button.className = id === peer ? "end" : "";
        button.disabled = peer && id !== peer;
        button.onclick = async () => {
          if (id === peer) hangup();
          else await call(id).catch(() => hangup());
          render();
        };
        const li = document.createElement("li");
        li.append(`User ${id}`, button);
        return li;
      }),
  );
}
