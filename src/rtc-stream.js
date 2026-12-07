import { Duplex } from 'node:stream';

const LABEL = 'lcereborn-stream-v1';
const CHUNK_BYTES = 16 * 1024;
const WINDOW_BYTES = 256 * 1024;
const WRITE_LIMIT = 2 * 1024 * 1024;
const NATIVE_LIMIT = 128 * 1024;
const CONTROL_LIMIT = 8 * 1024;
const CONTROL_QUEUE_LIMIT = 32 * 1024;
const SIGNAL_LIMIT = 128;

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorOf(value, fallback = 'RTC transport failed') {
  return value instanceof Error ? value : new Error(typeof value === 'string' ? value : fallback);
}

function hasRelayCandidate(value) {
  return /(?:^|\s)typ\s+relay(?:\s|$)/i.test(value);
}

/**
 * One reliable, ordered, binary byte stream over a direct WebRTC DataChannel.
 * Signaling and the application's ready handshake belong to the caller.
 * end() half-closes the stream; close() cancels it immediately. Native buffers
 * are not delivery acknowledgements: a small application credit window also
 * bounds incoming data while the local TCP consumer is paused.
 */
export async function createRtcPeer({ initiator, iceServers = [], onSignal, onControl = () => {}, onError = () => {}, onDiagnostic = () => {}, rtc } = {}) {
  if (typeof initiator !== 'boolean' || typeof onSignal !== 'function'
      || typeof onControl !== 'function' || typeof onError !== 'function') {
    throw new TypeError('Invalid RTC peer callbacks or initiator');
  }
  if (!Array.isArray(iceServers) || iceServers.length > 8 || iceServers.some(server =>
    typeof server !== 'string' || server.length > 1024 || !/^stun:[^\s]+$/i.test(server))) {
    throw new TypeError('RTC direct transport accepts only STUN server URLs');
  }
  // Importing this file must remain safe on installations without the addon.
  const imported = rtc ?? await import('node-datachannel');
  const native = imported.default ?? imported;
  if (typeof native.PeerConnection !== 'function') throw new TypeError('RTC addon has no PeerConnection');

  const diagnostic = (event, fields) => { try { onDiagnostic(event, fields); } catch {} };
  const candidateType = candidate => /(?:^|\s)typ\s+(host|srflx|prflx|relay)(?:\s|$)/i.exec(candidate)?.[1]?.toLowerCase() || 'unknown';
  const safeType = value => ({ host: 'host', srflx: 'srflx', prflx: 'prflx', 'server-reflexive': 'srflx', 'peer-reflexive': 'prflx' }[String(value).toLowerCase()] || 'unknown');
  let pc;
  let channel;
  let opened = false;
  let closed = false;
  let transportClosed = false;
  let closeError;
  let disconnectTimer;
  let pair;
  let maxChunk = CHUNK_BYTES;
  let maxMessage = CHUNK_BYTES;
  let resolveReady;
  let rejectReady;
  let readySettled = false;
  let notifiedError = false;
  let pumping = false;
  let pumpAgain = false;
  let creditScheduled = false;
  let sendCredit = 0;
  let receiveCredit = 0;
  let writePending;
  let finalCallback;
  let localFin = false;
  let localFinAck = false;
  let remoteFin = false;
  let remoteFinAckSent = false;
  let controlBytes = 0;
  const controls = [];
  let remoteDescription;
  const pendingCandidates = [];
  const remoteCandidates = new Set();
  const localCandidates = new Set();
  let localDescription;
  let rateStart = Date.now();
  let messageCount = 0;
  let controlCount = 0;

  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // Callers commonly begin awaiting only after their HTTP signaling request.
  ready.catch(() => {});

  function notifyError(error) {
    if (notifiedError) return;
    notifiedError = true;
    try { Promise.resolve(onError(error)).catch(() => {}); } catch { /* Error reporting must not throw. */ }
  }

  function invoke(callback, value) {
    try { Promise.resolve(callback(value)).catch(fail); } catch (error) { fail(error); }
  }

  function release(error) {
    if (closed) return;
    closed = true;
    clearTimeout(disconnectTimer);
    closeError = error ?? new Error('RTC peer closed');
    if (!readySettled) {
      readySettled = true;
      rejectReady(closeError);
    }
    const pending = writePending;
    writePending = undefined;
    const finish = finalCallback;
    finalCallback = undefined;
    controls.length = 0;
    pendingCandidates.length = 0;
    controlBytes = 0;
    pending?.callback(closeError);
    finish?.(closeError);
    // Do not destroy native callback holders while executing one of them, and
    // never call the addon's process-wide cleanup() for an individual peer.
    const closeNative = () => {
      try { channel?.close(); } catch { /* Already closed. */ }
      try { pc?.close(); } catch { /* Already closed. */ }
    };
    if (!error && localFinAck && remoteFinAckSent && !transportClosed) {
      // An empty JS/native queue means SCTP accepted the last FIN ACK. Keep
      // the native transport alive briefly so it can deliver and retransmit it.
      setTimeout(closeNative, 1000).unref?.();
    } else setImmediate(closeNative);
  }

  class RtcStream extends Duplex {
    constructor() {
      super({ readableHighWaterMark: WINDOW_BYTES, writableHighWaterMark: 64 * 1024,
        allowHalfOpen: true, autoDestroy: false });
    }

    write(chunk, encoding, callback) {
      const size = typeof chunk === 'string'
        ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk?.byteLength;
      if (Number.isSafeInteger(size) && this.writableLength + size > WRITE_LIMIT) {
        const error = new Error('RTC write queue exceeded its limit');
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') queueMicrotask(() => done(error));
        this.destroy(error);
        return false;
      }
      return super.write(chunk, encoding, callback);
    }

    end(chunk, encoding, callback) {
      const size = typeof chunk === 'string'
        ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk?.byteLength;
      if (Number.isSafeInteger(size) && this.writableLength + size > WRITE_LIMIT) {
        const error = new Error('RTC write queue exceeded its limit');
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') queueMicrotask(() => done(error));
        this.destroy(error);
        return this;
      }
      return super.end(chunk, encoding, callback);
    }

    // Credit accounting uses bytes; the game transport is a binary stream.
    setEncoding() { throw new TypeError('RTC stream does not support text encoding'); }

    read(size) {
      const result = super.read(size);
      scheduleCredit();
      return result;
    }

    _read() { scheduleCredit(); }

    _write(chunk, _encoding, callback) {
      if (closed) return callback(closeError);
      if (chunk.length > WRITE_LIMIT) {
        const error = new Error('RTC write exceeds its limit');
        callback(error);
        fail(error);
        return;
      }
      writePending = { chunk, offset: 0, callback };
      pump();
    }

    _final(callback) {
      if (closed) return callback(closeError);
      finalCallback = callback;
      localFin = true;
      try { enqueue({ v: 1, t: 'fin' }); } catch (error) { fail(error); }
    }

    _destroy(error, callback) {
      release(error);
      callback(error);
    }
  }

  const stream = new RtcStream();
  stream.on('error', notifyError);
  stream.on('end', maybeFinish);
  stream.on('finish', maybeFinish);

  function fail(error) {
    if (closed) return;
    stream.destroy(errorOf(error));
  }

  function inspectPair(required = false) {
    const selected = pc.getSelectedCandidatePair();
    if (selected) {
      const directTypes = new Set(['host', 'srflx', 'prflx', 'server-reflexive', 'peer-reflexive']);
      if (!selected.local || !selected.remote || [selected.local, selected.remote].some(candidate =>
        !directTypes.has(String(candidate.type).toLowerCase()))) {
        throw new Error('RTC selected a relay or unknown candidate');
      }
      if (!pair) diagnostic('selected_pair', { local_type: safeType(selected.local.type), remote_type: safeType(selected.remote.type) });
      pair = selected;
    } else if (required) {
      throw new Error('RTC has no verified direct candidate pair');
    }
    return pair ?? null;
  }

  function nativeBuffered() {
    const amount = channel.bufferedAmount();
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > NATIVE_LIMIT + CHUNK_BYTES) {
      throw new Error('RTC native send queue exceeded its limit');
    }
    return amount;
  }

  function enqueue(message, afterSend) {
    if (closed || transportClosed) throw closeError ?? new Error('RTC transport is closed');
    const text = JSON.stringify(message);
    const size = Buffer.byteLength(text);
    if (size > CONTROL_LIMIT || controlBytes + size > CONTROL_QUEUE_LIMIT || controls.length >= 128) {
      throw new Error('RTC control queue exceeded its limit');
    }
    controls.push({ text, size, afterSend });
    controlBytes += size;
    pump();
  }

  function pump() {
    if (!opened || closed || transportClosed) return;
    if (pumping) { pumpAgain = true; return; }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        while (!closed && !transportClosed) {
          const control = controls[0];
          if (control) {
            if (control.size > maxMessage) throw new Error('RTC control exceeds negotiated message size');
            if (nativeBuffered() + control.size > NATIVE_LIMIT) break;
            if (!channel.isOpen()) throw new Error('RTC channel is no longer open');
            // false means accepted into libdatachannel's send queue, not a
            // request to retry. Retrying would duplicate bytes/control frames.
            channel.sendMessage(control.text);
            controls.shift();
            controlBytes -= control.size;
            control.afterSend?.();
            continue;
          }
          if (!writePending) break;
          const current = writePending;
          if (current.offset === current.chunk.length) {
            writePending = undefined;
            current.callback();
            continue;
          }
          if (sendCredit === 0) break;
          const count = Math.min(maxChunk, sendCredit, current.chunk.length - current.offset);
          if (nativeBuffered() + count > NATIVE_LIMIT) break;
          if (!channel.isOpen()) throw new Error('RTC channel is no longer open');
          sendCredit -= count;
          const data = current.chunk.subarray(current.offset, current.offset + count);
          current.offset += count;
          channel.sendMessageBinary(data);
        }
      } while (pumpAgain && !closed);
    } catch (error) { fail(error); }
    finally { pumping = false; }
    maybeFinish();
  }

  function scheduleCredit() {
    if (creditScheduled || closed || remoteFin || !opened) return;
    creditScheduled = true;
    queueMicrotask(() => {
      creditScheduled = false;
      if (closed || remoteFin || !opened || transportClosed) return;
      // _read() can run before Node removes bytes from its buffer. Recompute
      // after that read; pushed-but-unconsumed bytes never earn new credit.
      const free = WINDOW_BYTES - stream.readableLength - receiveCredit;
      if (free < WINDOW_BYTES / 4 && !(receiveCredit === 0 && stream.readableLength === 0)) return;
      if (free <= 0) return;
      receiveCredit += free;
      try { enqueue({ v: 1, t: 'credit', bytes: free }); } catch (error) { fail(error); }
    });
  }

  function maybeFinish() {
    if (closed || !localFinAck || !remoteFin || !remoteFinAckSent
        || !stream.readableEnded || !stream.writableFinished) return;
    try {
      if (transportClosed || nativeBuffered() === 0) stream.destroy();
      else channel.setBufferedAmountLowThreshold(0);
    } catch (error) { fail(error); }
  }

  function nativeClosed() {
    if (closed) return;
    if (localFinAck && remoteFin && remoteFinAckSent) {
      transportClosed = true;
      // Bytes already in the Readable buffer must survive native shutdown.
      maybeFinish();
    } else fail(new Error('RTC data channel closed before stream finished'));
  }

  function receive(message) {
    if (closed) return;
    try {
      const now = Date.now();
      if (now - rateStart >= 1000) { rateStart = now; messageCount = 0; controlCount = 0; }
      if (++messageCount > 8192) throw new Error('Excessive RTC messages');
      if (Buffer.isBuffer(message)) {
        if (!opened || remoteFin || message.length === 0 || message.length > maxChunk
            || message.length > receiveCredit || stream.readableLength + message.length > WINDOW_BYTES) {
          throw new Error('RTC data exceeded its receive window or arrived after FIN');
        }
        receiveCredit -= message.length;
        stream.push(message);
        scheduleCredit();
        return;
      }
      if (typeof message !== 'string' || Buffer.byteLength(message) > CONTROL_LIMIT || ++controlCount > 2048) {
        throw new Error('Invalid or excessive RTC control message');
      }
      const value = JSON.parse(message);
      if (!record(value) || value.v !== 1 || typeof value.t !== 'string') throw new Error('Invalid RTC control envelope');
      switch (value.t) {
        case 'credit':
          if (!Number.isSafeInteger(value.bytes) || value.bytes <= 0 || sendCredit + value.bytes > WINDOW_BYTES) {
            throw new Error('Invalid RTC receive credit');
          }
          sendCredit += value.bytes;
          pump();
          break;
        case 'fin':
          if (remoteFin) throw new Error('Repeated RTC FIN');
          remoteFin = true;
          stream.push(null);
          enqueue({ v: 1, t: 'fin-ack' }, () => { remoteFinAckSent = true; });
          maybeFinish();
          break;
        case 'fin-ack': {
          if (!localFin || localFinAck) throw new Error('Unexpected RTC FIN acknowledgement');
          localFinAck = true;
          const done = finalCallback;
          finalCallback = undefined;
          done?.();
          maybeFinish();
          break;
        }
        case 'app':
          if (!record(value.data)) throw new Error('Invalid RTC application control');
          invoke(onControl, value.data);
          break;
        default: throw new Error('Unknown RTC control type');
      }
    } catch (error) { fail(error); }
  }

  function attach(dc) {
    if (closed) { try { dc.close(); } catch {} return; }
    try {
      if (channel || dc.getLabel() !== LABEL) {
        try { dc.close(); } catch {}
        throw new Error('Unexpected or duplicate RTC data channel');
      }
      channel = dc;
      dc.setBufferedAmountLowThreshold(NATIVE_LIMIT / 2);
      dc.onBufferedAmountLow(pump);
      dc.onMessage(receive);
      dc.onClosed(nativeClosed);
      dc.onError(fail);
      const open = () => {
        if (closed || opened) return;
        try {
          inspectPair(true);
          const maximum = dc.maxMessageSize();
          if (!Number.isSafeInteger(maximum) || maximum < 128) throw new Error('RTC maximum message size is too small');
          maxMessage = maximum;
          maxChunk = Math.min(CHUNK_BYTES, maximum);
          opened = true;
          diagnostic('datachannel_open', {});
          scheduleCredit();
          pump();
          readySettled = true;
          resolveReady(stream);
        } catch (error) { fail(error); }
      };
      dc.onOpen(open);
      if (dc.isOpen()) open();
    } catch (error) { fail(error); }
  }

  function acceptSignal(message) {
    if (closed) throw closeError;
    try {
      if (!record(message)) throw new Error('Invalid RTC signaling message');
      if (message.type === 'description') {
        const type = message.description_type;
        if (type !== (initiator ? 'answer' : 'offer') || typeof message.sdp !== 'string'
            || message.sdp.length === 0 || Buffer.byteLength(message.sdp) > 64 * 1024 || hasRelayCandidate(message.sdp)) {
          throw new Error('Invalid RTC remote description');
        }
        if (remoteDescription) {
          if (remoteDescription.type === type && remoteDescription.sdp === message.sdp) return;
          throw new Error('RTC renegotiation is not supported');
        }
        pc.setRemoteDescription(message.sdp, type);
        remoteDescription = { type, sdp: message.sdp };
        diagnostic('remote_description', {});
        for (const candidate of pendingCandidates.splice(0)) pc.addRemoteCandidate(candidate.candidate, candidate.mid);
      } else if (message.type === 'candidate') {
        if (typeof message.candidate !== 'string' || message.candidate.length === 0
            || Buffer.byteLength(message.candidate) > 4096 || /[\r\n]/.test(message.candidate) || hasRelayCandidate(message.candidate)
            || typeof message.mid !== 'string' || message.mid.length > 128 || /[\r\n]/.test(message.mid)) throw new Error('Invalid RTC remote candidate');
        const key = `${message.mid}\n${message.candidate}`;
        if (remoteCandidates.has(key)) return;
        if (remoteCandidates.size >= SIGNAL_LIMIT) throw new Error('Too many RTC candidates');
        remoteCandidates.add(key);
        diagnostic('remote_candidate', { type: candidateType(message.candidate), count: remoteCandidates.size });
        const candidate = { candidate: message.candidate, mid: message.mid };
        if (remoteDescription) pc.addRemoteCandidate(candidate.candidate, candidate.mid);
        else pendingCandidates.push(candidate);
      } else throw new Error('Unknown RTC signaling type');
    } catch (error) { fail(error); throw error; }
  }

  try {
    pc = new native.PeerConnection('LCEReborn', { iceServers: [...iceServers], enableIceTcp: false,
      maxMessageSize: CHUNK_BYTES, iceTransportPolicy: 'all' });
    pc.onLocalDescription((sdp, rawType) => {
      if (closed) return;
      const type = String(rawType).toLowerCase();
      if (!['offer', 'answer'].includes(type) || typeof sdp !== 'string' || Buffer.byteLength(sdp) > 64 * 1024) {
        fail(new Error('Invalid RTC local description')); return;
      }
      if (localDescription) {
        if (localDescription.sdp !== sdp || localDescription.description_type !== type) fail(new Error('Unexpected RTC renegotiation'));
        return;
      }
      localDescription = { type: 'description', description_type: type, sdp };
      invoke(onSignal, localDescription);
    });
    pc.onLocalCandidate((candidate, mid) => {
      if (closed) return;
      if (typeof candidate !== 'string' || typeof mid !== 'string' || Buffer.byteLength(candidate) > 4096
          || mid.length > 128 || hasRelayCandidate(candidate)) { fail(new Error('Invalid RTC local candidate')); return; }
      const key = `${mid}\n${candidate}`;
      if (localCandidates.has(key)) return;
      if (localCandidates.size >= SIGNAL_LIMIT) { fail(new Error('Too many local RTC candidates')); return; }
      localCandidates.add(key);
      diagnostic('local_candidate', { type: candidateType(candidate), count: localCandidates.size });
      invoke(onSignal, { type: 'candidate', candidate, mid });
    });
    pc.onDataChannel(attach);
    pc.onGatheringStateChange?.(state => diagnostic('gathering_state', { state: String(state).toLowerCase() }));
    pc.onIceStateChange?.(state => diagnostic('ice_state', { state: String(state).toLowerCase() }));
    pc.onStateChange(state => {
      if (closed) return;
      const current = String(state).toLowerCase();
      diagnostic('rtc_state', { state: current });
      if (current === 'failed') {
        fail(Object.assign(new Error('RTC connection failed'), { code: 'p2p_rtc_failed' }));
      } else if (current === 'disconnected') {
        // Native ICE state and DataChannel callbacks are queued independently.
        // Give buffered FIN/ACK callbacks and transient ICE changes time to settle.
        if (localFinAck && remoteFin && remoteFinAckSent) return nativeClosed();
        disconnectTimer ??= setTimeout(() => {
          if (localFinAck && remoteFin && remoteFinAckSent) nativeClosed();
          else fail(Object.assign(new Error('RTC connection disconnected'), { code: 'p2p_rtc_disconnected' }));
        }, 1000);
        disconnectTimer.unref?.();
      } else if (current === 'closed') nativeClosed();
      else if (current === 'connected') {
        clearTimeout(disconnectTimer);
        disconnectTimer = undefined;
        if (opened) {
          try { inspectPair(true); } catch (error) { fail(error); }
        }
      }
    });
    if (initiator) attach(pc.createDataChannel(LABEL, { unordered: false }));
  } catch (error) {
    fail(error);
    throw error;
  }

  return {
    ready, stream, acceptSignal,
    sendControl(value) {
      if (!record(value)) throw new TypeError('RTC application control must be an object');
      try { enqueue({ v: 1, t: 'app', data: value }); } catch (error) { fail(error); throw error; }
    },
    selectedPair() {
      if (closed) return pair ?? null;
      try { return inspectPair(); } catch (error) { fail(error); throw error; }
    },
    close(error) { stream.destroy(error === undefined ? undefined : errorOf(error)); }
  };
}
