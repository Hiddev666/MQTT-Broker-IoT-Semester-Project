/**
 * Smart Package Box dashboard.
 *
 * Satu file, bagian bernama jelas:
 *   1. state & helpers
 *   2. API client
 *   3. polling & data loading
 *   4. render (header, cards, OTP, kunci, kalibrasi, tabel)
 *   5. aksi user (form & tombol)
 *
 * Tidak ada dependency front-end; semua nilai dari server di-escape sebelum
 * masuk DOM.
 */

/* ========================= 1. STATE & HELPERS ======================== */

const API_KEY_STORAGE = 'iot.apiKey';
const DEVICE_STORAGE = 'iot.deviceId';
const POLL_MS = 2000;

const state = {
  apiKey: localStorage.getItem(API_KEY_STORAGE) ?? '',
  devices: [],
  selectedDeviceId: localStorage.getItem(DEVICE_STORAGE) ?? '',
  device: null,
  latestSample: null,
  sessions: [],
  accessLogs: [],
  otps: [],
  status: null,
  mqtt: null,
  busy: new Set(),
  refreshing: false,
  toastTimer: null,
  lastOtpCode: '',
  pendingConfirm: null,
};

const els = {
  apiBanner: document.getElementById('api-banner'),
  apiBannerText: document.getElementById('api-banner-text'),
  apiBannerBtn: document.getElementById('api-banner-btn'),
  waBanner: document.getElementById('wa-banner'),
  offlineBanner: document.getElementById('offline-banner'),

  brokerBadge: document.getElementById('broker-badge'),
  whatsappBadge: document.getElementById('whatsapp-badge'),
  deviceSelect: document.getElementById('device-select'),
  settingsBtn: document.getElementById('settings-btn'),

  deviceOnlineBadge: document.getElementById('device-online-badge'),
  weightValue: document.getElementById('weight-value'),
  weightUnit: document.getElementById('weight-unit'),
  weightRaw: document.getElementById('weight-raw'),
  weightUpdated: document.getElementById('weight-updated'),
  doorState: document.getElementById('door-state'),
  doorLock: document.getElementById('door-lock'),
  flowStateBadge: document.getElementById('flow-state-badge'),
  lockState: document.getElementById('lock-state'),
  sessionSummary: document.getElementById('session-summary'),
  lastCommand: document.getElementById('last-command'),

  otpForm: document.getElementById('otp-form'),
  otpCourierName: document.getElementById('otp-courier-name'),
  otpCourierPhone: document.getElementById('otp-courier-phone'),
  otpTtl: document.getElementById('otp-ttl'),
  otpAttempts: document.getElementById('otp-attempts'),
  otpSendWa: document.getElementById('otp-send-wa'),
  otpSubmit: document.getElementById('otp-submit'),
  otpResult: document.getElementById('otp-result'),
  otpCode: document.getElementById('otp-code'),
  otpCodeMeta: document.getElementById('otp-code-meta'),
  otpCopyBtn: document.getElementById('otp-copy-btn'),
  otpCountBadge: document.getElementById('otp-count-badge'),
  otpTableBody: document.getElementById('otp-table-body'),

  lockBtn: document.getElementById('lock-btn'),
  emergencyBtn: document.getElementById('emergency-btn'),
  emergencyDialog: document.getElementById('emergency-dialog'),
  emergencyReason: document.getElementById('emergency-reason'),
  commandStatus: document.getElementById('command-status'),

  calibrationCurrent: document.getElementById('calibration-current'),
  calibrationForm: document.getElementById('calibration-form'),
  calibrationFactor: document.getElementById('calibration-factor'),
  calibrationTwoPoint: document.getElementById('calibration-two-point'),
  calibrationKnown: document.getElementById('calibration-known'),
  calibrationRaw: document.getElementById('calibration-raw'),
  tareBtn: document.getElementById('tare-btn'),

  sessionsTableBody: document.getElementById('sessions-table-body'),
  accessTableBody: document.getElementById('access-table-body'),
  accessSummary: document.getElementById('access-summary'),
  refreshBtn: document.getElementById('refresh-btn'),
  lastUpdate: document.getElementById('last-update'),

  settingsDialog: document.getElementById('settings-dialog'),
  apiKeyInput: document.getElementById('api-key-input'),
  saveKeyBtn: document.getElementById('save-key-btn'),
  clearKeyBtn: document.getElementById('clear-key-btn'),

  confirmDialog: document.getElementById('confirm-dialog'),
  confirmTitle: document.getElementById('confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  confirmOk: document.getElementById('confirm-ok'),

  toast: document.getElementById('toast'),
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function formatNumber(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return number.toLocaleString('id-ID', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatDateTime(isoString) {
  if (!isoString) return '—';
  const timestamp = Date.parse(isoString);
  if (!Number.isFinite(timestamp)) return '—';
  return new Date(timestamp).toLocaleString('id-ID', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function formatRelative(isoString) {
  if (!isoString) return '—';
  const timestamp = Date.parse(isoString);
  if (!Number.isFinite(timestamp)) return '—';

  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 5) return 'baru saja';
  if (seconds < 60) return `${seconds} dtk lalu`;

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} mnt lalu`;

  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} jam lalu`;

  return formatDateTime(isoString);
}

function setText(element, text) {
  if (element) element.textContent = text;
}

function setBadge(element, text, variant = 'muted') {
  if (!element) return;
  element.textContent = text;
  element.className = `badge badge-${variant}`;
}

function setPill(element, text, variant = 'muted') {
  if (!element) return;
  element.textContent = text;
  element.className = `pill pill-${variant}`;
}

function showToast(message, variant = 'ok') {
  clearTimeout(state.toastTimer);
  if (!els.toast) return;

  els.toast.textContent = message;
  els.toast.className = [
    'pointer-events-none fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border px-4 py-3 text-sm shadow-2xl',
    variant === 'error'
      ? 'border-rose-500/50 bg-rose-950/90 text-rose-100'
      : 'border-emerald-500/50 bg-emerald-950/90 text-emerald-100',
  ].join(' ');

  state.toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, 3600);
}

function withBusy(button, promise) {
  if (!button) return promise;
  const key = button.id || 'button';
  if (state.busy.has(key)) return promise;

  state.busy.add(key);
  button.disabled = true;
  return promise.finally(() => {
    state.busy.delete(key);
    button.disabled = false;
  });
}

function deviceLabel(deviceId) {
  return deviceId || 'device';
}

/* ============================ 2. API CLIENT ========================== */

async function api(path, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (options.body !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  if (state.apiKey) headers['x-api-key'] = state.apiKey;

  const response = await fetch(path, { ...options, headers });

  if (response.status === 401) {
    els.apiBanner?.classList.remove('hidden');
    setText(els.apiBannerText, 'API key tidak valid atau belum diisi.');
    throw new Error('API key tidak valid.');
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.message ?? `HTTP ${response.status}`);
    error.payload = data;
    error.status = response.status;
    throw error;
  }
  return data;
}

/* ======================== 3. LOADING & POLLING ======================= */

async function loadAll() {
  if (state.refreshing) return;
  state.refreshing = true;

  const deviceId = state.selectedDeviceId;
  const tasks = [
    api('/api/status'),
    api('/api/mqtt/status'),
    api('/api/box/devices'),
  ];

  if (deviceId) {
    tasks.push(
      api(`/api/box/${encodeURIComponent(deviceId)}`),
      api(`/api/box/${encodeURIComponent(deviceId)}/sessions?limit=20`),
      api(`/api/access-logs?deviceId=${encodeURIComponent(deviceId)}&limit=20`),
      api(`/api/otp?deviceId=${encodeURIComponent(deviceId)}&limit=20`),
      api(`/api/loadcell/latest?deviceId=${encodeURIComponent(deviceId)}`),
    );
  }

  const results = await Promise.allSettled(tasks);
  state.refreshing = false;

  const [statusResult, mqttResult, devicesResult] = results;

  if (statusResult.status === 'fulfilled') state.status = statusResult.value.data ?? null;
  if (mqttResult.status === 'fulfilled') state.mqtt = mqttResult.value.data ?? null;
  if (devicesResult.status === 'fulfilled') {
    state.devices = devicesResult.value.data ?? [];
    ensureSelectedDevice();
  }

  if (deviceId) {
    const [deviceResult, sessionsResult, accessResult, otpResult, sampleResult] =
      results.slice(3);

    state.device = deviceResult?.status === 'fulfilled' ? deviceResult.value.data : null;
    state.sessions =
      sessionsResult?.status === 'fulfilled' ? sessionsResult.value.data ?? [] : [];
    state.accessLogs =
      accessResult?.status === 'fulfilled' ? accessResult.value.data ?? [] : [];
    state.otps = otpResult?.status === 'fulfilled' ? otpResult.value.data ?? [] : [];
    state.latestSample =
      sampleResult?.status === 'fulfilled' ? sampleResult.value.data ?? null : null;
  } else {
    state.device = null;
    state.sessions = [];
    state.accessLogs = [];
    state.otps = [];
    state.latestSample = null;
  }

  renderAll();
}

function ensureSelectedDevice() {
  const ids = state.devices.map((device) => device.deviceId);
  if (state.selectedDeviceId && ids.includes(state.selectedDeviceId)) return;

  // Device tersimpan tidak ada lagi (mis. backend restart): pilih yang pertama.
  state.selectedDeviceId = ids[0] ?? '';
  if (state.selectedDeviceId) localStorage.setItem(DEVICE_STORAGE, state.selectedDeviceId);
  else localStorage.removeItem(DEVICE_STORAGE);
}

function renderDeviceOptions() {
  if (!els.deviceSelect) return;

  if (!state.devices.length) {
    els.deviceSelect.innerHTML = '<option value="">Tidak ada device</option>';
    return;
  }

  els.deviceSelect.innerHTML = state.devices
    .map((device) => {
      const selected = device.deviceId === state.selectedDeviceId ? ' selected' : '';
      const online = device.online ? '●' : '○';
      return `<option value="${escapeHtml(device.deviceId)}"${selected}>${online} ${escapeHtml(device.deviceId)}</option>`;
    })
    .join('');
}

/* ============================== 4. RENDER ============================ */

function renderAll() {
  renderHeader();
  renderDeviceOptions();
  renderCards();
  renderOtp();
  renderLock();
  renderCalibration();
  renderSessions();
  renderAccessLogs();

  setText(els.lastUpdate, `Diperbarui ${new Date().toLocaleTimeString('id-ID')}`);
}

function renderHeader() {
  const mqtt = state.mqtt;
  if (mqtt?.running) {
    setBadge(els.brokerBadge, `Broker ${mqtt.clients ?? 0} client`, 'ok');
  } else if (mqtt?.enabled) {
    setBadge(els.brokerBadge, 'Broker berhenti', 'bad');
  } else {
    setBadge(els.brokerBadge, 'Broker nonaktif', 'muted');
  }

  const wa = state.status?.whatsapp;
  if (!wa) {
    setBadge(els.whatsappBadge, 'WhatsApp —', 'muted');
    els.waBanner?.classList.add('hidden');
  } else if (!wa.enabled) {
    setBadge(els.whatsappBadge, 'WhatsApp nonaktif', 'muted');
    els.waBanner?.classList.add('hidden');
  } else if (wa.connected) {
    setBadge(els.whatsappBadge, 'WhatsApp terhubung', 'ok');
    els.waBanner?.classList.add('hidden');
  } else {
    setBadge(els.whatsappBadge, 'WhatsApp menunggu QR', 'warn');
    els.waBanner?.classList.remove('hidden');
  }

  els.offlineBanner?.classList.toggle('hidden', !state.device || state.device.online);
}

function renderCards() {
  const device = state.device;

  if (!device) {
    setText(els.weightValue, '—');
    setText(els.weightUnit, 'g');
    setText(els.weightRaw, '—');
    setText(els.weightUpdated, '—');
    setBadge(els.deviceOnlineBadge, 'Tidak ada device', 'muted');
    setText(els.doorState, '—');
    setPill(els.doorLock, '—', 'muted');
    setBadge(els.flowStateBadge, '—', 'muted');
    setText(els.lockState, '—');
    setText(els.sessionSummary, 'Tidak ada sesi aktif');
    setText(els.lastCommand, 'Belum ada perintah');
    return;
  }

  const weight = Number(device.weight);
  setText(els.weightValue, Number.isFinite(weight) ? formatNumber(weight, 1) : '—');
  setText(els.weightUnit, device.unit ?? 'g');
  setText(
    els.weightRaw,
    state.latestSample && Number.isFinite(Number(state.latestSample.raw))
      ? formatNumber(state.latestSample.raw, 0)
      : '—',
  );
  setText(els.weightUpdated, formatRelative(device.lastSeenAt));

  setBadge(
    els.deviceOnlineBadge,
    device.online ? 'Online' : 'Offline',
    device.online ? 'ok' : 'bad',
  );

  const doorClosed = device.door === 'closed';
  const doorOpen = device.door === 'open';
  setText(
    els.doorState,
    doorClosed ? 'Tertutup' : doorOpen ? 'Terbuka' : 'Tidak diketahui',
  );
  els.doorState.className = `mt-3 text-2xl font-bold ${
    doorClosed ? 'text-emerald-300' : doorOpen ? 'text-rose-300' : 'text-slate-300'
  }`;

  const unlocked = device.lock === 'unlocked';
  const locked = device.lock === 'locked';
  setPill(
    els.doorLock,
    unlocked ? 'Terbuka' : locked ? 'Terkunci' : 'Tidak diketahui',
    unlocked ? 'warn' : locked ? 'ok' : 'muted',
  );

  const flowState = device.state ?? 'IDLE';
  const flowVariant =
    flowState === 'IDLE'
      ? 'ok'
      : flowState === 'WAIT_PACKAGE' || flowState === 'LOCKING'
        ? 'warn'
        : flowState === 'VERIFYING' || flowState === 'UNLOCKING'
          ? 'muted'
          : 'bad';
  setBadge(els.flowStateBadge, flowState, flowVariant);

  setText(
    els.lockState,
    unlocked ? 'Solenoid terbuka' : locked ? 'Solenoid terkunci' : 'Status tidak diketahui',
  );
  els.lockState.className = `mt-3 text-2xl font-bold ${
    unlocked ? 'text-amber-300' : locked ? 'text-emerald-300' : 'text-slate-300'
  }`;

  if (device.sessionId) {
    const session = state.sessions.find((item) => item.id === device.sessionId);
    setText(
      els.sessionSummary,
      session
        ? `Sesi aktif · ${session.courierName ?? 'kurir'} · ${formatRelative(session.openedAt)}`
        : `Sesi aktif · ${device.sessionId.slice(0, 8)}`,
    );
  } else {
    setText(els.sessionSummary, 'Tidak ada sesi aktif');
  }

  const ack = device.lastCommandAck;
  if (ack?.command) {
    const ok = ack.success === true;
    setText(
      els.lastCommand,
      `Perintah ${ack.command} · ${ok ? 'berhasil' : 'gagal'} · ${formatRelative(ack.receivedAt)}`,
    );
    els.lastCommand.className = `mt-3 text-xs ${ok ? 'text-emerald-400' : 'text-rose-400'}`;
  } else {
    setText(els.lastCommand, 'Belum ada perintah');
    els.lastCommand.className = 'mt-3 text-xs text-slate-500';
  }
}

function otpStatusVariant(status) {
  switch (status) {
    case 'active':
      return 'ok';
    case 'used':
      return 'muted';
    case 'expired':
      return 'warn';
    case 'revoked':
      return 'bad';
    default:
      return 'muted';
  }
}

function renderOtp() {
  const activeCount = state.otps.filter((otp) => otp.status === 'active').length;
  setBadge(
    els.otpCountBadge,
    `${activeCount} aktif`,
    activeCount > 0 ? 'ok' : 'muted',
  );

  if (!state.otps.length) {
    els.otpTableBody.innerHTML =
      '<tr><td class="empty" colspan="6">Belum ada OTP untuk device ini.</td></tr>';
    return;
  }

  els.otpTableBody.innerHTML = state.otps
    .map((otp) => {
      const statusVariant = otpStatusVariant(otp.status);
      const canRevoke = otp.status === 'active';
      const wa = otp.whatsapp?.status;
      const courier = otp.courierName
        ? `${escapeHtml(otp.courierName)}${
            otp.courierPhone
              ? `<span class="block text-xs text-slate-500">${escapeHtml(otp.courierPhone)}</span>`
              : ''
          }`
        : '<span class="text-slate-500">—</span>';

      return `<tr>
        <td class="mono font-semibold text-slate-100">${escapeHtml(otp.codeMasked ?? '••••••')}</td>
        <td>${courier}</td>
        <td class="text-xs">${escapeHtml(formatDateTime(otp.expiresAt))}</td>
        <td class="text-xs">${escapeHtml(otp.attempts ?? 0)}/${escapeHtml(otp.maxAttempts ?? 0)}${
          wa === 'failed'
            ? '<span class="block text-xs text-rose-400">WA gagal</span>'
            : wa === 'sent'
              ? '<span class="block text-xs text-emerald-400">WA terkirim</span>'
              : ''
        }</td>
        <td><span class="pill pill-${statusVariant}">${escapeHtml(otp.status)}</span></td>
        <td class="text-right">${
          canRevoke
            ? `<button class="btn btn-ghost btn-sm" type="button" data-action="revoke-otp" data-id="${escapeHtml(otp.id)}">Cabut</button>`
            : '<span class="text-xs text-slate-600">—</span>'
        }</td>
      </tr>`;
    })
    .join('');
}

function renderLock() {
  const device = state.device;
  if (!device) {
    els.lockBtn.disabled = true;
    els.emergencyBtn.disabled = true;
    setText(els.commandStatus, 'Belum ada device terpilih.');
    return;
  }

  els.lockBtn.disabled = false;
  els.emergencyBtn.disabled = false;

  const ack = device.lastCommandAck;
  if (!ack?.command) {
    setText(els.commandStatus, 'Belum ada perintah.');
    return;
  }

  const ok = ack.success === true;
  els.commandStatus.className = `mt-3 rounded-lg border px-3 py-2 text-xs ${
    ok
      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
      : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
  }`;

  const lines = [
    `${ack.command} · ${ok ? 'OK' : 'GAGAL'}`,
    `${formatRelative(ack.receivedAt)}${ack.source ? ` · ${ack.source}` : ''}`,
  ];
  if (ack.error) lines.push(String(ack.error));
  if (Number.isFinite(Number(ack.factor))) lines.push(`factor ${ack.factor}`);
  setText(els.commandStatus, lines.join(' — '));
}

function renderCalibration() {
  const factor = state.device?.calibrationFactor;
  setText(els.calibrationCurrent, Number.isFinite(Number(factor)) ? formatNumber(factor, 4) : '—');
}

function sessionStatusVariant(status) {
  switch (status) {
    case 'completed':
      return 'ok';
    case 'awaiting_package':
    case 'ready_to_lock':
      return 'warn';
    case 'cancelled':
      return 'bad';
    case 'timeout':
      return 'warn';
    default:
      return 'muted';
  }
}

function renderSessions() {
  if (!state.sessions.length) {
    els.sessionsTableBody.innerHTML =
      '<tr><td class="empty" colspan="6">Belum ada sesi paket.</td></tr>';
    return;
  }

  els.sessionsTableBody.innerHTML = state.sessions
    .map((session) => {
      const notification = session.notification ?? {};
      const notifVariant =
        notification.status === 'sent'
          ? 'ok'
          : notification.status === 'failed'
            ? 'bad'
            : 'warn';
      const canResend = notification.status !== 'sent';
      const weight = Number.isFinite(Number(session.packageWeight))
        ? `${formatNumber(session.packageWeight, 1)} g`
        : '<span class="text-slate-500">—</span>';

      return `<tr>
        <td class="text-xs">
          ${escapeHtml(formatDateTime(session.openedAt))}
          <span class="block text-xs text-slate-500">${escapeHtml(formatRelative(session.openedAt))}</span>
        </td>
        <td>
          ${escapeHtml(session.courierName ?? '—')}
          ${
            session.courierPhone
              ? `<span class="block text-xs text-slate-500">${escapeHtml(session.courierPhone)}</span>`
              : ''
          }
        </td>
        <td class="mono">${weight}</td>
        <td><span class="pill pill-${sessionStatusVariant(session.status)}">${escapeHtml(session.status)}</span></td>
        <td>
          <span class="pill pill-${notifVariant}">${escapeHtml(notification.status ?? '—')}</span>
          ${
            notification.error
              ? `<span class="block text-xs text-rose-400">${escapeHtml(notification.error)}</span>`
              : ''
          }
        </td>
        <td class="text-right">${
          canResend
            ? `<button class="btn btn-ghost btn-sm" type="button" data-action="resend-notification" data-id="${escapeHtml(session.id)}">Kirim ulang</button>`
            : '<span class="text-xs text-slate-600">—</span>'
        }</td>
      </tr>`;
    })
    .join('');
}

function renderAccessLogs() {
  const granted = state.accessLogs.filter((log) => log.result === 'granted').length;
  const denied = state.accessLogs.length - granted;
  setBadge(els.accessSummary, `${granted} granted · ${denied} denied`, denied > 0 ? 'warn' : 'ok');

  if (!state.accessLogs.length) {
    els.accessTableBody.innerHTML =
      '<tr><td class="empty" colspan="6">Belum ada log akses.</td></tr>';
    return;
  }

  els.accessTableBody.innerHTML = state.accessLogs
    .map((log) => {
      const grantedRow = log.result === 'granted';
      return `<tr>
        <td class="text-xs">
          ${escapeHtml(formatDateTime(log.at))}
          <span class="block text-xs text-slate-500">${escapeHtml(formatRelative(log.at))}</span>
        </td>
        <td class="mono text-xs">${escapeHtml(log.deviceId)}</td>
        <td><span class="pill pill-${grantedRow ? 'ok' : 'bad'}">${escapeHtml(log.result)}</span></td>
        <td class="text-xs">${escapeHtml(log.reason ?? '—')}</td>
        <td class="mono text-xs">${escapeHtml(log.codeMasked ?? '—')}</td>
        <td class="text-xs">${escapeHtml(log.clientId ?? log.courierName ?? '—')}</td>
      </tr>`;
    })
    .join('');
}

/* =========================== 5. USER ACTIONS ========================= */

async function createOtp() {
  const deviceId = state.selectedDeviceId;
  if (!deviceId) {
    showToast('Pilih device terlebih dahulu.', 'error');
    return;
  }

  const ttlSeconds = Number(els.otpTtl.value);
  const maxAttempts = Number(els.otpAttempts.value);

  try {
    const response = await api('/api/otp', {
      method: 'POST',
      body: JSON.stringify({
        deviceId,
        ttlSeconds: Number.isFinite(ttlSeconds) ? ttlSeconds : undefined,
        maxAttempts: Number.isFinite(maxAttempts) ? maxAttempts : undefined,
        courierName: els.otpCourierName.value.trim() || undefined,
        courierPhone: els.otpCourierPhone.value.trim() || undefined,
        sendWhatsApp: els.otpSendWa.checked,
      }),
    });

    const created = response.data;
    state.lastOtpCode = created.code ?? '';
    els.otpCode.textContent = created.code ?? '------';
    setText(
      els.otpCodeMeta,
      `${created.deviceId} · kedaluwarsa ${formatDateTime(created.expiresAt)}${
        created.whatsapp?.status ? ` · WhatsApp ${created.whatsapp.status}` : ''
      }`,
    );
    els.otpResult.classList.remove('hidden');

    if (created.whatsapp?.status === 'failed') {
      showToast('OTP dibuat, tetapi WhatsApp gagal dikirim.', 'error');
    } else {
      showToast('OTP berhasil dibuat.');
    }

    els.otpCourierName.value = '';
    els.otpCourierPhone.value = '';
    els.otpSendWa.checked = false;

    await loadAll();
  } catch (error) {
    showToast(error.message ?? 'Gagal membuat OTP.', 'error');
  }
}

async function revokeOtp(id) {
  try {
    await api(`/api/otp/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
    showToast('OTP dicabut.');
    await loadAll();
  } catch (error) {
    showToast(error.message ?? 'Gagal mencabut OTP.', 'error');
  }
}

async function sendBoxCommand(path, payload, successMessage) {
  const deviceId = state.selectedDeviceId;
  if (!deviceId) {
    showToast('Pilih device terlebih dahulu.', 'error');
    return;
  }

  try {
    const response = await api(`/api/box/${encodeURIComponent(deviceId)}${path}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    showToast(response.message ?? successMessage);
    await loadAll();
  } catch (error) {
    showToast(error.message ?? 'Perintah gagal dikirim.', 'error');
  }
}

function lockDevice() {
  return withBusy(els.lockBtn, sendBoxCommand('/lock', {}, 'Perintah kunci dikirim.'));
}

function tareDevice() {
  return withBusy(
    els.tareBtn,
    sendBoxCommand('/tare', {}, 'Perintah tare dikirim.'),
  );
}

function openEmergencyDialog() {
  if (!state.selectedDeviceId) {
    showToast('Pilih device terlebih dahulu.', 'error');
    return;
  }
  els.emergencyReason.value = 'EMERGENCY_UNLOCK';
  els.emergencyDialog.returnValue = '';
  els.emergencyDialog.showModal();
}

function emergencyUnlock(reason) {
  return sendBoxCommand(
    '/unlock',
    { reason: reason || 'EMERGENCY_UNLOCK' },
    'Perintah buka darurat dikirim.',
  );
}

async function applyCalibrationFactor(factor) {
  const value = Number(factor);
  if (!Number.isFinite(value) || value <= 0) {
    showToast('Faktor kalibrasi harus angka > 0.', 'error');
    return;
  }
  await sendBoxCommand(
    '/calibrate',
    { factor: value },
    'Faktor kalibrasi dikirim.',
  );
}

async function applyTwoPointCalibration(knownWeight, raw) {
  const known = Number(knownWeight);
  const rawValue = Number(raw);
  if (!Number.isFinite(known) || known <= 0 || !Number.isFinite(rawValue)) {
    showToast('Isi berat (>0) dan raw ADC dengan benar.', 'error');
    return;
  }
  await sendBoxCommand(
    '/calibrate',
    { knownWeight: known, raw: rawValue },
    'Kalibrasi dua titik dikirim.',
  );
}

async function resendNotification(sessionId) {
  try {
    const response = await api(
      `/api/notifications/${encodeURIComponent(sessionId)}/resend`,
      { method: 'POST' },
    );
    showToast(response.message ?? 'Notifikasi diproses.');
    await loadAll();
  } catch (error) {
    showToast(error.message ?? 'Gagal mengirim ulang notifikasi.', 'error');
  }
}

function askConfirm({ title, message, confirmLabel = 'Lanjutkan' }, action) {
  state.pendingConfirm = action;
  setText(els.confirmTitle, title);
  setText(els.confirmMessage, message);
  setText(els.confirmOk, confirmLabel);
  els.confirmDialog.returnValue = '';
  els.confirmDialog.showModal();
}

function saveApiKey() {
  const value = els.apiKeyInput.value.trim();
  state.apiKey = value;

  if (value) localStorage.setItem(API_KEY_STORAGE, value);
  else localStorage.removeItem(API_KEY_STORAGE);

  els.apiBanner?.classList.add('hidden');
  showToast(value ? 'API key disimpan.' : 'API key dihapus.');
  loadAll();
}

/* ============================ EVENT WIRING =========================== */

els.settingsBtn?.addEventListener('click', () => {
  els.apiKeyInput.value = state.apiKey;
  els.settingsDialog.returnValue = '';
  els.settingsDialog.showModal();
});

els.settingsDialog?.addEventListener('close', () => {
  if (els.settingsDialog.returnValue === 'save') saveApiKey();
});

els.clearKeyBtn?.addEventListener('click', () => {
  els.apiKeyInput.value = '';
  saveApiKey();
  els.settingsDialog.close('cancel');
});

els.apiBannerBtn?.addEventListener('click', () => {
  els.apiKeyInput.value = state.apiKey;
  els.settingsDialog.returnValue = '';
  els.settingsDialog.showModal();
});

els.deviceSelect?.addEventListener('change', () => {
  state.selectedDeviceId = els.deviceSelect.value;
  if (state.selectedDeviceId) {
    localStorage.setItem(DEVICE_STORAGE, state.selectedDeviceId);
  } else {
    localStorage.removeItem(DEVICE_STORAGE);
  }
  state.device = null;
  state.sessions = [];
  state.accessLogs = [];
  state.otps = [];
  state.latestSample = null;
  loadAll();
});

els.otpForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  withBusy(els.otpSubmit, createOtp());
});

els.otpCopyBtn?.addEventListener('click', async () => {
  if (!state.lastOtpCode) return;
  try {
    await navigator.clipboard.writeText(state.lastOtpCode);
    showToast('Kode OTP disalin.');
  } catch {
    showToast('Browser menolak akses clipboard.', 'error');
  }
});

els.lockBtn?.addEventListener('click', lockDevice);

els.emergencyBtn?.addEventListener('click', openEmergencyDialog);

els.emergencyDialog?.addEventListener('close', () => {
  if (els.emergencyDialog.returnValue !== 'confirm') return;
  withBusy(els.emergencyBtn, emergencyUnlock(els.emergencyReason.value.trim()));
});

els.calibrationForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  applyCalibrationFactor(els.calibrationFactor.value);
});

