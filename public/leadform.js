// Lead-gen pages (Sell your device · Corporate · Retailers): OTP verification + submit.
// One script for all three — the page's own fields are read from [data-f] inputs.
(function () {
  const $ = (id) => document.getElementById(id);
  const form = $('leadPageForm');
  if (!form) return;
  const page = form.dataset.page;
  const submitText = form.dataset.submit || 'Submit';
  const doneText = form.dataset.done || 'Received ✓';
  const phone = $('lf-phone');
  const sendBtn = $('lf-sendOtp');
  const otpField = $('lf-otpField');
  const otpInput = $('lf-otp');
  const verifyBtn = $('lf-verifyOtp');
  const otpHint = $('lf-otpHint');
  const submitBtn = $('lf-submit');
  const status = $('lf-status');
  const inputs = Array.from(form.querySelectorAll('[data-f]'));
  let verified = false;

  const setStatus = (msg, kind) => { status.textContent = msg; status.className = 'form-status' + (kind ? ' ' + kind : ''); };
  const clean = (v) => String(v || '').trim();
  const post = async (url, body) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || 'Something went wrong. Please try again.');
    return d;
  };

  // Arriving from an ad or a product page: ?model=… pre-fills the model field.
  try {
    const q = new URLSearchParams(location.search);
    inputs.forEach((el) => { const v = q.get(el.dataset.f); if (v && el.tagName !== 'SELECT') el.value = v.slice(0, 200); });
  } catch (err) {}

  sendBtn.addEventListener('click', async () => {
    if (!clean(phone.value)) { setStatus('Please enter your phone number.', 'err'); phone.focus(); return; }
    sendBtn.disabled = true; sendBtn.textContent = 'Sending…';
    try {
      const d = await post('/api/otp/send', { phone: phone.value });
      otpField.hidden = false;
      otpHint.textContent = d.mock ? 'Demo mode: the code is printed in the server console.' : 'Code sent. It expires in a few minutes.';
      otpInput.focus();
      setStatus('', '');
    } catch (e) {
      setStatus(e.message, 'err');
    } finally {
      sendBtn.disabled = false; sendBtn.textContent = 'Send code';
    }
  });

  verifyBtn.addEventListener('click', async () => {
    verifyBtn.disabled = true; verifyBtn.textContent = 'Verifying…';
    try {
      await post('/api/otp/verify', { phone: phone.value, code: otpInput.value });
      verified = true;
      submitBtn.disabled = false;
      otpHint.textContent = 'Phone verified ✓';
      phone.readOnly = true;
      setStatus('', '');
    } catch (e) {
      setStatus(e.message, 'err');
    } finally {
      verifyBtn.disabled = false; verifyBtn.textContent = 'Verify';
    }
  });

  // Re-verification is required if the number changes.
  phone.addEventListener('input', () => { verified = false; submitBtn.disabled = true; });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!clean($('lf-name').value)) { setStatus('Please enter your name.', 'err'); $('lf-name').focus(); return; }
    if (!verified) { setStatus('Please verify your phone number first.', 'err'); return; }
    const fields = {};
    for (const el of inputs) {
      const v = clean(el.value);
      if (el.required && !v) { setStatus(el.dataset.label + ' is required.', 'err'); el.focus(); return; }
      if (el.type === 'email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { setStatus('Please enter a valid email address.', 'err'); el.focus(); return; }
      fields[el.dataset.f] = v;
    }
    if (!$('lf-consent').checked) { setStatus('Please tick the consent box so we can process your enquiry.', 'err'); $('lf-consent').focus(); return; }

    submitBtn.disabled = true; submitBtn.textContent = 'Submitting…'; setStatus('', '');
    try {
      const d = await post('/api/enquiry', {
        page, name: $('lf-name').value, phone: phone.value, fields,
        message: $('lf-message').value, consent: true,
      });
      form.reset(); otpField.hidden = true; verified = false; phone.readOnly = false;
      setStatus(d.message, 'ok');
      submitBtn.textContent = doneText;
      try { if (window.gtag) window.gtag('event', 'generate_lead', { event_category: page }); } catch (err) {}
    } catch (e) {
      setStatus(e.message, 'err');
      submitBtn.disabled = false; submitBtn.textContent = submitText;
    }
  });
})();
