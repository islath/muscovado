/* ════════════════════════════════════════════════════════════
   Muscovado · frontend interaction logic
   - Bottom composer: tap to type / hold to talk / swipe up to cancel
   - Pull-up image panel at the top
   - Conversation feed in the middle
   ════════════════════════════════════════════════════════════ */
'use strict';

const $ = (s) => document.querySelector(s);

/* Works when mounted on a subpath (/ai/) too — no assumptions */
const BASE = location.pathname.replace(/[^/]*$/, '');

/* ───────────────────────── State ───────────────────────── */
/* Input/voice state lives in composer.js (keeps the two gesture handlers from fighting) */

// Haptics are optional. A browser refusing vibration must never interrupt a
// gesture or be mistaken for a microphone failure.
function vibratePhone(pattern) {
  if (!navigator.maxTouchPoints || document.hidden) return false;
  try {
    return navigator.vibrate?.(pattern) === true;
  } catch {
    return false;
  }
}

/* ───────────────────────── Message rendering ───────────────────────── */
const msgList = $('#msgList');

function scrollBottom(smooth = true) {
  const f = $('#feed');
  f.scrollTo({ top: f.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function addUser(text, isVoice = false) {
  const el = document.createElement('div');
  el.className = 'msg user';
  el.innerHTML = `<div class="bubble${isVoice ? ' voice' : ''}">${esc(text)}</div>`;
  msgList.appendChild(el);
  scrollBottom();
}

/* Waiting state: Hermes takes 6-15s to cold-start before streaming tokens.
   A bare three-dot animation looks disconnected, so show a live timer. */
function addTyping(label) {
  const el = document.createElement('div');
  el.className = 'msg ai';
  el.id = 'typingMsg';
  el.innerHTML = `<div class="avatar"></div><div class="bubble">`
    + `<span class="typing"><i></i><i></i><i></i></span>`
    + `<span class="typing-note">${esc(label || 'Connecting to backend')} <b>0.0s</b></span>`
    + `</div>`;
  msgList.appendChild(el);
  scrollBottom();

  const note = el.querySelector('.typing-note b');
  const t0 = performance.now();
  const timer = setInterval(() => {
    if (!note || !note.isConnected) { clearInterval(timer); return; }
    note.textContent = ((performance.now() - t0) / 1000).toFixed(1) + 's';
  }, 200);
  el.dataset.timer = 'on';

  /* Let callers stop the timer just by removing the element */
  const remove = el.remove.bind(el);
  el.remove = () => {
    clearInterval(timer);
    remove();
  };
  return el;
}

function addAI(text, card) {
  const el = document.createElement('div');
  el.className = 'msg ai';
  /* Assistant answers render as markdown; history uses the same path so a
     reply doesn't turn from formatted to plain text after a refresh. */
  let html = `<div class="avatar"></div><div class="bubble md">${
    window.__md ? window.__md(text) : '<p>' + esc(text) + '</p>'
  }`;
  if (card) {
    html += `<div class="inline-card">
      <div class="ic-head"><span class="dot cyan"></span>${esc(card.title)}</div>
      <div class="ic-body">` +
      card.rows.map(([k, v]) => `<div class="ic-kv"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join('') +
      `</div></div>`;
  }
  html += `</div>`;
  el.innerHTML = html;
  msgList.appendChild(el);
  scrollBottom();
}

/* Character-by-character reveal, simulating streaming */
function streamAI(text, card, done) {
  const el = document.createElement('div');
  el.className = 'msg ai';
  el.innerHTML = `<div class="avatar"></div><div class="bubble"><p></p></div>`;
  msgList.appendChild(el);
  const p = el.querySelector('p');

  const total = text.length;
  const perChar = 26;                 // 26ms per 2 characters
  const duration = Math.max(400, Math.ceil(total / 2) * perChar);
  const start = performance.now();
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    p.textContent = text;
    if (card) {
      const c = document.createElement('div');
      c.className = 'inline-card';
      c.innerHTML = `<div class="ic-head"><span class="dot cyan"></span>${esc(card.title)}</div>
        <div class="ic-body">` +
        card.rows.map(([k, v]) => `<div class="ic-kv"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join('') +
        `</div>`;
      el.querySelector('.bubble').appendChild(c);
      scrollBottom();
    }
    done && done();
  };

  /* Advance by timestamp instead of accumulating per-frame setTimeout calls:
     background tabs throttle timers to 1s, so accumulation would stretch the
     reveal to tens of seconds and keep busy locked. Real-time progress only
     skips characters when throttled, never stalls. */
  const tick = () => {
    const elapsed = performance.now() - start;
    const ratio = Math.min(1, elapsed / duration);
    const n = Math.ceil(ratio * total);
    p.textContent = text.slice(0, n);
    scrollBottom(false);
    if (ratio >= 1) { finish(); return; }
    requestAnimationFrame(tick);
  };
  tick();

  /* Hard fallback: done must be called even if rendering is throttled */
  setTimeout(finish, duration + 2000);
}

/* Send a message → get a reply
   Note: while the previous reply is still streaming, new messages must be
   queued, not dropped, or a rapid second message would silently vanish. */
/* ─────────────────── Backend API (real Hermes) ───────────────────
   All requests go same-origin under BASE: nginx proxies /ai/ to the local authd.
   · Sessions use an HttpOnly cookie; the page never sees or needs the token
   · Mutations carry X-CSRF, issued by /api/session
   · Failures must be shown to the user, never swallowed silently */

const API = BASE + 'api/';
let csrfToken = null;

async function apiFetch(name, options) {
  const opts = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options || {});
  opts.headers = Object.assign({}, opts.headers || {});
  if (opts.method && opts.method !== 'GET' && csrfToken) {
    opts.headers['X-CSRF'] = csrfToken;
  }
  const res = await fetch(API + name, opts);
  if (res.status === 401) {
    /* Session expired: go to login instead of staying on a broken screen */
    location.replace(BASE + 'login');
    throw new Error('Session expired');
  }
  let data = {};
  try {
    data = await res.json();
  } catch (e) { /* non-JSON response → treat as empty object */ }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || ('Request failed ' + res.status));
  }
  return data;
}

const ready = apiFetch('session')
  .then((d) => { csrfToken = d.csrf; return d; })
  .catch(() => null);

window.__correctTranscript = (text, signal) => apiFetch('asr/correct', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ text }), signal,
});

/* Speech transcription: hand the recorded audio to the backend (which forwards
   it to the local asr_api). Lives here because it reuses CSRF/401 handling;
   composer.js does not deal with auth. Has a hard 25s timeout: a stuck network
   must error out rather than sit on "Transcribing…" forever. */