els.calibrationTwoPoint?.addEventListener('submit', (event) => {
  event.preventDefault();
  applyTwoPointCalibration(els.calibrationKnown.value, els.calibrationRaw.value);
});

els.tareBtn?.addEventListener('click', () => {
  if (!state.selectedDeviceId) {
    showToast('Pilih device terlebih dahulu.', 'error');
    return;
  }
  askConfirm(
    {
      title: 'Tare timbangan',
      message: 'Pastikan timbangan kosong sebelum tare. Lanjutkan?',
      confirmLabel: 'Tare sekarang',
    },
    tareDevice,
  );
});

els.confirmDialog?.addEventListener('close', () => {
  const action = state.pendingConfirm;
  state.pendingConfirm = null;
  if (els.confirmDialog.returnValue === 'confirm' && action) action();
});

els.refreshBtn?.addEventListener('click', () => {
  loadAll().then(() => showToast('Data dimuat ulang.'));
});

els.otpTableBody?.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action="revoke-otp"]');
  if (!button) return;
  const id = button.dataset.id;
  askConfirm(
    {
      title: 'Cabut OTP',
      message: 'Kode ini tidak bisa dipakai lagi. Lanjutkan?',
      confirmLabel: 'Cabut kode',
    },
    () => withBusy(button, revokeOtp(id)),
  );
});

els.sessionsTableBody?.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action="resend-notification"]');
  if (!button) return;
  withBusy(button, resendNotification(button.dataset.id));
});

/* ============================== BOOTSTRAP =========================== */

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) loadAll();
});

loadAll();
setInterval(() => {
  if (!document.hidden) loadAll();
}, POLL_MS);
