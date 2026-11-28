/**
 * Workana Bid Sender - runs on workana.com pages, but only acts in the tab the
 * service worker opened for an approved bid.
 *
 *   task page  -> stop if already bid / blocked -> click the proposal button
 *   bid form   -> fill proposal, amount, delivery -> submit (or stop in test mode)
 *   after send -> confirm the form is gone or a success message is shown
 *
 * Cloudflare checks, captchas and login pages are never worked around: the
 * bid is reported "blocked" and the tab is left open for you.
 *
 * Workana's markup is not documented and changes. Every lookup here is by
 * visible text, field names and labels in Spanish, Portuguese and English, and
 * a failure reports the form fields it saw, so selectors can be fixed from
 * the dashboard's "Last bid form seen" panel.
 */
(() => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const send = msg => chrome.runtime.sendMessage(msg).catch(() => null);

  let finished = false;
  const result = async (status, detail, fields) => {
    if (finished) return;
    finished = true;
    await send({ type: 'bidder-result', status, detail, fields: fields ?? describeFields() });
  };
  const stage = s => send({ type: 'bidder-stage', stage: s });

  // ---------- page inspection ----------

  const visible = el => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const textOf = el => (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();

  async function waitFor(fn, ms, every = 500) {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(every);
    }
  }

  /** Cloudflare / captcha / login. Returns a reason, or null. */
  function blocker() {
    if (/^\/(\w{2}\/)?(login|signup|users\/sign_in)/i.test(location.pathname)) return 'Workana asked to log in';
    if (/just a moment|attention required|un momento|um momento/i.test(document.title)) return 'Cloudflare check';
    if (document.querySelector('#challenge-form, #cf-challenge-running, #challenge-stage, .cf-turnstile')) return 'Cloudflare check';
    const frames = [...document.querySelectorAll('iframe')];
    const big = f => { const r = f.getBoundingClientRect(); return r.width > 100 && r.height > 60 && visible(f); };
    if (frames.some(f => /challenges\.cloudflare\.com/.test(f.src) && big(f))) return 'Cloudflare check';
    if (frames.some(f => /hcaptcha\.com|recaptcha\/api2\/bframe|recaptcha\/enterprise\/bframe/.test(f.src) && big(f))) return 'Captcha';
    return null;
  }

  const ALREADY = /ya (enviaste|has enviado|ofertaste)|already (sent|bid|applied)|you('ve| have) (already )?(sent|bid)|j[aá] (enviou|enviaste)|ver (mi |tu )?propuesta\b|view (your |my )?proposal\b|editar (mi |tu )?propuesta\b|edit (your |my )?proposal\b|ver proposta\b|editar proposta\b/i;
  const BID_BUTTON = /env[ií]a(r)? (una |tu |mi )?propuesta|send (a |your )?proposal|place (a )?bid|make (a )?bid|enviar (uma |sua )?proposta|fa[zç]er (uma )?proposta|postular(me)?|ofertar/i;

  const clickables = () => [...document.querySelectorAll('a, button, [role="button"], input[type="submit"]')].filter(visible);

  function alreadyBid() {
    return clickables().find(b => ALREADY.test(textOf(b))) || [...document.querySelectorAll('.alert, .notice, [class*="alert"]')]
      .find(n => visible(n) && ALREADY.test(textOf(n)));
  }

  function bidButton() {
    const els = clickables();
    return els.find(b => /\/messages\/bid\//.test(b.getAttribute?.('href') || ''))
        || els.find(b => BID_BUTTON.test(textOf(b)));
  }

  // ---------- the form ----------

  const fieldText = el => {
    const parts = [el.name, el.id, el.placeholder, el.getAttribute('aria-label')];
    if (el.id) parts.push(document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText);
    parts.push(el.closest('label')?.innerText, el.closest('.form-group, .field, [class*="form-group"], [class*="field"]')?.querySelector('label')?.innerText);
    return parts.filter(Boolean).join(' ').toLowerCase();
  };

  const inputs = root => [...root.querySelectorAll('input, textarea, select, [contenteditable="true"]')]
    .filter(el => visible(el) && !['hidden', 'submit', 'button', 'file', 'image', 'reset'].includes(el.type));

  /** The proposal box: the biggest visible textarea / editor, preferring proposal-like names. */
  function proposalBox(root = document) {
    const boxes = inputs(root).filter(el => el.tagName === 'TEXTAREA' || el.isContentEditable);
    if (!boxes.length) return null;
    const score = el => {
      const r = el.getBoundingClientRect();
      return r.width * r.height * (/propuesta|proposta|proposal|bid|content|mensaje|message|descrip/.test(fieldText(el)) ? 4 : 1);
    };
    return boxes.sort((a, b) => score(b) - score(a))[0];
  }

  function formRoot(box) {
    return box.closest('form') || box.closest('[role="dialog"], .modal') || document;
  }

  const AMOUNT = /amount|budget|valor|monto|importe|price|precio|pre[cç]o|tarifa|rate|oferta|bid\[amount\]|usd|\$/;
  const DAYS = /deliver|entrega|plazo|prazo|days|d[ií]as|duration|duraci|tiempo|tempo|time/;

  function setValue(el, value) {
    el.focus();
    if (el.isContentEditable) {
      el.textContent = '';
      document.execCommand('insertText', false, value);
    } else if (el.tagName === 'SELECT') {
      el.value = value;
    } else {
      // Use the native setter so Vue/React see the change.
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    }
    for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
    el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
  }

  /** A delivery <select>: pick the option closest to `days` (understands days/weeks/months). */
  function pickDeliveryOption(select, days) {
    const toDays = t => {
      const m = String(t).toLowerCase().match(/(\d+)\s*(d|semana|week|seman|mes|month|m[eê]s)?/);
      if (!m) return null;
      const n = Number(m[1]), u = m[2] || 'd';
      return /sem|week/.test(u) ? n * 7 : /mes|month|m[eê]s/.test(u) ? n * 30 : n;
    };
    let best = null, bestDiff = Infinity;
    for (const o of select.options) {
      const d = toDays(o.text) ?? toDays(o.value);
      if (d == null) continue;
      const diff = Math.abs(d - days) + (d < days ? 0.5 : 0);   // prefer not promising faster than planned
      if (diff < bestDiff) { best = o; bestDiff = diff; }
    }
    return best?.value ?? null;
  }

  function describeFields(root = document) {
    return inputs(root).slice(0, 40).map(el => ({
      tag: el.tagName.toLowerCase(), type: el.type || (el.isContentEditable ? 'editor' : ''),
      name: el.name || '', id: el.id || '', placeholder: el.placeholder || '',
      label: fieldText(el).slice(0, 120), required: !!el.required, filled: !!(el.value || el.textContent || '').trim(),
    }));
  }

  async function fill(job) {
    const box = proposalBox();
    if (!box) return result('failed', 'Proposal box not found on the bid form');
    const root = formRoot(box);
    setValue(box, job.proposal);

    const rest = inputs(root).filter(el => el !== box);
    const amountEl = rest.find(el => el.tagName === 'INPUT' && AMOUNT.test(fieldText(el)) && !DAYS.test(fieldText(el)));
    const daysEl = rest.find(el => el !== amountEl && DAYS.test(fieldText(el)));
    const notes = [];

    if (amountEl) setValue(amountEl, String(job.amount));
    else notes.push('amount field not found');

    if (daysEl) {
      if (daysEl.tagName === 'SELECT') {
        const v = pickDeliveryOption(daysEl, job.days);
        if (v != null) setValue(daysEl, v); else notes.push('delivery option not matched');
      } else {
        setValue(daysEl, String(job.days));
      }
    } else notes.push('delivery field not found');

    await sleep(800);   // let the page validate and enable its submit button

    const missing = inputs(root).filter(el => el.required && !(el.value || el.textContent || '').trim())
      .map(el => el.name || el.id || fieldText(el).slice(0, 40));
    const fields = describeFields(root);

    if (job.testMode) {
      return result('filled', `Test mode: form filled, not sent${notes.length ? ` (${notes.join(', ')})` : ''}${missing.length ? `; empty required: ${missing.join(', ')}` : ''}`, fields);
    }
    if (missing.length) return result('failed', `Required fields left empty: ${missing.join(', ')}`, fields);
    if (!amountEl) return result('failed', 'Amount field not found - not sending a bid without a price', fields);

    const submit = [...root.querySelectorAll('button[type="submit"], input[type="submit"], button')]
      .filter(visible)
      .find(b => b.type === 'submit' || /env[ií]ar|send|submit|enviar proposta|postular|ofertar/i.test(textOf(b)));
    if (!submit) return result('failed', 'Submit button not found', fields);
    if (submit.disabled) return result('failed', 'Submit button is disabled - the form is not complete', fields);

    await stage('submitted');
    submit.click();
    await afterSubmit(root, box, fields);
  }

  const SUCCESS = /propuesta (fue )?enviada|enviaste (tu|una) propuesta|proposal (was )?sent|proposta (foi )?enviada|enviada con [eé]xito|successfully sent|[eé]xito/i;
  const ERROR_SEL = '.error, .alert-danger, .has-error .help-block, .invalid-feedback, [class*="error"]';
  // Short visible messages only: a wrapper whose class merely contains "error" is not an error.
  const errorsIn = root => [...root.querySelectorAll(ERROR_SEL)].filter(visible).map(textOf)
    .filter(t => t && t.length < 300);

  /** Same page after submit: wait for success, an error, or the form to go away (or a navigation, handled on load). */
  async function afterSubmit(root, box, fields) {
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      await sleep(700);
      const b = blocker();
      if (b) return result('blocked', `${b} after pressing send - check the tab`, fields);
      if (SUCCESS.test(document.body.innerText.slice(0, 20000))) return result('sent', 'Workana confirmed the proposal', fields);
      const errs = errorsIn(root);
      if (errs.length) return result('failed', `Workana said: ${errs.join(' | ').slice(0, 300)}`, fields);
      if (!box.isConnected || !visible(box)) return result('sent', 'Form closed after sending', fields);
    }
    result('failed', 'No confirmation after pressing send - check the tab before retrying', fields);
  }

  // ---------- main ----------

  async function run() {
    const hello = await send({ type: 'bidder-hello' });
    const job = hello?.job;
    if (!job) return;   // not our tab

    await waitFor(() => document.readyState === 'complete', 15000, 300);
    await sleep(1500);   // Workana renders with Vue after load

    const b = blocker();
    if (b) return result('blocked', `${b} - open the tab to continue`);

    // Back on a page after pressing send (the form navigated away).
    if (hello.stage === 'submitted') {
      if (proposalBox()) {
        const errs = errorsIn(document);
        return result('failed', errs.length ? `Workana said: ${errs.join(' | ').slice(0, 300)}` : 'The bid form came back after sending - check the tab');
      }
      return result('sent', `Sent (now on ${location.pathname})`);
    }

    const onTaskPage = location.pathname.replace(/\/+$/, '').endsWith(`/job/${job.slug}`);

    if (onTaskPage) {
      if (alreadyBid()) return result('failed', 'Already bid on this task');
      // Some layouts show the form right on the task page.
      if (hello.stage !== 'clicked') {
        const btn = await waitFor(bidButton, 10000);
        if (!btn) return result('failed', 'Proposal button not found on the task page (closed task, or Workana changed the page)',
          clickables().slice(0, 30).map(b => ({ tag: b.tagName.toLowerCase(), text: textOf(b).slice(0, 60), href: b.getAttribute('href') || '' })));
        await stage('clicked');
        btn.click();
      }
      // The click either navigates (this script runs again on the new page) or opens a form here.
      const box = await waitFor(() => proposalBox() || blocker(), 12000);
      if (!box) return result('failed', 'Clicked the proposal button but no bid form appeared');
      if (typeof box === 'string') return result('blocked', `${box} - open the tab to continue`);
      return fill(job);
    }

    // The bid form page.
    const box = await waitFor(() => proposalBox() || blocker(), 15000);
    if (!box) return result('failed', `No bid form on ${location.pathname}`);
    if (typeof box === 'string') return result('blocked', `${box} - open the tab to continue`);
    if (alreadyBid() && !proposalBox()) return result('failed', 'Already bid on this task');
    return fill(job);
  }

  run().catch(e => result('failed', `Script error: ${e.message}`));
})();