window.__transcribe = async (blob) => {
  await ready;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch(API + 'asr', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctrl.signal,
      headers: {
        'Content-Type': blob.type || 'application/octet-stream',
        'X-CSRF': csrfToken || '',
      },
      body: blob,
    });
    if (res.status === 401) {
      location.replace(BASE + 'login');
      throw new Error('Session expired');
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || ('Transcription failed ' + res.status));
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('Transcription timed out — try again');
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

/* ───────────────────────── Conversation ───────────────────────── */

let busy = false;
const sendQueue = [];

function send(text, isVoice = false) {
  const t = (text || '').trim();
  if (!t) return;
  sendQueue.push({ text: t, isVoice });
  drainQueue();
}

function drainQueue() {
  if (busy || !sendQueue.length) return;
  const { text, isVoice } = sendQueue.shift();
  const view = viewVersion;
  const targetSid = activeSid;
  const targetBk = activeBk;
  addUser(text, isVoice);
  busy = true;

  /* Safety net: no exception may leave busy stuck, or later messages are silently dropped */
  const release = once(() => {
    busy = false;
    drainQueue();
  });
  const guard = setTimeout(() => {
    console.warn('[chat] guard fired, releasing busy');
    release();
  }, 200000);

  const t = addTyping();

  (async () => {
    /* Read NDJSON via fetch + ReadableStream, painting token by token */
    let bubbleBox = null;
    let acc = '';
    let started = performance.now();
    let sid = null;
    let accepted = false;
    let stall;

    /* ── Thinking trace ───────────────────────────────
       Before the first token, Hermes may run several tools (seconds to tens
       of seconds). A spinner left the user guessing. Now a slim thinking bar
       shows what's happening and how long it's been; on the first token it
       collapses to "Thought N.Ns" and can be tapped to expand the steps. */
    let think = null;
    let thinkT0 = 0;
    let thinkTimer = null;

    const ensureThink = () => {
      if (think) return think;
      const el = document.createElement('div');
      el.className = 'msg ai thinking';
      el.innerHTML = '<div class="avatar"></div>'
        + '<div class="think-bar">'
        + '<span class="think-dots"><i></i><i></i><i></i></span>'
        + '<span class="think-text">Thinking…</span>'
        + '<span class="think-secs">0.0s</span>'
        + '<span class="think-caret">▾</span>'
        + '</div>'
        + '<div class="think-steps"></div>';
      msgList.appendChild(el);
      think = el;
      thinkT0 = performance.now();
      const bar = el.querySelector('.think-bar');
      if (bar) {
        bar.addEventListener('click', () => {
          el.classList.toggle('open');
        });
      }
      (function tick() {
        if (!think || !think.isConnected) return;
        const secs = (performance.now() - thinkT0) / 1000;
        const out = think.querySelector('.think-secs');
        if (out) out.textContent = secs.toFixed(1) + 's';
        thinkTimer = setTimeout(tick, 100);
      })();
      scrollBottom();
      return think;
    };

    const pushStep = (evt) => {
      const el = ensureThink();
      const steps = el.querySelector('.think-steps');
      if (!steps) return;
      const isResult = evt.kind === 'result';
      if (isResult) {
        /* Results only update the last row's state instead of adding a row
           (the list would explode). Rows come from tool_use; when tool_result
           arrives, match by name against the newest incomplete row
           (the list is reversed, so scan from the head). */
        const hit = Array.from(steps.children)
          .find((r) => r.dataset.tool === String(evt.name) && !r.classList.contains('ok'));
        if (hit) {
          hit.classList.add('ok');
          const d = hit.querySelector('.ts-detail');
          if (d && evt.detail) d.textContent = evt.detail;
          return;
        }
      }
      const row = document.createElement('div');
      row.className = 'think-step' + (isResult ? ' ok' : '');
      row.dataset.tool = String(evt.name || '');
      row.innerHTML = '<span class="ts-icon"></span>'
        + '<span class="ts-name"></span>'
        + '<span class="ts-detail"></span>';
      row.querySelector('.ts-name').textContent = evt.name || 'Step';
      row.querySelector('.ts-detail').textContent = evt.detail || '';
      /* Insert in reverse: newest step on top, so there's no scrolling to
         find it and the growing list doesn't push the answer away. */
      steps.insertBefore(row, steps.firstChild);
      while (steps.children.length > 6) steps.removeChild(steps.lastElementChild);
      if (isResult) return;   /* result rows don't overwrite the status text */
      const txt = el.querySelector('.think-text');
      if (txt) txt.textContent = evt.name || 'Working';
      scrollBottom(false);
    };

    const finishThink = () => {
      /* Even if the think reference is lost, mark every unfinished thinking bar
         as done. answer_start / delta both call this; if the reference was
         cleared early, a leftover "Thinking…" sticks forever — the user sees
         "thinking only, answer never appears". */
      const stuck = msgList.querySelectorAll('.thinking:not(.done)');
      stuck.forEach((el) => {
        el.classList.add('done');
        const txt = el.querySelector('.think-text');
        if (txt && /Thinking|Working/.test(txt.textContent || '')) {
          const secs = ((performance.now() - thinkT0) / 1000).toFixed(1);
          txt.textContent = 'Thought for ' + secs + 's';
        }
        const ticker = el.querySelector('.think-secs');
        if (ticker) ticker.textContent = '';
      });
      if (!think || !think.isConnected) { think = null; return; }
      clearTimeout(thinkTimer);
      think.classList.add('done');
      const secs = ((performance.now() - thinkT0) / 1000).toFixed(1);
      const txt = think.querySelector('.think-text');
      if (txt) txt.textContent = 'Thought for ' + secs + 's';
      /* Collapsed state shows the total only; keeping the stopwatch cell would show "4.6s 4.5s" twice */
      const ticker = think.querySelector('.think-secs');
      if (ticker) ticker.textContent = '';
      think = null;
    };

    const ensureBubble = () => {
      if (bubbleBox) return bubbleBox;
      const el = document.createElement('div');
      el.className = 'msg ai';
      el.innerHTML = '<div class="avatar"></div><div class="bubble md"></div>';
      /* The thinking bar and answer bubble are two separate .msg elements.
         Appending the bubble last gives "bubble → thinking bar" in the DOM,
         which reads as if the answer precedes the thinking. The answer always
         goes below the thinking, so insert right after the thinking bar. */
      if (think && think.isConnected && think.parentNode === msgList) {
        msgList.insertBefore(el, think.nextSibling);
      } else {
        msgList.appendChild(el);
      }
      /* Keep only the container reference, never cache the inner <p>:
         paintNow rewrites innerHTML each time, so a cached <p> becomes detached
         and later writes to it are invisible — one cause of "answer frozen". */
      bubbleBox = el.querySelector('.bubble');
      scrollBottom();
      return bubbleBox;
    };

    /* ── Streaming markdown rendering ─────────────────
       Re-rendering the whole markdown on every chunk is too heavy (hundreds of
       chars, hundreds of chunks), so renders are coalesced to ~80ms.

       Key: rendering must hang off rAF, not setTimeout.
       iOS throttles setTimeout when backgrounded, locked, or when a long
       answer saturates the main thread (down to 1/min). If the last chunk's
       timer was throttled, content stayed on the previous frame — exactly
       "answer frozen until refresh". rAF pauses while hidden but fires a
       frame immediately on return, so nothing is lost. */
    let paintQueued = false;      // a frame is already queued (don't test the rAF return value — it can be 0)
    let rafId = null;
    let paintedLen = 0;

    const paintNow = () => {
      paintQueued = false;
      rafId = null;
      if (!acc) return;
      /* ensureBubble now returns the .bubble container itself.
         It used to be ensureBubble().parentNode, which with a container
         reference yields the outer .msg or null, so it returned here every
         time and no content reached the DOM (paints stuck at 0/1). */
      const box = ensureBubble();
      if (!box) return;
      try {
        box.innerHTML = window.__md ? window.__md(acc) : esc(acc);
      } catch (e) {
        box.textContent = acc;       // renderer error → fall back to plain text, never a blank screen
      }
      paintedLen = acc.length;
      scrollBottom(false);
    };

    const schedulePaint = () => {
      /* Track "queued" with a boolean, never via the timer/raf handle.
         requestAnimationFrame returns a positive integer but **the first frame
         may be 0**; treating 0 as "frame already queued" stops all future
         scheduling — only the first paint happens, the rest piles up in acc. */
      if (paintQueued) return;
      paintQueued = true;
      rafId = (window.requestAnimationFrame || ((f) => setTimeout(f, 16)))(paintNow);
    };

    /* Fallback: rAF doesn't run while hidden and on return a frame can be
       missed (especially in Safari low-power mode). Force a paint on visibility change. */
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && acc && paintedLen !== acc.length) paintNow();
    });
    /* On iOS rAF can stop entirely when backgrounded, locked, or switching
       apps. deltas keep arriving (fetch doesn't stop) but nothing paints —
       "only the thinking shows, the answer needs a refresh".
       So a low-frequency timer backs up rAF: whenever content is ahead of what
       was painted, paint synchronously. 150ms has negligible cost. */
    const paintWatchdog = setInterval(() => {
      if (acc && paintedLen !== acc.length) paintNow();
    }, 150);

    const flushBubble = () => {
      if (rafId !== null) {
        (window.cancelAnimationFrame || clearTimeout)(rafId);
        rafId = null;
      }
      paintQueued = false;
      const need = acc && paintedLen !== acc.length;
      /* rAF doesn't run while hidden, so paint synchronously here or the tail is lost */
      if (need || document.hidden) paintNow();
    };

    try {
      await ready;
      const res = await fetch(API + 'chat', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-CSRF': csrfToken || '' },
        body: JSON.stringify({
          message: text,
          bk: targetSid ? undefined : targetBk,
          rid: targetSid || undefined,
        }),
      });
      if (res.status === 401) {
        location.replace(BASE + 'login');
        throw new Error('Session expired');
      }
      if (!res.ok || !res.body) {
        throw new Error('Request failed ' + res.status);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      /* Whether done was received. A stream that ends without done was cut
         mid-way (iOS backgrounding killed the keep-alive, frp reconnect, etc.):
         content is partial and the user must be told, not shown as success. */
      let sawDone = false;
      /* Time of the last received data, used by the watchdog below */
      let lastChunkAt = performance.now();
      /* Stall watchdog: abort after 90s with no bytes at all.
         After iOS returns from background the old TCP connection is often dead
         without local knowledge, so read() hangs forever — "stuck until refresh".
         A healthy answer always produces output within that window (even the
         slowest first token has heartbeats). */
      stall = setInterval(() => {
        if (performance.now() - lastChunkAt > 90000) {
          clearInterval(stall);
          try { reader.cancel(); } catch (e) { /* already closed */ }
        }
      }, 5000);

      for (;;) {
        const { value, done } = await reader.read();
        if (view !== viewVersion) { await reader.cancel(); return; }
        if (done) break;
        lastChunkAt = performance.now();
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let evt;
          try { evt = JSON.parse(line); } catch (e) { continue; }

          if (evt.type === 'init') {
            sid = evt.session_id || sid;
            /* Don't remove the typing indicator yet: there can be a few seconds
               between init and the first tool call, so hand off to the thinking
               bar first to avoid a blank gap. */
            think = ensureThink();
            try { t.remove(); } catch (e) { /* already removed */ }
          } else if (evt.type === 'step') {
            try { t.remove(); } catch (e) { /* already removed */ }
            pushStep(evt);
          } else if (evt.type === 'answer_start') {
            finishThink();
            ensureBubble();
          } else if (evt.type === 'delta') {
            try { t.remove(); } catch (e) { /* already removed */ }
            finishThink();
            acc += evt.text || '';
            schedulePaint();
            /* Diagnostics: tells "data not received" apart from "not rendered" when output stops early */
          } else if (evt.type === 'done') {
            sid = evt.session_id || sid;
            sawDone = true;
            accepted = evt.accepted === true;
            finishThink();
            /* done means we're finished. Don't wait for read() to return done
               again: despite Connection: close, the TCP FIN can be delayed
               through frp/nginx/browser caches (on device: "all content shown
               but busy stuck"), so finally never runs and the next message is
               dropped as "busy". Cancel the reader so read() returns at once. */
            try { reader.cancel(); } catch (e) { /* already closed */ }
            if (evt.ms) paintLatency(evt.ms);
            /* Hermes produced images this turn (referenced in text or newly generated)
               → send them to the preview panel and light up the pull handle */
            if (Array.isArray(evt.images) && evt.images.length) {
              lastImages = evt.images;
              showPreview(evt.images[0].url);
              const trig = document.getElementById('drawerTrigger');
              if (trig) trig.classList.add('has-image');
            }
          } else if (evt.type === 'error') {
            throw new Error(evt.error || 'Backend error');
          }
        }
      }

      try { t.remove(); } catch (e) { /* already removed */ }
      flushBubble();                      /* paint the final chunk immediately at wrap-up */
      if (!bubbleBox && accepted && !acc) {
        // A delivery acknowledgement has no assistant message.
      } else if (!bubbleBox) {
        addAI(acc || '(Backend returned no text)');
      } else if (!acc.trim()) {
        bubbleBox.textContent = '(Backend returned no text)';
      }

      /* Stream ended without done: content may be partial.
         Append a notice after the bubble; don't pass it off as success. */
      if (!sawDone && acc.trim() && bubbleBox && !bubbleBox.querySelector('.stream-cut')) {
        const tip = document.createElement('div');
        tip.className = 'stream-cut';
        tip.textContent = '⚠️ The answer may be incomplete (connection lost). Refresh or send again.';
        bubbleBox.appendChild(tip);
      }

      /* After the first reply of a new chat, bind Hermes' session_id so later
         messages in the same chat use --resume and keep context.
         Note: swallow errors here. This runs after the stream ends; a throw
         would fall into the catch below and overwrite the rendered answer with
         plain text — looking like "the answer didn't render until refresh". */
      if (sid) {
        const existed = serverSessions.some((s) => s.id === sid);
        activeSid = sid;
        if (!existed) {
          try {
            await loadSessions();
          } catch (e) {
            console.warn('[chat] failed to refresh session list; answer unaffected', e);
          }
        }
      }
    } catch (err) {
      if (view !== viewVersion) return;
      try { t.remove(); } catch (e) { /* already removed */ }
      const msg = (err && err.message) ? err.message : 'Unknown error';
      /* If content exists, keep the markdown render and only append the error
         line at the end; a full textContent overwrite would lose formatting. */
      if (bubbleBox) {
        flushBubble();
        if (acc.trim()) {
          const tip = document.createElement('div');
          tip.className = 'stream-cut';
          tip.textContent = '⚠️ ' + msg;
          bubbleBox.appendChild(tip);
        } else {
          bubbleBox.textContent = '⚠️ ' + msg;
        }
      } else {
        addAI('⚠️ ' + msg);
      }
    } finally {
      /* release() must come first: it's the only path that clears busy.
         If earlier cleanup blocked it, all later messages would be dropped as
         "busy". Clearing timers is housekeeping and must not affect sending. */
      release();
      try { clearTimeout(guard); } catch (e) { /* ignore */ }
      try { clearInterval(stall); } catch (e) { /* ignore */ }
      try { clearInterval(paintWatchdog); } catch (e) { /* ignore */ }
    }
  })();
}

