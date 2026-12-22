'use strict';

const $ = (id) => document.getElementById(id);
const loginMessage = $('login-message');
const identity = $('identity');
const audioCard = $('audio-card');
const connectionPill = $('connection-pill');
const connectionText = $('connection-text');
const connectButton = $('connect-button');
const micButton = $('mic-button');
const micDescription = $('mic-description');
const inputSelect = $('input-device');
const outputSelect = $('output-device');
const volumeSlider = $('volume-slider');
const volumeValue = $('volume-value');
const nearbyList = $('nearby-list');
const nearbyCount = $('nearby-count');
const audioMessage = $('audio-message');
const outputElement = $('voice-output');

const SESSION_STORAGE_KEY = 'crossvoice.session.v1';
const PCM_RATE = 16000;
const PCM_SAMPLES_PER_FRAME = 320;
const speakers = new Map();

let playerSession = null;
let socket = null;
let audioContext = null;
let outputDestination = null;
let micStream = null;
let micSource = null;
let micWorklet = null;
let silentGain = null;
let microphoneEnabled = false;
let audioConnected = false;
let currentRange = 32;
let currentVolume = 1;

function setConnection(state, label) {
  connectionPill.classList.remove('online', 'connecting', 'offline');
  connectionPill.classList.add(state);
  connectionText.textContent = label;
}

function setMessage(message, kind = '') {
  audioMessage.textContent = message;
  audioMessage.classList.remove('error', 'success', 'warn');
  if (kind) audioMessage.classList.add(kind);
}

function setLoginMessage(message) {
  loginMessage.textContent = message;
}

function getStoredSession() {
  try {
    const stored = localStorage.getItem(SESSION_STORAGE_KEY);
    return stored ? JSON.parse(stored) : null;
  } catch {
    localStorage.removeItem(SESSION_STORAGE_KEY);
    return null;
  }
}

async function claimLinkCode() {
  const url = new URL(window.location.href);
  const pathMatch = url.pathname.match(/^\/([A-HJ-NP-Z2-9]{8})\/?$/i);
  const code = pathMatch ? pathMatch[1].toUpperCase() : '';
  const legacyToken = url.searchParams.get('token') || '';
  if (!code && !legacyToken) return null;

  setLoginMessage(code
    ? 'Checking your Minecraft pairing code…'
    : 'Checking your older one-time Minecraft link…');
  const payload = code ? { code } : { token: legacyToken };
  const response = await fetch('/api/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not verify this code.');

  playerSession = data;
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(data));
  // Remove the one-time code from the address bar after it has been claimed.
  window.history.replaceState({}, '', '/');
  return data;
}

function showIdentity() {
  if (!playerSession) return;
  identity.textContent = `Linked player: ${playerSession.name}`;
  identity.classList.remove('hidden');
  $('login-card').classList.add('hidden');
  audioCard.classList.remove('locked');
  connectButton.disabled = false;
  setLoginMessage(`Connected to the Minecraft account ${playerSession.name}.`);
}

async function initializeIdentity() {
  try {
    const tokenSession = await claimLinkCode();
    if (tokenSession) {
      showIdentity();
      return;
    }
    playerSession = getStoredSession();
    if (playerSession?.session && playerSession?.uuid) {
      showIdentity();
      return;
    }
    setLoginMessage('No pairing code found. Join the Minecraft server and use the code shown in chat, or run /voice link.');
  } catch (error) {
    setLoginMessage(error.message);
  }
}

function makeWorkletSource() {
  return `
    class CrossVoicePcmCapture extends AudioWorkletProcessor {
      constructor() {
        super();
        this.phase = 0;
        this.samples = new Int16Array(${PCM_SAMPLES_PER_FRAME});
        this.offset = 0;
      }
      process(inputs, outputs) {
        const output = outputs[0];
        if (output) for (const channel of output) channel.fill(0);
        const input = inputs[0] && inputs[0][0];
        if (!input) return true;
        const step = ${PCM_RATE} / sampleRate;
        for (let i = 0; i < input.length; i++) {
          this.phase += step;
          if (this.phase >= 1) {
            this.phase -= 1;
            const value = Math.max(-1, Math.min(1, input[i]));
            this.samples[this.offset++] = value < 0 ? value * 32768 : value * 32767;
            if (this.offset === ${PCM_SAMPLES_PER_FRAME}) {
              const frame = this.samples;
              this.samples = new Int16Array(${PCM_SAMPLES_PER_FRAME});
              this.offset = 0;
              this.port.postMessage(frame.buffer, [frame.buffer]);
            }
          }
        }
        return true;
      }
    }
    registerProcessor('crossvoice-pcm-capture', CrossVoicePcmCapture);
  `;
}

