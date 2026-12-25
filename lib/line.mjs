// The open line to the chat server (the app's WebSocket, web/chat-line.js, without a
// screen): opened with the member's access token, the line protocol and this device's id
// (`?token=&protocol=2&device=<id>`), reopened with growing waits when it drops (network,
// sleep, API Gateway's 2-hour limit), kept alive with a ping every few minutes.
//
// Frames go to `onFrame`; `request(frame, matches, timeout)` sends a frame and waits for the
// first answer that `matches` accepts (or several, see `collect`).

export const LINE_PROTOCOL = 2;
const RETRY_WAITS_MS = [1000, 2000, 5000, 10000, 30000];
const KEEP_ALIVE_MS = 4 * 60 * 1000;     // API Gateway closes a line silent for 10 minutes


export function createLine({ socketUrl, accessToken, deviceId, onOpen = () => {}, onFrame = () => {}, onSignedOut = () => {}, openSocket = (url) => new WebSocket(url), log = () => {}, retryWaitsMs = RETRY_WAITS_MS }) {
  let socket = null;
  let failedAttempts = 0;
  let retryTimer = null;
  let keepAliveTimer = null;
  let stopped = true;
  let openWaiters = [];
  const waiters = new Set();
  const keyListParts = new Map();  // list_id -> the parts of a device list that came in parts

  return { start, stop, send, request, collect, whenOpen, isOpen };


  function start() {
    if (!stopped) return;

    stopped = false;
    connect();
  }


  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    clearInterval(keepAliveTimer);

    if (socket) socket.close();

    socket = null;
  }


  function isOpen() {
    return socket !== null && socket.readyState === 1;
  }


  function whenOpen(timeoutMs = 20000) {
    if (isOpen()) return Promise.resolve();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        openWaiters = openWaiters.filter((waiter) => waiter !== entry);
        reject(new Error("the chat server cannot be reached right now"));
      }, timeoutMs);
      const entry = { resolve: () => { clearTimeout(timer); resolve(); }, reject: (error) => { clearTimeout(timer); reject(error); } };

      openWaiters.push(entry);
    });
  }


  function send(frame) {
    if (!isOpen()) throw new Error("the line to the chat server is not open");

    socket.send(JSON.stringify(frame));
  }


  // Sends `frame` and resolves with the first frame `matches` accepts.
  function request(frame, matches, timeoutMs = 15000) {
    return collect(frame, (incoming) => (matches(incoming) ? "last" : false), timeoutMs).then((frames) => frames[0]);
  }


  // Sends `frame` and gathers the answers: `accepts(frame)` says false (not mine), true
  // (mine, more to come) or "last" (mine, and the last one).
  function collect(frame, accepts, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const gathered = [];
      const waiter = {
        take(incoming) {
          const verdict = accepts(incoming);

          if (!verdict) return;

          gathered.push(incoming);

          if (verdict === "last") done(null);
        },
        fail(error) { done(error); },
      };
      const timer = setTimeout(() => done(new Error("the chat server did not answer in time")), timeoutMs);

      function done(error) {
        clearTimeout(timer);
        waiters.delete(waiter);

        if (error) reject(error);
        else resolve(gathered);
      }

      waiters.add(waiter);

      try {
        send(frame);
      } catch (error) {
        done(error);
      }
    });
  }


  async function connect() {
    if (stopped || socket) return;

    clearTimeout(retryTimer);

    let token;

    try {
      token = await accessToken();
    } catch (error) {
      if (error.name === "SignedOut" || error.constructor?.name === "SignedOut") {
        stopped = true;
        failOpenWaiters(error);
        return onSignedOut(error);
      }

      log(`cannot renew the sign-in now: ${error.message}`);
      return retryLater();
    }

    const device = await Promise.resolve(deviceId()).catch(() => "");

    if (stopped || socket) return;

    const opened = openSocket(`${socketUrl}?token=${encodeURIComponent(token)}&protocol=${LINE_PROTOCOL}${device ? `&device=${device}` : ""}`);

    socket = opened;

    opened.addEventListener("open", () => {
      if (socket !== opened) return;

      failedAttempts = 0;
      log("line open");

      clearInterval(keepAliveTimer);
      keepAliveTimer = setInterval(() => isOpen() && socket.send(JSON.stringify({ action: "ping" })), KEEP_ALIVE_MS);
      keepAliveTimer.unref?.();

      Promise.resolve(onOpen()).catch((error) => log(`after opening the line: ${error.message}`));

      for (const waiter of openWaiters.splice(0)) waiter.resolve();
    });

    opened.addEventListener("message", (event) => {
      let frame;

      try {
        frame = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
      } catch {
        return;
      }

      // A device list too long for one frame comes in parts; the rest only sees it whole.
      if (frame?.type === "e2e_keys_part") {
        frame = assembleKeyList(keyListParts, frame);

        if (!frame) return;
      }

      for (const waiter of [...waiters]) waiter.take(frame);

      Promise.resolve(onFrame(frame)).catch((error) => log(`a frame failed: ${error.message}`));
    });

    opened.addEventListener("close", () => {
      if (socket !== opened) return;

      socket = null;
      clearInterval(keepAliveTimer);

      for (const waiter of [...waiters]) waiter.fail(new Error("the line to the chat server closed"));

      if (!stopped) retryLater();
    });

    opened.addEventListener("error", () => log("line error"));
  }


  function retryLater() {
    const wait = retryWaitsMs[Math.min(failedAttempts, retryWaitsMs.length - 1)];

    failedAttempts += 1;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, wait);
    retryTimer.unref?.();
  }


  function failOpenWaiters(error) {
    for (const waiter of openWaiters.splice(0)) waiter.reject(error);
  }
}


// The server sends a device list longer than one frame allows as parts (lambdas/
// device_keys.py, key_list_frames): {type: "e2e_keys_part", list_id, part, parts, devices}.
// Returns the whole list as one e2e_keys frame once every part of it has come, else null.
// The same as assembleKeyList in web/chat-line.js (that module needs a page to load).
export function assembleKeyList(unfinished, frame) {
  const parts = Number(frame.parts);
  const part = Number(frame.part);

  if (!frame.list_id || !Number.isInteger(parts) || !Number.isInteger(part) || part < 1 || part > parts || parts > 100) return null;

  const gathered = unfinished.get(frame.list_id) || new Map();

  unfinished.delete(frame.list_id);
  gathered.set(part, Array.isArray(frame.devices) ? frame.devices : []);

  if (gathered.size < parts) {
    unfinished.set(frame.list_id, gathered);

    while (unfinished.size > 3) unfinished.delete(unfinished.keys().next().value);

    return null;
  }

  const devices = [];

  for (let number = 1; number <= parts; number += 1) devices.push(...gathered.get(number));

  return { type: "e2e_keys", devices };
}