function once(fn) {
  let called = false;
  return (...args) => {
    if (called) return;
    called = true;
    fn(...args);
  };
}

/* ───────────────────────── Pull-up preview ───────────────────────── */
const drawer = $('#drawer');
const drawerClip = $('#drawerClip');
const backdrop = $('#drawerBackdrop');
const trigger = $('#drawerTrigger');
const pill = trigger.querySelector('.dt-pill');
const drawerBody = drawer.querySelector('.drawer-body');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const PULL_START_PX = 6;
const unit = n => Math.max(0, Math.min(1, n));
const smooth = n => { const x = unit(n); return x * x * (3 - 2 * x); };
let pull = null;
let dOpen = false;
let progress = 0, goal = 0, settle = null;
let lift = 0, travel = 0, panelRadius = 0;
let frame = 0, lastFrame = 0;

function drawerFeedback(duration) {
  if (document.hidden || vibratePhone(duration) || reducedMotion.matches) return;
  pill.classList.add('feedback');
}
pill.addEventListener('animationend', e => {
  if (e.animationName === 'drawerFeedback') pill.classList.remove('feedback');
});

function measureDrawer() {
  const panel = drawer.getBoundingClientRect();
  const origin = trigger.getBoundingClientRect().top + pill.offsetTop + pill.offsetHeight / 2;
  panelRadius = parseFloat(getComputedStyle(drawer).borderTopLeftRadius);
  lift = Math.max(1, origin - (panel.top + panel.bottom) / 2);
  travel = lift + (panel.height - pill.offsetHeight) / 2;
}

