// Gmail login, Firebase (Firestore) cloud sync, Google Drive auto backup
// and the PWA install button. Loaded as a module after the main app script,
// so window.getAttendanceState() and the 'attendance-*' events already exist.

const FIREBASE_VERSION = '13.5.1';
const FIREBASE_CDN = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_FILE_NAME = 'Kgshankar_Attendance_AutoBackup.json';

const LS_DEVICE_ID = 'vp_cloud_device_id';
const LS_DRIVE_ENABLED = 'vp_drive_auto_backup_enabled';
const LS_DRIVE_FILE_ID = 'vp_drive_auto_backup_file_id';
const LS_DRIVE_LAST = 'vp_drive_auto_backup_last';
const SS_DRIVE_TOKEN = 'vp_drive_access_token';
const SS_DRIVE_REDIRECT = 'vp_drive_redirect_pending';

const CLOUD_PUSH_DELAY_MS = 1500;
const DRIVE_BACKUP_DELAY_MS = 20000;
const FIRESTORE_SAFE_BYTES = 900 * 1024;

const $ = (id) => document.getElementById(id);
const clone = (value) => JSON.parse(JSON.stringify(value));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const timeNow = () => new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const { isValidAttendanceState } = globalThis.AttendanceAppState;

function getDeviceId() {
  let id = localStorage.getItem(LS_DEVICE_ID);
  if (!id) {
    id = (crypto.randomUUID && crypto.randomUUID()) || `d_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(LS_DEVICE_ID, id);
  }
  return id;
}
const deviceId = getDeviceId();

function setStatus(id, text, tone = '') {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
}

function describeError(err) {
  const code = err?.code || '';
  const host = location.hostname;
  switch (code) {
    case 'auth/unauthorized-domain':
      return `यह वेबसाइट (${host}) Firebase में जुड़ी नहीं है। Firebase Console → Authentication → Settings → Authorized domains में "${host}" जोड़ें।`;
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'लॉगिन विंडो बंद कर दी गई। फिर से कोशिश करें।';
    case 'auth/network-request-failed':
      return 'इंटरनेट कनेक्शन नहीं है। नेटवर्क जाँचकर फिर कोशिश करें।';
    case 'auth/user-mismatch':
      return 'दूसरा Gmail चुना गया। जिस Gmail से लॉगिन हैं वही चुनें, या पहले लॉग आउट करें।';
    case 'auth/operation-not-allowed':
      return 'Firebase Console → Authentication → Sign-in method में Google चालू करें।';
    case 'permission-denied':
      return 'Firestore ने अनुमति नहीं दी। Firestore Rules में users/{uid} वाला नियम जोड़ें।';
    case 'unavailable':
      return 'Cloud अभी उपलब्ध नहीं है (शायद ऑफ़लाइन)। इंटरनेट आते ही sync होगा।';
    default:
      return err?.message || 'अज्ञात त्रुटि';
  }
}

/* ======================= FIREBASE SETUP ======================= */
let fb = null;          // loaded Firebase modules
let auth = null;
let db = null;
let currentUser = null;

async function loadFirebase() {
  const config = window.firebaseConfig;
  if (!config || !config.apiKey || !config.projectId) {
    throw Object.assign(new Error('firebase-config.js में Firebase सेटिंग नहीं मिली।'), { code: 'config-missing' });
  }
  const [appMod, authMod, storeMod] = await Promise.all([
    import(`${FIREBASE_CDN}/firebase-app.js`),
    import(`${FIREBASE_CDN}/firebase-auth.js`),
    import(`${FIREBASE_CDN}/firebase-firestore.js`)
  ]);
  const app = appMod.initializeApp(config);
  fb = { ...authMod, ...storeMod };
  auth = authMod.getAuth(app);
  auth.languageCode = 'hi';
  db = storeMod.getFirestore(app);
}

function googleProvider({ withDrive = false } = {}) {
  const provider = new fb.GoogleAuthProvider();
  if (withDrive) provider.addScope(DRIVE_SCOPE);
  const params = { prompt: 'select_account' };
  if (currentUser?.email) {
    params.login_hint = currentUser.email;
    delete params.prompt;
  }
  provider.setCustomParameters(params);
  return provider;
}

// Opens the Google popup. Falls back to a full-page redirect where popups
// are not possible (some installed-app / in-app browsers).
async function googlePopup(provider, { withDrive = false } = {}) {
  try {
    if (currentUser) return await fb.reauthenticateWithPopup(currentUser, provider);
    return await fb.signInWithPopup(auth, provider);
  } catch (err) {
    if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
      if (withDrive) sessionStorage.setItem(SS_DRIVE_REDIRECT, '1');
      await fb.signInWithRedirect(auth, provider);
      return null;
    }
    throw err;
  }
}

/* ======================= CLOUD SYNC (FIRESTORE) ======================= */
let cloudReady = false;       // initial reconcile finished for the signed-in user
let unsubscribeSnapshot = null;
let pushTimer = null;
let pushInFlight = false;
let pushQueued = false;
let lastCloudJson = null;

function cloudDocRef(uid) {
  return fb.doc(db, 'users', uid, 'attendance', 'current');
}

function hasRealData(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.rate || record.otRate || record.workerSign) return true;
  return Array.isArray(record.rows) && record.rows.some((r) => r && (r.st || r.at || r.upad || r.sign));
}

function isBlankState(state) {
  if (!state) return true;
  const company = state.company || {};
  if (company.name || company.addr || company.authSign) return false;
  if ((state.workers || []).some((w) => w.name || w.card || w.address)) return false;
  return !Object.values(state.records || {}).some(hasRealData);
}

function applyStateLocally(state) {
  window.dispatchEvent(new CustomEvent('attendance-cloud-restore', { detail: clone(state) }));
}

function updateAccountUi() {
  const inBtn = $('cloudSignInBtn');
  const outBtn = $('cloudSignOutBtn');
  if (inBtn) inBtn.hidden = !!currentUser;
  if (outBtn) outBtn.hidden = !currentUser;
}

async function pushToCloud() {
  if (!currentUser || !cloudReady) return;
  if (pushInFlight) { pushQueued = true; return; }
  const state = window.getAttendanceState();
  const json = JSON.stringify(state);
  if (json === lastCloudJson) return;
  if (json.length > FIRESTORE_SAFE_BYTES) {
    setStatus('cloudAccountStatus', `⚠️ डेटा बहुत बड़ा है (${Math.round(json.length / 1024)} KB), Cloud sync रुका। Drive Backup इस्तेमाल करें।`, 'warn');
    return;
  }
  pushInFlight = true;
  try {
    await fb.setDoc(cloudDocRef(currentUser.uid), {
      data: json,
      deviceId,
      updatedAt: fb.serverTimestamp(),
      schema: 1
    });
    lastCloudJson = json;
    setStatus('cloudAccountStatus', `✓ ${currentUser.email} — Cloud sync हो गया (${timeNow()})`, 'ok');
  } catch (err) {
    console.error('Cloud sync failed', err);
    setStatus('cloudAccountStatus', `⚠️ Cloud sync नहीं हुआ: ${describeError(err)}`, 'error');
  } finally {
    pushInFlight = false;
    if (pushQueued) { pushQueued = false; schedulePush(); }
  }
}

function schedulePush() {
  if (!currentUser || !cloudReady) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushToCloud, CLOUD_PUSH_DELAY_MS);
}

function parseCloudSnapshot(snap) {
  if (!snap.exists()) return null;
  try {
    const parsed = JSON.parse(snap.data().data || 'null');
    return isValidAttendanceState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/* ---- conflict resolution between this device and the cloud copy ---- */
function workerLabel(state, workerId) {
  const w = (state.workers || []).find((x) => x.id === workerId);
  return (w && (w.name || w.card)) || workerId;
}

function recordSummary(record) {
  if (!record) return 'कोई डेटा नहीं';
  const rows = record.rows || [];
  const p = rows.filter((r) => r.st === 'P').length;
  const a = rows.filter((r) => r.st === 'A').length;
  const filled = rows.filter((r) => r && (r.st || r.at || r.upad || r.sign)).length;
  return `भरी तारीखें: ${filled}, P: ${p}, A: ${a}, Rate: ₹${record.rate || 0}`;
}

function buildConflicts(local, remote) {
  const conflicts = [];
  if (!same(local.company, remote.company)) {
    conflicts.push({
      key: 'company', title: '🏢 कंपनी की जानकारी',
      local: (local.company?.name || '(खाली)'), remote: (remote.company?.name || '(खाली)')
    });
  }
  if (!same(local.workers, remote.workers)) {
    const names = (s) => (s.workers || []).map((w) => w.name || w.id).join(', ') || '(खाली)';
    conflicts.push({ key: 'workers', title: '👷 वर्कर लिस्ट', local: names(local), remote: names(remote) });
  }
  const keys = new Set([...Object.keys(local.records || {}), ...Object.keys(remote.records || {})]);
  for (const key of keys) {
    const l = local.records?.[key];
    const r = remote.records?.[key];
    if (!hasRealData(l) || !hasRealData(r) || same(l, r)) continue;
    const sep = key.lastIndexOf('_');
    const workerId = key.slice(0, sep);
    const month = key.slice(sep + 1);
    conflicts.push({
      key: `record:${key}`,
      title: `📅 ${workerLabel(local, workerId)} — ${month}`,
      local: recordSummary(l), remote: recordSummary(r)
    });
  }
  return conflicts;
}

function mergeStates(local, remote, choices) {
  const merged = clone(local);
  if (choices.company === 'remote') merged.company = clone(remote.company);
  if (choices.workers === 'remote') merged.workers = clone(remote.workers);
  merged.records = merged.records || {};
  for (const [key, r] of Object.entries(remote.records || {})) {
    const l = local.records?.[key];
    if (!hasRealData(l) && hasRealData(r)) merged.records[key] = clone(r);
    else if (choices[`record:${key}`] === 'remote') merged.records[key] = clone(r);
  }
  // Keep worker list consistent: add workers that only exist in the cloud copy
  // if their records were brought over.
  const ids = new Set(merged.workers.map((w) => w.id));
  for (const key of Object.keys(merged.records)) {
    const workerId = key.slice(0, key.lastIndexOf('_'));
    if (!ids.has(workerId)) {
      const w = (remote.workers || []).find((x) => x.id === workerId);
      if (w) { merged.workers.push(clone(w)); ids.add(workerId); }
    }
  }
  if (!ids.has(merged.selectedWorkerId)) merged.selectedWorkerId = merged.workers[0]?.id;
  return merged;
}

function askConflictChoices(conflicts) {
  const dialog = $('cloudConflictDialog');
  const list = $('cloudConflictList');
  const applyBtn = $('cloudConflictApplyBtn');
  if (!dialog || typeof dialog.showModal !== 'function') {
    const useCloud = confirm('इस डिवाइस और Cloud के डेटा में अंतर है।\nOK = Cloud वाला डेटा रखें\nCancel = इस डिवाइस वाला डेटा रखें');
    return Promise.resolve(Object.fromEntries(conflicts.map((c) => [c.key, useCloud ? 'remote' : 'local'])));
  }
  $('cloudConflictCount').textContent = `${conflicts.length} जगह इस डिवाइस और Cloud के डेटा में अंतर है। हर एक के लिए चुनें कौन सा डेटा रखना है।`;
  list.replaceChildren();
  conflicts.forEach((c, i) => {
    const item = document.createElement('div');
    item.className = 'cloud-conflict-item';
    const title = document.createElement('strong');
    title.textContent = c.title;
    item.appendChild(title);
    for (const [value, label, detail] of [['local', '📱 इस डिवाइस वाला', c.local], ['remote', '☁️ Cloud वाला', c.remote]]) {
      const option = document.createElement('label');
      option.className = 'cloud-conflict-option';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = `conflict_${i}`;
      input.value = value;
      input.checked = value === 'local';
      const text = document.createElement('span');
      text.textContent = `${label}: ${detail}`;
      option.append(input, text);
      item.appendChild(option);
    }
    list.appendChild(item);
  });

  return new Promise((resolve) => {
    const finish = () => {
      const choices = {};
      conflicts.forEach((c, i) => {
        const checked = list.querySelector(`input[name="conflict_${i}"]:checked`);
        choices[c.key] = checked ? checked.value : 'local';
      });
      applyBtn.removeEventListener('click', onApply);
      dialog.removeEventListener('cancel', onCancel);
      dialog.close();
      resolve(choices);
    };
    const onApply = () => finish();
    const onCancel = (e) => e.preventDefault(); // a choice is required
    applyBtn.addEventListener('click', onApply);
    dialog.addEventListener('cancel', onCancel);
    dialog.showModal();
  });
}

async function reconcileWithCloud(user) {
  setStatus('cloudAccountStatus', `🔄 ${user.email} — Cloud से डेटा मिला रहे हैं…`, 'busy');
  const ref = cloudDocRef(user.uid);
  const snap = await fb.getDoc(ref);
  if (currentUser?.uid !== user.uid) return;
  const remote = parseCloudSnapshot(snap);
  const local = window.getAttendanceState();

  if (remote && !same(local, remote)) {
    if (isBlankState(local)) {
      applyStateLocally(remote);
    } else if (!isBlankState(remote)) {
      const conflicts = buildConflicts(local, remote);
      const choices = conflicts.length ? await askConflictChoices(conflicts) : {};
      applyStateLocally(mergeStates(local, remote, choices));
    }
  }
  if (remote) lastCloudJson = snap.data().data;
  cloudReady = true;
  await pushToCloud();
  if (lastCloudJson === JSON.stringify(window.getAttendanceState())) {
    setStatus('cloudAccountStatus', `✓ ${user.email} — Cloud sync चालू है (${timeNow()})`, 'ok');
  }

  // Live updates from the user's other devices.
  unsubscribeSnapshot = fb.onSnapshot(ref, (live) => {
    if (live.metadata.hasPendingWrites || !live.exists()) return;
    const data = live.data();
    if (data.deviceId === deviceId || data.data === lastCloudJson) return;
    const incoming = parseCloudSnapshot(live);
    if (!incoming) return;
    lastCloudJson = data.data;
    if (pushTimer || pushInFlight) return; // our newer local edit will be pushed next
    applyStateLocally(incoming);
    setStatus('cloudAccountStatus', `✓ ${currentUser.email} — दूसरे डिवाइस से अपडेट मिला (${timeNow()})`, 'ok');
  }, (err) => {
    console.error('Cloud listener failed', err);
    setStatus('cloudAccountStatus', `⚠️ Live sync रुका: ${describeError(err)}`, 'error');
  });
}

function stopCloud() {
  cloudReady = false;
  clearTimeout(pushTimer);
  pushTimer = null;
  lastCloudJson = null;
  if (unsubscribeSnapshot) { unsubscribeSnapshot(); unsubscribeSnapshot = null; }
}

async function signIn() {
  if (!auth) {
    setStatus('cloudAccountStatus', '⚠️ Firebase लोड नहीं हुआ। इंटरनेट जाँचकर पेज रीफ़्रेश करें।', 'error');
    return;
  }
  const btn = $('cloudSignInBtn');
  if (btn) btn.disabled = true;
  try {
    setStatus('cloudAccountStatus', '🔐 Gmail लॉगिन खुल रहा है…', 'busy');
    await googlePopup(googleProvider());
  } catch (err) {
    console.error('Sign-in failed', err);
    setStatus('cloudAccountStatus', `⚠️ लॉगिन नहीं हुआ: ${describeError(err)}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function signOut() {
  if (!auth) return;
  if (!confirm('क्या आप लॉग आउट करना चाहते हैं? इस डिवाइस का डेटा यहीं रहेगा।')) return;
  await pushToCloud().catch(() => {});
  stopCloud();
  forgetDriveToken();
  await fb.signOut(auth);
}

/* ======================= GOOGLE DRIVE AUTO BACKUP ======================= */
let driveTimer = null;
let driveBusy = false;
let drivePending = false;

const driveEnabled = () => localStorage.getItem(LS_DRIVE_ENABLED) === '1';

function readDriveToken() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(SS_DRIVE_TOKEN) || 'null');
    if (saved && saved.token && saved.exp > Date.now() + 60000) return saved.token;
  } catch { /* ignore */ }
  return null;
}