async function createAudioOutput() {
  if (audioContext) {
    await audioContext.resume();
    return;
  }
  audioContext = new AudioContext();
  await audioContext.resume();
  outputDestination = audioContext.createMediaStreamDestination();
  outputElement.srcObject = outputDestination.stream;
  outputElement.volume = 1;
  await outputElement.play();
}

function makeWebSocketUrl() {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/voice?session=${encodeURIComponent(playerSession.session)}`;
}

async function connectAudio() {
  if (!playerSession?.session) {
    setMessage('Open your personal /voice link from Minecraft first.', 'warn');
    return;
  }
  connectButton.disabled = true;
  connectButton.textContent = 'Connecting…';
  setConnection('connecting', 'Connecting');
  setMessage('Starting audio output and connecting to the voice relay…');

  try {
    await createAudioOutput();
    socket = new WebSocket(makeWebSocketUrl());
    socket.binaryType = 'arraybuffer';

    socket.addEventListener('open', () => {
      audioConnected = true;
      socket.send(JSON.stringify({ type: 'mic', enabled: false }));
      setConnection('online', 'Connected');
      connectButton.textContent = 'Connected';
      connectButton.disabled = true;
      inputSelect.disabled = false;
      outputSelect.disabled = false;
      volumeSlider.disabled = false;
      micButton.disabled = false;
      $('audio-message').textContent = 'Connected. Turn your microphone on when you are ready to speak.';
      setMessage('Connected. Turn your microphone on when you are ready to speak.', 'success');
      refreshDevices();
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        handleServerMessage(event.data);
      } else {
        handlePcmPacket(event.data);
      }
    });

    socket.addEventListener('close', (event) => {
      audioConnected = false;
      if (microphoneEnabled) stopMicrophone(false);
      setConnection('offline', 'Disconnected');
      connectButton.disabled = false;
      connectButton.textContent = 'Reconnect audio';
      micButton.disabled = true;
      inputSelect.disabled = true;
      outputSelect.disabled = true;
      volumeSlider.disabled = true;
      clearAllSpeakers();
      if (event.code === 4001) {
        setMessage('Another CrossVoice tab connected using this player session. This tab has been disconnected.', 'warn');
      } else if (event.code === 4004) {
        setMessage('You left the Minecraft server. Join again and run /voice to reconnect.', 'warn');
      } else if (event.code === 1006 || event.code === 1001) {
        setMessage('The voice relay disconnected. Check the Minecraft server connection, then reconnect.', 'error');
      } else {
        setMessage('Voice connection closed. Press Reconnect audio to try again.', 'warn');
      }
    });

    socket.addEventListener('error', () => {
      setMessage('Could not reach the voice relay. Check the service URL and try again.', 'error');
    });
  } catch (error) {
    connectButton.disabled = false;
    connectButton.textContent = 'Connect audio';
    setConnection('offline', 'Not connected');
    setMessage(`Audio setup failed: ${error.message}`, 'error');
  }
}

function handleServerMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }

  if (message.type === 'ready') {
    currentRange = Number(message.range) || currentRange;
    return;
  }
  if (message.type === 'nearby') {
    currentRange = Number(message.range) || currentRange;
    updateNearbyPlayers(Array.isArray(message.players) ? message.players : [], message.waitingForPlayer === true);
    return;
  }
  if (message.type === 'server-status' && message.online === false) {
    setMessage('Your Minecraft player disconnected from the server.', 'warn');
  }
}

function updateNearbyPlayers(list, waitingForPlayer) {
  const active = new Set(list.map((player) => player.id));
  for (const [id, speaker] of speakers) {
    if (!active.has(id)) {
      speaker.pan.disconnect();
      speaker.gain.disconnect();
      speakers.delete(id);
    }
  }

  for (const player of list) {
    let speaker = speakers.get(player.id);
    if (!speaker) {
      const pan = audioContext.createStereoPanner();
      const gain = audioContext.createGain();
      pan.connect(gain);
      gain.connect(outputDestination);
      speaker = { pan, gain, nextTime: 0, name: player.name, distance: player.distance, attenuation: player.attenuation };
      speakers.set(player.id, speaker);
    }
    speaker.name = player.name;
    speaker.distance = Number(player.distance) || 0;
    speaker.attenuation = Number(player.attenuation) || 0;
    speaker.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, Number(player.pan) || 0)), audioContext.currentTime, 0.06);
    speaker.gain.gain.setTargetAtTime(speaker.attenuation * currentVolume, audioContext.currentTime, 0.08);
  }

  nearbyCount.textContent = String(list.length);
  nearbyList.replaceChildren();
  if (!list.length) {
    nearbyList.classList.add('empty-state');
    const message = waitingForPlayer
      ? 'Waiting for your Minecraft position…'
      : 'Nobody with an active microphone is close enough right now.';
    nearbyList.innerHTML = `<div class="empty-icon" aria-hidden="true">◌</div><p>${message}</p>`;
    return;
  }

  nearbyList.classList.remove('empty-state');
  for (const player of list) {
    const row = document.createElement('div');
    row.className = 'player-row';
    const avatar = document.createElement('div');
    avatar.className = 'player-avatar';
    avatar.textContent = String(player.name || '?').slice(0, 1).toUpperCase();
    const info = document.createElement('div');
    info.className = 'player-info';
    const name = document.createElement('div');
    name.className = 'player-name';
    name.textContent = player.name || 'Player';
    const distance = document.createElement('div');
    distance.className = 'player-distance';
    distance.textContent = `${Math.round(player.distance)} blocks away`;
    info.append(name, distance);
    const indicator = document.createElement('div');
    indicator.className = 'voice-indicator';
    indicator.setAttribute('aria-label', 'Microphone enabled');
    for (let i = 0; i < 3; i++) indicator.append(document.createElement('i'));
    row.append(avatar, info, indicator);
    nearbyList.append(row);
  }
}

function clearAllSpeakers() {
  for (const speaker of speakers.values()) {
    try { speaker.pan.disconnect(); speaker.gain.disconnect(); } catch { /* already disconnected */ }
  }
  speakers.clear();
  nearbyCount.textContent = '0';
  nearbyList.classList.add('empty-state');
  nearbyList.innerHTML = '<div class="empty-icon" aria-hidden="true">◌</div><p>Connect audio to see players near you.</p>';
}

function bytesToUuid(bytes) {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function handlePcmPacket(arrayBuffer) {
  if (!audioContext || !outputDestination || !(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength !== 16 + PCM_SAMPLES_PER_FRAME * 2) return;
  const bytes = new Uint8Array(arrayBuffer);
  const id = bytesToUuid(bytes.subarray(0, 16));
  const speaker = speakers.get(id);
  if (!speaker) return;

  const view = new DataView(arrayBuffer, 16);
  const samples = new Float32Array(PCM_SAMPLES_PER_FRAME);
  for (let i = 0; i < PCM_SAMPLES_PER_FRAME; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }

  const buffer = audioContext.createBuffer(1, PCM_SAMPLES_PER_FRAME, PCM_RATE);
  buffer.copyToChannel(samples, 0);
  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(speaker.pan);

  const now = audioContext.currentTime;
  let startAt = Math.max(now + 0.025, speaker.nextTime || 0);
  if (startAt > now + 0.22) startAt = now + 0.025;
  speaker.nextTime = startAt + buffer.duration;
  source.start(startAt);
  source.onended = () => source.disconnect();
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const selectedInput = inputSelect.value;
    const selectedOutput = outputSelect.value;
    inputSelect.replaceChildren(new Option('Default microphone', ''));
    outputSelect.replaceChildren(new Option('Default output', ''));
    for (const device of devices) {
      if (device.kind === 'audioinput') {
        inputSelect.add(new Option(device.label || `Microphone ${inputSelect.length}`, device.deviceId));
      } else if (device.kind === 'audiooutput') {
        outputSelect.add(new Option(device.label || `Speaker ${outputSelect.length}`, device.deviceId));
      }
    }
    if ([...inputSelect.options].some((option) => option.value === selectedInput)) inputSelect.value = selectedInput;
    if ([...outputSelect.options].some((option) => option.value === selectedOutput)) outputSelect.value = selectedOutput;
  } catch (error) {
    setMessage(`Could not list audio devices: ${error.message}`, 'warn');
  }
}

async function applyOutputDevice() {
  if (!outputElement.setSinkId) {
    setMessage('This browser does not support selecting a separate output device. Default output will be used.', 'warn');
    return;
  }
  try {
    await outputElement.setSinkId(outputSelect.value || '');
    setMessage('Speaker output updated.', 'success');
  } catch (error) {
    setMessage(`Could not change output device: ${error.message}`, 'error');
  }
}

async function startMicrophone() {
  if (!audioConnected || !socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Connect audio before enabling the microphone.');
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
    throw new Error('Microphone access requires a supported browser and a secure HTTPS website.');
  }

  stopMicrophone(false);
  const deviceId = inputSelect.value;
  const audioConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true
  };
  if (deviceId) audioConstraints.deviceId = { exact: deviceId };
  micStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });

  const sourceUrl = URL.createObjectURL(new Blob([makeWorkletSource()], { type: 'application/javascript' }));
  try {
    await audioContext.audioWorklet.addModule(sourceUrl);
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }

  micSource = audioContext.createMediaStreamSource(micStream);
  micWorklet = new AudioWorkletNode(audioContext, 'crossvoice-pcm-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1]
  });
  silentGain = audioContext.createGain();
  silentGain.gain.value = 0;
  micWorklet.port.onmessage = (event) => {
    if (microphoneEnabled && socket && socket.readyState === WebSocket.OPEN) {
      socket.send(event.data);
    }
  };
  micSource.connect(micWorklet);
  micWorklet.connect(silentGain);
  silentGain.connect(audioContext.destination);

  await refreshDevices();
  microphoneEnabled = true;
  socket.send(JSON.stringify({ type: 'mic', enabled: true }));
  micButton.textContent = 'Mic on';
  micButton.classList.remove('mic-off');
  micButton.classList.add('mic-on');
  micButton.setAttribute('aria-pressed', 'true');
  micDescription.textContent = 'On — nearby players can hear you.';
  setMessage('Microphone is live. Your audio is sent only to nearby connected players.', 'success');
}

function stopMicrophone(notifyServer = true) {
  microphoneEnabled = false;
  if (notifyServer && socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'mic', enabled: false }));
  }
  if (micSource) { try { micSource.disconnect(); } catch { /* ignored */ } }
  if (micWorklet) { try { micWorklet.port.onmessage = null; micWorklet.disconnect(); } catch { /* ignored */ } }
  if (silentGain) { try { silentGain.disconnect(); } catch { /* ignored */ } }
  if (micStream) micStream.getTracks().forEach((track) => track.stop());
  micSource = null;
  micWorklet = null;
  silentGain = null;
  micStream = null;
  micButton.textContent = 'Mic off';
  micButton.classList.remove('mic-on');
  micButton.classList.add('mic-off');
  micButton.setAttribute('aria-pressed', 'false');
  micDescription.textContent = 'Off — your microphone is not being sent.';
}

async function toggleMicrophone() {
  if (microphoneEnabled) {
    stopMicrophone(true);
    setMessage('Microphone is off.', 'success');
    return;
  }
  micButton.disabled = true;
  micButton.textContent = 'Starting…';
  try {
    await startMicrophone();
  } catch (error) {
    stopMicrophone(true);
    setMessage(`Microphone could not start: ${error.message}`, 'error');
  } finally {
    micButton.disabled = !audioConnected;
  }
}

function updateVolume() {
  currentVolume = Number(volumeSlider.value) / 100;
  volumeValue.textContent = `${volumeSlider.value}%`;
  for (const speaker of speakers.values()) {
    speaker.gain.gain.setTargetAtTime(speaker.attenuation * currentVolume, audioContext.currentTime, 0.06);
  }
}

connectButton.addEventListener('click', connectAudio);
micButton.addEventListener('click', toggleMicrophone);
inputSelect.addEventListener('change', async () => {
  if (!microphoneEnabled) return;
  try {
    await startMicrophone();
  } catch (error) {
    stopMicrophone(true);
    setMessage(`Could not switch microphone: ${error.message}`, 'error');
  }
});
outputSelect.addEventListener('change', applyOutputDevice);
volumeSlider.addEventListener('input', updateVolume);

window.addEventListener('beforeunload', () => {
  stopMicrophone(true);
  if (socket && socket.readyState === WebSocket.OPEN) socket.close(1000, 'Page closed');
});

if (!window.isSecureContext && location.hostname !== 'localhost') {
  setMessage('This page is not using HTTPS. Browser microphone access will not work until HTTPS is enabled.', 'error');
}

initializeIdentity();