// The stroke travels to the center first. Only the remaining distance
// separates its two edges. The sheet itself never moves or scales.
function paintDrawer(p) {
  const distance = p * travel;
  const rise = Math.min(distance, lift);
  const split = Math.max(0, distance - lift);
  const maxSplit = travel - lift;
  const rounding = panelRadius * unit(split / Math.max(1, Math.min(panelRadius, maxSplit)));

  pill.style.transform = `translate3d(0,${-rise}px,0)`;
  pill.style.setProperty('--stretch', smooth(rise / lift));
  pill.style.setProperty('--split', split + 'px');
  pill.style.setProperty('--rounding', rounding + 'px');
  trigger.classList.toggle('moving', p > 0 && p < 1);
  trigger.classList.toggle('unfolded', p === 1);

  drawer.style.setProperty('--cut', (maxSplit - split) + 'px');
  drawer.style.setProperty('--side-cut', (panelRadius - rounding) + 'px');
  drawer.style.setProperty('--paper', smooth(split / 10));
  drawer.style.setProperty('--shade', smooth((maxSplit - split) / 24));
  drawer.classList.toggle('unrolling', split > 0 && (p < 1 || !dOpen));
  drawer.classList.toggle('open', p === 1 && dOpen);
  backdrop.style.visibility = p > 0 ? 'visible' : '';
  backdrop.style.setProperty('--dim', smooth(p));
}

// One continuous position for pressing, dragging, releasing and reversing.
function advanceDrawer(now) {
  frame = 0;
  const dt = Math.max(0, Math.min(48, now - lastFrame));
  lastFrame = now;
  if (reducedMotion.matches) {
    progress = goal;
  } else if (settle) {
    // Continue from the last painted position, even after a reversal.
    const t = (now - settle.start) / settle.duration;
    progress = t >= 1 ? goal : settle.from + (goal - settle.from) * smooth(t);
  } else {
    const step = (goal - progress) * (1 - Math.exp(-dt / 22));
    const limit = dt / 165;
    progress += Math.max(-limit, Math.min(limit, step));
    if (Math.abs(goal - progress) < .001) progress = goal;
  }
  paintDrawer(progress);
  // Only the user's drag can cross the threshold. Ignore layout repaints
  // and latch once per gesture so a trembling finger cannot repeat the tick.
  if (pull?.dragging && pull.touch && !pull.crossedCenter) {
    const crossed = pull.opening ? progress * travel >= lift : progress * travel <= lift;
    if (crossed) {
      pull.crossedCenter = true;
      drawerFeedback(8);
    }
  }
  if (progress !== goal) {
    frame = requestAnimationFrame(advanceDrawer);
  } else if (settle?.feedback) {
    drawerFeedback(goal ? 16 : 12);
  }
}