// Google access tokens last about an hour and Firebase does not refresh them,
// so the token is kept for this app session only and re-requested when it expires.
function rememberDriveToken(result) {
  const credential = fb.GoogleAuthProvider.credentialFromResult(result);
  if (!credential?.accessToken) return false;
  sessionStorage.setItem(SS_DRIVE_TOKEN, JSON.stringify({
    token: credential.accessToken,
    exp: Date.now() + 55 * 60 * 1000,
    uid: result.user?.uid || null
  }));
  return true;
}

function forgetDriveToken() {
  sessionStorage.removeItem(SS_DRIVE_TOKEN);
}

function updateDriveUi(message, tone) {
  const btn = $('driveAutoSyncBtn');
  const offBtn = $('driveAutoSyncOffBtn');
  const enabled = driveEnabled();
  const token = readDriveToken();
  if (btn) {
    btn.textContent = !enabled
      ? '☁️ Google Drive Auto Backup चालू करें'
      : token ? '☁️ अभी Drive पर Backup करें' : '🔄 Google Drive फिर से जोड़ें';
  }
  if (offBtn) offBtn.hidden = !enabled;
  if (message) { setStatus('driveAutoSyncStatus', message, tone); return; }
  const last = localStorage.getItem(LS_DRIVE_LAST);
  const lastText = last ? ` आख़िरी backup: ${new Date(Number(last)).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' })}` : '';
  if (!enabled) {
    setStatus('driveAutoSyncStatus', `Google Drive Auto Backup बंद है।${lastText}`, '');
  } else if (!token) {
    setStatus('driveAutoSyncStatus', `⚠️ Drive कनेक्शन की अवधि खत्म हो गई (Google हर 1 घंटे में दोबारा अनुमति माँगता है)। ऊपर का बटन दबाकर फिर जोड़ें।${lastText}`, 'warn');
  } else {
    setStatus('driveAutoSyncStatus', `✓ Auto Backup चालू — हर बदलाव के बाद Drive में "${DRIVE_FILE_NAME}" अपडेट होती है।${lastText}`, 'ok');
  }
}

