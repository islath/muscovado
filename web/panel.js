/* One visible session, one in-flight watch. The gateway owns the snapshot. */
'use strict';

function createSessionPanel(request, ready, isOpen) {
  const trigger = document.querySelector('#drawerTrigger');
  const drawer = document.querySelector('#drawer');
  const body = drawer.querySelector('.drawer-body');
  const stage = document.querySelector('#previewStage');
  const image = document.querySelector('#previewImg');
  const empty = document.querySelector('#previewEmpty');
  const info = document.querySelector('#panelInfo');
  const status = document.querySelector('#panelStatus');
  const title = document.querySelector('#panelTitle');
  const text = document.querySelector('#panelText');
  const meter = document.querySelector('#panelProgress');
  const actions = document.querySelector('#panelActions');
  const notice = document.querySelector('#panelNotice');
  const labels = { empty: 'No content', ready: 'Available', running: 'In progress',
    new: 'New result', confirm: 'Confirmation required', error: 'Error' };

  let current;
  function indicate(state) {
    trigger.dataset.state = state;
    trigger.setAttribute('aria-label', 'Session panel · ' + labels[state]);
    trigger.title = labels[state];
    body.dataset.state = state;
  }

  function render() {
    const session = current;
    const panel = session.panel || session.task;
    const state = panel?.state || 'empty';
    const url = panel?.image;
    const details = !!panel && (!url || panel.title || panel.text ||
      panel.actions || panel.progress != null || !['new', 'ready'].includes(state));
    indicate(state);
    notice.textContent = '';
    stage.hidden = !!panel && !url;
    stage.classList.toggle('empty', !url);
    empty.hidden = !!url;
    image.hidden = !url;
    if ((url || null) !== image.getAttribute('src')) {
      image.classList.remove('loaded');
      if (url) image.src = url;
      else image.removeAttribute('src');
    }
    if (url && image.complete && !image.naturalWidth) {
      notice.textContent = 'Image unavailable';
      indicate('error');
    }
    info.hidden = !details;
    drawer.classList.toggle('with-details', !!details);
    const source = session.id?.includes(':') ? session.id.split(':', 1)[0] : '';
    status.textContent = [source, labels[state]].filter(Boolean).join(' · ');
    title.textContent = panel?.title || '';
    text.textContent = panel?.text || '';
    meter.hidden = panel?.progress == null;
    if (!meter.hidden) {
      meter.querySelector('progress').value = panel.progress;
      meter.querySelector('span').textContent = panel.progress + '%';
    }
    actions.replaceChildren();
    const version = session.version;
    for (const action of panel?.actions || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.dataset.style = action.style || 'default';
      button.disabled = state === 'new';
      button.addEventListener('click', () => submit(session, version, action.id));
      actions.append(button);
    }
  }

  image.addEventListener('load', () => {
    image.classList.add('loaded');
    opened();
  });
  image.addEventListener('error', () => {
    if (!image.hasAttribute('src')) return;
    notice.textContent = 'Image unavailable';
    indicate('error');
  });
  image.addEventListener('click', () => {
    if (!image.naturalWidth) return;
    if (!image.src.startsWith('data:')) {
      window.open(image.src, '_blank', 'noopener');
      return;
    }
    // Browsers block top-level navigation directly to a data URL.
    const [header, encoded] = image.src.split(',');
    if (!/^data:image\/(png|jpeg|webp|gif);base64$/.test(header)) return;
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: header.slice(5, -7) }));
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  function apply(session, data) {
    if (session !== current || data.unchanged || data.version <= session.version) return;
    session.version = data.version;
    session.panel = data.panel;
    session.local = false;
    if (data.version > 0) session.task = null;
    render();
    opened();
  }

  async function post(session, version, path, extra) {
    await ready;
    if (session !== current || version !== session.version) return;
    const data = await request('panel/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: session.id, version, ...extra }),
    });
    apply(session, data);
  }

  // Only a fully opened sheet acknowledges the exact revision the user saw.
  async function opened() {
    const session = current;
    if (!session || !isOpen() || document.hidden || session.panel?.state !== 'new') return;
    if (session.panel.image && !image.naturalWidth) return;
    if (!session.id || session.local) {
      session.panel.state = 'ready';
      render();
      return;
    }
    const version = session.version;
    if (session.reading === version) return;
    session.reading = version;
    try {
      await post(session, version, 'read');
    } catch {
      if (session === current && session.version === version) {
        session.reading = null;
        notice.textContent = 'Could not mark as read. Reopen to retry.';
      }
    }
  }

  async function submit(session, version, id) {
    if (session !== current || !isOpen() || version !== session.version || session.sending === version) return;
    session.sending = version;
    for (const button of actions.children) button.disabled = true;
    notice.textContent = 'Sending…';
    try {
      await post(session, version, 'action', { action_id: id });
    } catch {
      if (session === current && version === session.version) {
        notice.textContent = 'Action not confirmed. Check the application.';
        indicate('error');
      }
    }
  }

  // The response is immediate on change. Hidden pages detach and catch up on resume.
  function watch() {
    const session = current;
    session.controller?.abort();
    session.controller = null;
    clearTimeout(session.timer);
    if (!session.id || document.hidden) return;
    const controller = session.controller = new AbortController();
    const signal = controller.signal;
    async function poll() {
      const since = session.version < 0 ? '' : '&since=' + session.version;
      const timeout = setTimeout(() => controller.abort(), 30000);
      try {
        const data = await request('panel?id=' + encodeURIComponent(session.id) + since, { signal });
        if (!Number.isSafeInteger(data.version)) throw new Error('Missing panel version');
        if (!signal.aborted) apply(session, data);
        session.delay = 0;
      } catch {
        session.delay = Math.min(15000, (session.delay || 750) * 2);
      } finally {
        clearTimeout(timeout);
      }
      if (session !== current || session.controller !== controller || document.hidden) return;
      session.timer = setTimeout(signal.aborted ? watch : poll, session.delay);
    }
    poll();
    opened();
  }

  function bind(id) {
    if (current?.id === id && id) return;
    current?.controller?.abort();
    clearTimeout(current?.timer);
    current = { id, version: -1, panel: null };
    body.scrollTop = 0;
    render();
    watch();
  }
  document.addEventListener('visibilitychange', watch);
  window.addEventListener('pageshow', e => { if (e.persisted) watch(); });

  function task(state) {
    if (current.panel) return;
    current.task = state ? { state } : null;
    render();
  }

  // Compatibility with the original single-image helpers and unbound replies.
  function preview(url) {
    if (url && typeof url !== 'string') return;
    current.local = true;
    current.panel = url ? { state: 'new', image: url } : null;
    render();
    opened();
  }
  window.__addPreviewImages = urls => preview(Array.isArray(urls) ? urls[0] : urls);
  window.__showPreview = preview;
  window.__clearPreview = () => preview(null);
  bind(null);
  return { bind, opened, task, preview };
}