function moveDrawer(to, feedback = false) {
  goal = unit(to);
  settle = pull?.dragging ? null : {
    feedback, from: progress,
    start: performance.now(),
    duration: 140 + 135 * Math.abs(goal - progress),
  };
  if (!frame) {
    lastFrame = performance.now();
    frame = requestAnimationFrame(advanceDrawer);
  }
}

function settleDrawer(open, touch = false) {
  const feedback = touch && open !== dOpen;
  dOpen = open;
  trigger.setAttribute('aria-expanded', String(open));
  drawer.setAttribute('aria-hidden', String(!open));
  backdrop.classList.toggle('show', open);
  moveDrawer(open ? 1 : 0, feedback);
}

function voiceHoldActive() {
  const mode = window.__composer?.S.mode;
  return mode === 'preparing' || mode === 'recording';
}

function pullStart(point, opening, onHandle) {
  if (pull || opening === dOpen || voiceHoldActive()) return;
  pull = {
    opening, onHandle, x: point.clientX, y: point.clientY,
    touch: point.identifier !== undefined, crossedCenter: false,
    start: progress, distance: 0, time: performance.now(), speed: 0, dragging: false,
  };
}

function pullMove(point) {
  if (!pull) return;
  if (voiceHoldActive()) { pullEnd(true); return; }
  const dy = (pull.y - point.clientY) * (pull.opening ? 1 : -1);
  const dx = Math.abs(point.clientX - pull.x);
  if (!pull.dragging) {
    if (dy <= PULL_START_PX || dy <= dx * 1.1) return;
    if (!pull.opening && drawerBody.scrollTop > 0) return;
    if (pull.opening && !pull.onHandle) {
      window.__suppressNextTap?.();
    }
    measureDrawer();
    pull.dragging = true;
  }

  const now = performance.now();
  const speed = (dy - pull.distance) / Math.max(1, now - pull.time);
  pull.speed = .6 * pull.speed + .4 * speed;
  pull.time = now;
  pull.distance = dy;
  const amount = Math.max(0, dy) / travel;
  moveDrawer(pull.start + (pull.opening ? amount : -amount));
}

function pullEnd(cancelled = false) {
  if (!pull) return;
  const gesture = pull;
  pull = null;
  if (!gesture.dragging) return;
  const fraction = gesture.distance / travel;
  const flick = performance.now() - gesture.time < 100 && gesture.speed > .8 && fraction > .18;
  const midpoint = gesture.opening ? lift : travel - lift;
  const commit = !cancelled && (flick || gesture.distance >= midpoint);
  settleDrawer(commit ? gesture.opening : !gesture.opening, gesture.touch);
}

// On iOS the field veil handles touch events, so observe them in capture
// phase. Mouse drags need capture when the pointer leaves the narrow handle.
function bindDrawerPull(zone, opening) {
  const begin = (point, target) => {
    const handle = trigger.contains(target);
    if (opening && !handle && target.closest('button')) return;
    pullStart(point, opening, handle);
  };
  const opts = { passive: true, capture: true };
  zone.addEventListener('touchstart', e => {
    if (e.touches.length === 1) begin(e.touches[0], e.target);
    else pullEnd(true);
  }, opts);
  zone.addEventListener('touchmove', e => {
    if (e.touches.length === 1) pullMove(e.touches[0]);
  }, opts);
  zone.addEventListener('touchend', () => pullEnd(), opts);
  zone.addEventListener('touchcancel', () => pullEnd(true), opts);

  zone.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    begin(e, e.target);
    if (pull && (pull.onHandle || !opening)) e.target.setPointerCapture(e.pointerId);
  }, true);
  zone.addEventListener('pointermove', e => {
    if (e.pointerType === 'mouse') pullMove(e);
  }, true);
  zone.addEventListener('pointerup', e => {
    if (e.pointerType === 'mouse') pullEnd();
  }, true);
  zone.addEventListener('pointercancel', e => {
    if (e.pointerType === 'mouse') pullEnd(true);
  }, true);
}

bindDrawerPull($('#composerGesture'), true);
bindDrawerPull(drawer, false);
trigger.addEventListener('click', e => {
  if (e.detail === 0 && !pull && !voiceHoldActive()) {
    measureDrawer();
    settleDrawer(!dOpen);
  }
});
backdrop.addEventListener('click', e => {
  const touch = e.pointerType === 'touch' || (!e.pointerType && e.detail > 0 && navigator.maxTouchPoints > 0);
  settleDrawer(false, touch);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && dOpen) settleDrawer(false);
});

const drawerObserver = new ResizeObserver(() => {
  if (progress || goal) {
    measureDrawer();
    paintDrawer(progress);
  }
});
drawerObserver.observe(drawer);
drawerObserver.observe(drawerClip);

/* ───────────────────────── Image preview ───────────────────────── */
/* Images returned by Hermes are shown here.
   Current design: one at a time — newer images replace it; no thumbnail list.
   External code only needs window.__showPreview(url). */
const previewStage = $('#previewStage');
const previewImg = $('#previewImg');
const previewEmpty = $('#previewEmpty');

function showPreview(url) {
  if (!previewImg || !url || typeof url !== 'string') return;
  previewImg.classList.remove('loaded');
  previewImg.hidden = false;
  if (previewEmpty) previewEmpty.style.display = 'none';
  if (previewStage) previewStage.classList.remove('empty');

  previewImg.src = url;
  /* onload may not fire for cached images; use complete as a fallback */
  const reveal = () => previewImg.classList.add('loaded');
  if (previewImg.complete && previewImg.naturalWidth) reveal();
  else previewImg.onload = reveal;
}

/* Clear the preview back to the "No image" empty state */
/* Images sent by Hermes this turn (the first one goes to the preview) */
let lastImages = [];

function clearPreview() {
  lastImages = [];
  const trig = document.getElementById('drawerTrigger');
  if (trig) trig.classList.remove('has-image');
  if (!previewImg) return;
  previewImg.removeAttribute('src');
  previewImg.classList.remove('loaded');
  previewImg.hidden = true;
  if (previewEmpty) previewEmpty.style.display = '';
  if (previewStage) previewStage.classList.add('empty');
}