async function driveFetch(url, options, token) {
  const res = await fetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.error?.message || ''; } catch { /* ignore */ }
    throw Object.assign(new Error(detail || `Drive error ${res.status}`), { status: res.status, detail });
  }
  return res.json();
}

async function findBackupFile(token) {
  const q = encodeURIComponent(`name='${DRIVE_FILE_NAME}' and trashed=false`);
  const data = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&orderBy=modifiedTime desc&pageSize=1&fields=files(id)`, {}, token);
  return data.files?.[0]?.id || null;
}

async function uploadBackup(token, body) {
  let fileId = localStorage.getItem(LS_DRIVE_FILE_ID) || await findBackupFile(token);
  if (fileId) {
    try {
      await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body
      }, token);
      localStorage.setItem(LS_DRIVE_FILE_ID, fileId);
      return;
    } catch (err) {
      if (err.status !== 404) throw err;
      localStorage.removeItem(LS_DRIVE_FILE_ID); // file was deleted from Drive; create a new one
    }
  }
  const boundary = `vp_backup_${Date.now()}`;
  const metadata = { name: DRIVE_FILE_NAME, mimeType: 'application/json', description: 'Kgshankar Attendance Card — 3 महीने का auto backup' };
  const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  const created = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart
  }, token);
  localStorage.setItem(LS_DRIVE_FILE_ID, created.id);
}

async function runDriveBackup() {
  clearTimeout(driveTimer);
  driveTimer = null;
  if (!driveEnabled()) return;
  const token = readDriveToken();
  if (!token) { drivePending = true; updateDriveUi(); return; }
  if (driveBusy) { drivePending = true; return; }
  driveBusy = true;
  drivePending = false;
  setStatus('driveAutoSyncStatus', '🔄 Google Drive पर backup हो रहा है…', 'busy');
  try {
    const state = window.getAttendanceState();
    const body = JSON.stringify({ ...state, backupCreatedAt: new Date().toISOString() }, null, 2);
    await uploadBackup(token, body);
    localStorage.setItem(LS_DRIVE_LAST, String(Date.now()));
    updateDriveUi();
  } catch (err) {
    console.error('Drive backup failed', err);
    drivePending = true;
    if (err.status === 401) {
      forgetDriveToken();
      updateDriveUi();
    } else if (err.status === 403 && /has not been used|disabled|accessNotConfigured/i.test(err.detail || '')) {
      updateDriveUi('⚠️ Google Cloud Console में इस Firebase प्रोजेक्ट के लिए "Google Drive API" चालू करें, फिर दोबारा कोशिश करें।', 'error');
    } else if (err.status === 403) {
      forgetDriveToken();
      updateDriveUi('⚠️ Drive की अनुमति नहीं मिली। बटन दबाकर Google Drive की अनुमति वाले बॉक्स पर ✓ लगाएँ।', 'error');
    } else {
      updateDriveUi(`⚠️ Drive backup नहीं हुआ: ${err.message || 'नेटवर्क त्रुटि'}। अगले बदलाव पर फिर कोशिश होगी।`, 'error');
    }
  } finally {
    driveBusy = false;
    if (drivePending && readDriveToken() && driveEnabled()) scheduleDriveBackup();
  }
}

function scheduleDriveBackup(delay = DRIVE_BACKUP_DELAY_MS) {
  if (!driveEnabled()) return;
  drivePending = true;
  if (!readDriveToken()) { updateDriveUi(); return; }
  clearTimeout(driveTimer);
  driveTimer = setTimeout(runDriveBackup, delay);
}

async function connectDrive() {
  if (!auth) {
    updateDriveUi('⚠️ Firebase लोड नहीं हुआ। इंटरनेट जाँचकर पेज रीफ़्रेश करें।', 'error');
    return;
  }
  const btn = $('driveAutoSyncBtn');
  if (btn) btn.disabled = true;
  try {
    setStatus('driveAutoSyncStatus', '🔐 Google Drive की अनुमति माँगी जा रही है…', 'busy');
    const result = await googlePopup(googleProvider({ withDrive: true }), { withDrive: true });
    if (!result) return; // redirect flow; finishes after the page reloads
    if (!rememberDriveToken(result)) throw new Error('Google ने Drive टोकन नहीं दिया। फिर से कोशिश करें।');
    localStorage.setItem(LS_DRIVE_ENABLED, '1');
    await runDriveBackup();
  } catch (err) {
    console.error('Drive connect failed', err);
    updateDriveUi(`⚠️ Drive नहीं जुड़ा: ${describeError(err)}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function onDriveButton() {
  if (driveEnabled() && readDriveToken()) runDriveBackup();
  else connectDrive();
}

function disableDrive() {
  localStorage.removeItem(LS_DRIVE_ENABLED);
  clearTimeout(driveTimer);
  drivePending = false;
  updateDriveUi();
}

/* ======================= PWA INSTALL ======================= */
let deferredInstallPrompt = null;
const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function updateInstallUi() {
  const btn = $('pwaInstallBtn');
  const note = $('pwaInstallStatus');
  if (!btn || !note) return;
  if (isStandalone()) {
    btn.hidden = true;
    note.textContent = '✓ App इंस्टॉल है और ऐप की तरह खुला है।';
    return;
  }
  btn.hidden = false;
  if (deferredInstallPrompt) {
    note.textContent = 'इस App को होम स्क्रीन पर इंस्टॉल करें — बिना ब्राउज़र के, सीधे खुलेगा।';
  } else if (isIos()) {
    note.textContent = 'iPhone/iPad: Safari में Share (⬆️) → "Add to Home Screen" दबाएँ।';
  } else {
    note.textContent = 'Chrome मेनू (⋮) → "Install app" / "Add to Home screen" से भी इंस्टॉल कर सकते हैं।';
  }
}

async function installApp() {
  if (deferredInstallPrompt) {
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    promptEvent.prompt();
    const choice = await promptEvent.userChoice.catch(() => null);
    if (choice?.outcome !== 'accepted') updateInstallUi();
    return;
  }
  alert(isIos()
    ? 'iPhone/iPad पर: Safari में नीचे Share (⬆️) बटन दबाएँ → "Add to Home Screen" चुनें।'
    : 'ब्राउज़र मेनू (⋮) खोलें → "Install app" या "Add to Home screen" दबाएँ।\n(Chrome / Edge में सबसे अच्छा काम करता है।)');
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  updateInstallUi();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  const note = $('pwaInstallStatus');
  if (note) note.textContent = '✓ App इंस्टॉल हो गया! होम स्क्रीन से खोलें।';
  const btn = $('pwaInstallBtn');
  if (btn) btn.hidden = true;
});