/* Tap the image to view it full screen (native Safari preview, no custom overlay) */
previewImg?.addEventListener('click', () => {
  if (!previewImg.src) return;
  window.open(previewImg.src, '_blank');
});

/* Legacy API: arrays are accepted but only the first item is used (one image at a time) */
window.__addPreviewImages = (urls) => {
  const url = Array.isArray(urls) ? urls[0] : urls;
  showPreview(url);
};
window.__showPreview = showPreview;
window.__clearPreview = clearPreview;

/* ══════════ Top bar fade mask ══════════ */
/* Show the fade mask only once content actually scrolls under the top bar,
   otherwise it paints a dark horizontal band on a static page (the background
   looks cut in two). Sync on scroll plus touch events so throttled scroll
   events in some browsers don't leave the state stale. */
(function initTopbarFade() {
  const topbar = document.querySelector('.topbar');
  const feed = document.getElementById('feed');
  if (!topbar || !feed) return;

  let last = -1;
  const sync = () => {
    const y = feed.scrollTop;
    if (y === last) return;
    last = y;
    topbar.classList.toggle('scrolled', y > 4);
  };

  feed.addEventListener('scroll', sync, { passive: true });
  feed.addEventListener('touchmove', sync, { passive: true });
  feed.addEventListener('touchend', sync, { passive: true });
  window.addEventListener('resize', sync);
  /* Sending a message grows the content, which may change scroll position */
  const mo = new MutationObserver(sync);
  mo.observe(feed, { childList: true, subtree: true });

  sync();
})();

/* ══════════ Connection latency indicator ══════════ */
/* Measure real RTT with a same-origin request (the page is tiny; body is ignored).
   Three color tiers: < 120ms green / 120-350ms amber / > 350ms or failure red. */
const brandState = $('#brandState');
const bsText = brandState?.querySelector('.bs-text');

const LAT_GOOD = 120;
const LAT_FAIR = 350;

function paintLatency(ms) {
  if (!brandState || !bsText) return;
  if (ms === null) {
    brandState.dataset.state = 'poor';
    bsText.textContent = 'Offline';
    brandState.title = 'Connection failed';
    return;
  }
  const state = ms < LAT_GOOD ? 'good' : (ms < LAT_FAIR ? 'fair' : 'poor');
  brandState.dataset.state = state;
  bsText.textContent = Math.round(ms) + ' ms';
  brandState.title = `Latency ${Math.round(ms)} ms`;
}

async function pingLatency() {
  const t0 = performance.now();
  try {
    /* Use /api/status: it really probes the local Hermes health endpoint, so
       this number reflects whether/how fast the backend is alive, not the page RTT. */
    const data = await apiFetch('status');
    const rtt = performance.now() - t0;
    const backend = data.backend || data.hermes || {};
    if (backend.ok === false) {
      paintLatency(null);
      return;
    }
    /* Take the larger of backend-reported time and network round trip; avoid an optimistic number */
    paintLatency(Math.max(rtt, backend.ms || 0));
  } catch (e) {
    paintLatency(null);
  }
}

pingLatency();
/* Refresh every 8s; refresh immediately when the page returns to the foreground */
setInterval(pingLatency, 8000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pingLatency();
});

/* Exposed externally (a backend-measured latency can be pushed later) */
window.__setLatency = paintLatency;

/* ══════════ Session list (slides in from the left) ══════════ */
const openChats = $('#openChats');
const sessions = $('#sessions');
const sessionsBackdrop = $('#sessionsBackdrop');
const sessionsList = $('#sessionsList');

let sOpen = false;

/* ───────────── Sessions (real Hermes session store) ─────────────
   The sidebar lists Hermes' own sessions; opening one loads real history and
   later messages continue it via --resume. A new chat starts as a draft and is
   bound to the Hermes session_id after the first reply. */

let viewVersion = 0;
let historySnapshot = null;
let serverSessions = [];   // from /api/sessions
let activeSid = null;      // current Hermes session id; null = new chat draft
let activeBk = newBk();    // Hermes session key for the draft (aipanel-xxxx)

function newBk() {
  const alphabet = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 16; i += 1) s += alphabet[Math.floor(Math.random() * 16)];
  return 'aipanel-' + s;
}

function relTime(ms) {
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (diff < 60e3) return 'Just now';
  if (diff < 3600e3) return Math.floor(diff / 60e3) + ' min ago';
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' hr ago';
  if (diff < 7 * 86400e3) return Math.floor(diff / 86400e3) + ' d ago';
  const d = new Date(ms);
  return (d.getMonth() + 1) + '/' + d.getDate();
}

function renderSessions() {
  if (!sessionsList) return;
  sessionsList.innerHTML = '';

  /* Show a draft item at the top of a new, unsent chat. Otherwise tapping
     "New chat" leaves the sidebar unchanged and looks like a dead button. */
  if (!activeSid) {
    const draft = document.createElement('button');
    draft.className = 'session-item active draft';
    draft.type = 'button';
    draft.innerHTML = '<span class="si-text">New chat…</span><span class="si-time">Not sent</span>';
    sessionsList.appendChild(draft);
  }

  if (!serverSessions.length) {
    const d = document.createElement('div');
    d.className = 'sessions-empty';
    d.textContent = activeSid ? 'No chats yet' : '';
    if (d.textContent) sessionsList.appendChild(d);
    return;
  }
  serverSessions.forEach((s) => {
    const b = document.createElement('button');
    b.className = 'session-item' + (s.id === activeSid ? ' active' : '');
    b.type = 'button';
    b.dataset.id = s.id;
    b.innerHTML = `<span class="si-text">${esc(s.title || '(Untitled)')}</span>`
      + `<span class="si-time">${esc([s.application && s.application !== 'default' ? s.application : '', relTime(s.at)].filter(Boolean).join(' · '))}</span>`;
    b.addEventListener('click', () => switchSession(s.id));
    sessionsList.appendChild(b);
  });
}

async function loadSessions() {
  try {
    const data = await apiFetch('sessions');
    serverSessions = data.sessions || [];
  } catch (e) {
    return;
  }
  renderSessions();
}

function showWelcome() {
  msgList.innerHTML = '';
  addAI('What would you like to ask?', {
    title: 'Connected',
    rows: [['Session', activeSid ? 'Resumed' : 'New']],
  });
}

function drawHistory(messages) {
  messages.forEach((m) => {
    if (m.role === 'user') addUser(m.text);
    else addAI(m.text);
  });
}

let refreshing = false;
async function refreshApplications() {
  if (document.hidden || refreshing || busy) return;
  refreshing = true;
  const view = viewVersion;
  const id = activeSid;
  try {
    await loadSessions();
    if (!id || view !== viewVersion || busy || !serverSessions.some(s => s.id === id && s.remote)) return;
    const data = await apiFetch('history?id=' + encodeURIComponent(id));
    const snapshot = JSON.stringify(data.messages);
    if (view !== viewVersion || busy || id !== activeSid || snapshot === historySnapshot) return;
    historySnapshot = snapshot;
    msgList.innerHTML = '';
    drawHistory(data.messages);
  } catch { /* Retry on the next refresh. */ }
  finally { refreshing = false; }
}
setInterval(refreshApplications, 8000);

async function switchSession(id) {
  sessionsClose();
  if (id === activeSid) return;
  window.__composer?.cancelVoiceWork();
  const view = ++viewVersion;
  historySnapshot = null;
  activeSid = id;
  renderSessions();

  msgList.innerHTML = '';
  sendQueue.length = 0;
  clearPreview();
  const tip = addTyping('Loading history');
  try {
    const data = await apiFetch('history?id=' + encodeURIComponent(id));
    tip.remove();
    if (view !== viewVersion) return;
    const msgs = data.messages || [];
    historySnapshot = JSON.stringify(msgs);
    if (!msgs.length) {
      addAI('This chat has no visible messages yet.');
      return;
    }
    drawHistory(msgs);
  } catch (e) {
    tip.remove();
    if (view !== viewVersion) return;
    addAI('Failed to load history: ' + (e.message || e));
  }
}

function newSession() {
  viewVersion++;
  historySnapshot = null;
  window.__composer?.cancelVoiceWork();
  activeSid = null;
  activeBk = newBk();
  msgList.innerHTML = '';
  sendQueue.length = 0;
  clearPreview();
  renderSessions();
  sessionsClose();
  showWelcome();
}

function sessionsOpen() {
  /* Don't exit early with `if (sOpen) return`: during a drag bounce sOpen may
     already be true, yet the panel still has to be restored to the open position. */
  sOpen = true;
  openChats.setAttribute('aria-expanded', 'true');
  sessions.inert = false;
  sessions.style.transform = '';
  sessions.classList.remove('dragging');
  sessions.classList.add('open');
  sessions.setAttribute('aria-hidden', 'false');
  sessionsBackdrop.classList.add('show');
}
function sessionsClose() {
  /* Same as above: must really close even during a drag bounce */
  sOpen = false;
  openChats.setAttribute('aria-expanded', 'false');
  if (sessions.contains(document.activeElement)) openChats.focus({ preventScroll: true });
  sessions.inert = true;
  sessions.style.transform = '';
  sessions.classList.remove('dragging');
  sessions.classList.remove('open');
  sessions.setAttribute('aria-hidden', 'true');
  sessionsBackdrop.classList.remove('show');
}
/* Keep sOpen in sync with the DOM so gestures aren't swallowed after external class changes */
function sessionsIsOpen() {
  const actual = sessions.classList.contains('open');
  if (sOpen !== actual) sOpen = actual;
  return sOpen;
}

openChats.addEventListener('click', () => {
  sessionsOpen();
  $('#btnNewChat').focus({ preventScroll: true });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sessionsIsOpen()) sessionsClose();
});
$('#btnNewChat')?.addEventListener('click', newSession);

/* Sign out: invalidate the session server-side, then return to login.
   Local chat history is cleared so the next person on this device sees nothing. */
$('#btnLogout')?.addEventListener('click', async () => {
  try {
    await apiFetch('logout', { method: 'POST' });
  } catch (e) { /* token already expired — still go to login */ }
  location.replace(BASE + 'login');
});
/* Tap outside the panel to close (the backdrop covers the rest of the screen) */
sessionsBackdrop?.addEventListener('click', sessionsClose);
/* Fallback: on devices the click is sometimes swallowed by gesture handling,
   so also treat a touch that starts on the backdrop and doesn't move as a tap */
let backdropTouch = null;
sessionsBackdrop?.addEventListener('touchstart', (e) => {
  const t = e.touches[0];
  backdropTouch = t ? { x: t.clientX, y: t.clientY } : null;
}, { passive: true });
sessionsBackdrop?.addEventListener('touchend', (e) => {
  if (!backdropTouch) return;
  const t = e.changedTouches[0];
  const moved = t ? Math.hypot(t.clientX - backdropTouch.x, t.clientY - backdropTouch.y) : 99;
  backdropTouch = null;
  if (moved < 12) sessionsClose();
}, { passive: true });

/* Swipe right from the left edge to reveal the list; when open, swipe left/right inside it to close */
let sPull = null;
const EDGE_W = 24;

function sStart(x, y) {
  /* Note: do NOT add an `if (pull) return` guard here. The drawer's pull is a
     different gesture object; if it wasn't cleared after an error it would
     block the session list forever ("can't swipe it out at all"). The two start
     zones don't overlap (the drawer's is the bottom composer). */

  if (sessionsIsOpen()) {
    /* Already open: allow a leftward swipe inside the panel (x < panel width) to close */
    const w = sessions.offsetWidth || 300;
    if (x <= w) {
      sPull = { x0: x, y0: y, dx: 0, moved: false, active: true, mode: 'close' };
    }
    return;
  }

  /* Only accept gestures starting at the left screen edge, so they don't clash with composer swipes */
  if (x > EDGE_W) return;
  sPull = { x0: x, y0: y, dx: 0, moved: false, active: true, mode: 'open' };
}

function sMove(x, y) {
  if (!sPull || !sPull.active) return;
  const dx = x - sPull.x0;
  const dy = Math.abs(y - sPull.y0);
  sPull.dx = dx;
  if (Math.abs(dx) > 6 || dy > 6) sPull.moved = true;

  const w = sessions.offsetWidth || 300;

  if (sPull.mode === 'open') {
    if (sessionsIsOpen()) return;
    /* Only mostly-horizontal movement moves the panel */
    if (dx > 6 && dx > dy * 1.1) {
      if (!sPull.dragging) {
        sPull.dragging = true;
        sessions.classList.add('dragging');
        sessionsBackdrop.classList.add('show');
        sessions.setAttribute('aria-hidden', 'false');
      }
      const visible = Math.min(w, dx);
      sessions.style.transform = `translate3d(${visible - w}px, 0, 0)`;
    }
  } else {
    /* mode === 'close': drag left, offset goes from 0 toward -w */
    if (dx < -6 && Math.abs(dx) > dy * 1.1) {
      if (!sPull.dragging) {
        sPull.dragging = true;
        sessions.classList.add('dragging');
      }
      const visible = Math.max(0, w + dx);
      sessions.style.transform = `translate3d(${visible - w}px, 0, 0)`;
    }
  }
}