/* ======================= WIRING ======================= */
window.attendanceCloud = Object.freeze({ signIn, signOut, connectDrive, backupNow: runDriveBackup, installApp });

$('driveAutoSyncBtn')?.addEventListener('click', onDriveButton);
$('driveAutoSyncOffBtn')?.addEventListener('click', disableDrive);
$('pwaInstallBtn')?.addEventListener('click', installApp);

window.addEventListener('attendance-state-changed', () => {
  schedulePush();
  scheduleDriveBackup();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; pushToCloud(); }
  if (driveTimer) runDriveBackup();
});
window.addEventListener('online', () => {
  schedulePush();
  if (drivePending) scheduleDriveBackup(2000);
});

updateInstallUi();
updateAccountUi();
updateDriveUi();

(async () => {
  try {
    await loadFirebase();
  } catch (err) {
    console.error('Firebase load failed', err);
    setStatus('cloudAccountStatus', `⚠️ Firebase लोड नहीं हुआ: ${describeError(err)}`, 'error');
    return;
  }
  setStatus('cloudAccountStatus', 'Gmail से लॉगिन करें — डेटा सभी डिवाइस पर अपने-आप sync होगा।', '');

  // Finish a redirect sign-in (used only when popups are not possible).
  const driveRedirect = sessionStorage.getItem(SS_DRIVE_REDIRECT) === '1';
  sessionStorage.removeItem(SS_DRIVE_REDIRECT);
  fb.getRedirectResult(auth).then((result) => {
    if (result && driveRedirect && rememberDriveToken(result)) {
      localStorage.setItem(LS_DRIVE_ENABLED, '1');
      runDriveBackup();
    }
  }).catch((err) => {
    console.error('Redirect sign-in failed', err);
    setStatus('cloudAccountStatus', `⚠️ लॉगिन नहीं हुआ: ${describeError(err)}`, 'error');
  });

  fb.onAuthStateChanged(auth, (user) => {
    const previousUid = currentUser?.uid;
    currentUser = user;
    updateAccountUi();
    if (!user) {
      stopCloud();
      forgetDriveToken();
      updateDriveUi();
      setStatus('cloudAccountStatus', 'Gmail से लॉगिन करें — डेटा सभी डिवाइस पर अपने-आप sync होगा।', '');
      return;
    }
    if (previousUid === user.uid && cloudReady) return; // re-auth for Drive, same user
    stopCloud();
    reconcileWithCloud(user).catch((err) => {
      console.error('Cloud reconcile failed', err);
      setStatus('cloudAccountStatus', `⚠️ ${user.email} — Cloud sync नहीं हुआ: ${describeError(err)}`, 'error');
    });
    updateDriveUi();
    if (drivePending) scheduleDriveBackup(3000);
  });
})();