function sEnd() {
  if (!sPull) return;
  const { dx, dragging, mode } = sPull;
  sPull.active = false;
  sPull = null;

  /* Clear the drag's inline transform first; it outranks the .open CSS rule
     and the panel would stop where the drag left it */
  sessions.classList.remove('dragging');
  sessions.style.transform = '';
  void sessions.offsetWidth;   /* force reflow so the CSS rules take over at once */

  if (!dragging) return;
  const w = sessions.offsetWidth || 300;

  if (mode === 'close') {
    /* Close if dragged left more than 26% of the width */
    if (dx < -w * 0.26) sessionsClose();
    else sessionsOpen();
    return;
  }

  if (dx > w * 0.34) sessionsOpen();
  else sessionsClose();
}

/* Listen on document (capture) so a start anywhere is seen, but only
   activate when x falls on the left edge */
function onDocTouchStart(e) {
  const t = e.touches[0];
  if (t) sStart(t.clientX, t.clientY);
}
function onDocTouchMove(e) {
  const t = e.touches[0];
  if (t) sMove(t.clientX, t.clientY);
}

document.addEventListener('touchstart', onDocTouchStart, { passive: true, capture: true });
document.addEventListener('touchmove', onDocTouchMove, { passive: true, capture: true });
document.addEventListener('touchend', () => sEnd(), { passive: true, capture: true });
document.addEventListener('touchcancel', () => sEnd(), { passive: true, capture: true });

/* Desktop: drag with the mouse from the left edge */
document.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'mouse') return;
  sStart(e.clientX, e.clientY);
});
document.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse' || !sPull) return;
  sMove(e.clientX, e.clientY);
});
document.addEventListener('pointerup', (e) => {
  if (e.pointerType !== 'mouse') return;
  sEnd();
});

/* ── Left-edge hot zone: preferred start for the gesture ──
   The document listeners above are the fallback. On iOS the composer veil's
   preventDefault can keep touchstart from reaching some document paths, so the
   left edge gets its own channel: a pointer in this thin strip is handled here
   without relying on document bubbling. */
const edgeSwipe = document.getElementById('edgeSwipe');
if (edgeSwipe) {
  const edgeTouch = (e) => {
    const t = e.touches ? e.touches[0] : e;
    if (!t) return;
    /* When the panel is open the edge layer yields (close via panel swipe or backdrop tap) */
    if (sessionsIsOpen()) return;
    sStart(t.clientX, t.clientY);
  };
  edgeSwipe.addEventListener('touchstart', edgeTouch, { passive: true });
  edgeSwipe.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (t) sMove(t.clientX, t.clientY);
  }, { passive: true });
  edgeSwipe.addEventListener('touchend', () => sEnd(), { passive: true });
  edgeSwipe.addEventListener('touchcancel', () => sEnd(), { passive: true });

  edgeSwipe.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    edgeTouch(e);
  });
  edgeSwipe.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || !sPull) return;
    sMove(e.clientX, e.clientY);
  });
  edgeSwipe.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'mouse') return;
    sEnd();
  });
}

renderSessions();

/* ───────────────────────── Init ───────────────────────── */
/* No made-up data at startup: read /api/status and show the real backend state. */
async function seed() {
  let rows = [['Backend', 'Checking'], ['Handler', 'Checking'], ['Session', 'Established']];
  try {
    const data = await apiFetch('status');
    const h = data.backend || data.hermes || {};
    rows = [
      ['Backend', 'Connected'],
      [h.name || 'Handler', h.ok ? (h.version || 'Ready') : 'Offline'],
      ['Response', (h.ms || 0) + ' ms'],
    ];
  } catch (e) {
    rows = [['Backend', 'Disconnected'], ['Handler', 'Unknown'], ['Session', 'Established']];
  }
  addAI('Muscovado is ready. Type a message, or hold the input bar to speak.', {
    title: 'System status',
    rows,
  });
  /* Sidebar lists real Hermes sessions; opening one shows real history */
  await loadSessions();
}

/* Voice/input logic lives in composer.js; it calls send from here */
window.__sendMessage = send;

seed();

/* Disable double-tap zoom / pull-to-refresh (more stable on full-screen phones) */
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault());

/* Fully lock page zoom and scroll: pinch zoom, rubber-banding, iOS double-tap zoom */
document.addEventListener('wheel', (e) => {
  if (e.ctrlKey) e.preventDefault();                 // desktop Ctrl+wheel zoom
}, { passive: false });

/* Legacy iOS Safari gesture events */
['gesturestart', 'gesturechange', 'gestureend'].forEach((ev) => {
  document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
});

/* ── Globally block the loupe ────────────────────────────
   WebKit bug 296492: iOS's tap-and-hold loupe can't be disabled via CSS, only
   with JS. But the cost is severe: preventDefault on touchstart makes iOS treat
   the touch as "not a user gesture", so a synchronous focus() afterwards can't
   raise the keyboard. The composer must therefore be let through precisely —
   its loupe problem is handled separately by the veil. */
/* Scrollable containers / clickable panels: hitting one hands the touch back to
   the browser. Note the whole session panel must pass — the global touchstart
   preventDefault also cancels the following click on iOS, which is why
   "New chat" and "Sign out" in the panel were unclickable. */
const SCROLLABLE = '#feed, .drawer-body, .sessions';
const scrollHost = (el) => (el && el.closest ? el.closest(SCROLLABLE) : null);
const isInputZone = (el) => !!(el && el.closest && el.closest('#inputBar'));

document.addEventListener('touchstart', (e) => {
  const t = e.target;
  // Cancelling touchstart also suppresses the native button click in Safari.
  if (t.closest('button') || t === backdrop) return;
  /* Composer: let the whole area through, or short taps can't raise the keyboard */
  if (isInputZone(t)) return;
  /* Scrollable containers: let through, or they can't scroll */
  if (scrollHost(t)) return;
  /* Everything else static: block the loupe (no keyboard here, so preventDefault is harmless) */
  e.preventDefault();
}, { passive: false });

/* Fix the whole page: only the feed and panel interiors may scroll.
   Note: don't set position:fixed on body — .app's 100dvh would then resolve
   against body and the layout collapses when the keyboard opens. Locking
   overflow is enough. */
document.documentElement.style.overflow = 'hidden';
document.body.style.overflow = 'hidden';

