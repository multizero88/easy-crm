let isCheckoutInProgress = false;

// --- Unified Dark App Alert Dialog (replaces native browser/WebView2 alert popups) ---
(function installUnifiedAppDialog() {
    const nativeAlert = typeof window !== 'undefined' && typeof window.alert === 'function'
        ? window.alert.bind(window)
        : () => {};
    const queue = [];
    let activeResolve = null;

    function detectTitle(msg) {
        const s = String(msg || '');
        if (/ошибк|неверн|не удалось|отказ/i.test(s)) return '⚠️ Внимание';
        if (/успешн|готово|закрыта|открыта|восстановлен/i.test(s)) return '✅ Готово';
        return 'Easy CRM';
    }

    function flushNext() {
        if (activeResolve || queue.length === 0) return;
        const modal = document.getElementById('modal-app-dialog');
        const titleEl = document.getElementById('app-dialog-title');
        const msgEl = document.getElementById('app-dialog-message');
        const okBtn = document.getElementById('app-dialog-ok');
        const closeBtn = document.getElementById('app-dialog-close');
        if (!modal || !titleEl || !msgEl || !okBtn) {
            const item = queue.shift();
            nativeAlert(item.msg);
            if (item.resolve) item.resolve();
            return;
        }
        const item = queue.shift();
        activeResolve = item.resolve;
        titleEl.textContent = item.title || detectTitle(item.msg);
        msgEl.textContent = String(item.msg ?? '');
        modal.classList.add('active');
        setTimeout(() => { try { okBtn.focus(); } catch (_) {} }, 20);

        const done = () => {
            modal.classList.remove('active');
            okBtn.onclick = null;
            if (closeBtn) closeBtn.onclick = null;
            document.removeEventListener('keydown', onKey);
            const r = activeResolve;
            activeResolve = null;
            if (r) r();
            flushNext();
        };
        const onKey = (ev) => {
            if (ev.key === 'Escape' || ev.key === 'Enter') {
                ev.preventDefault();
                done();
            }
        };
        okBtn.onclick = done;
        if (closeBtn) closeBtn.onclick = done;
        document.addEventListener('keydown', onKey);
    }

    window.appAlert = function(msg, title) {
        return new Promise((resolve) => {
            queue.push({ msg, title, resolve });
            flushNext();
        });
    };

    window.alert = function(msg) {
        if (document.readyState === 'loading' || !document.getElementById('modal-app-dialog')) {
            nativeAlert(msg);
            return;
        }
        window.appAlert(msg);
    };
})();

function getProductDisplayNameSafe(p) {
    if (!p) return 'Без названия';
    const n = String(p.name || '').trim();
    if (n) return n;
    const parts = [p.type, p.brand, p.model, p.unique_suffix, p.further_spec]
        .map(v => String(v || '').trim())
        .filter(Boolean);
    return parts.length > 0 ? parts.join(' ') : `Товар #${p.id || '?'}`;
}

// --- Global State ---

let currentUserRole = 'none'; // 'none', 'cashier', 'owner'

let isLoggedIn = false;

let setupComplete = false;

let scannedProduct = null;

let cart = [];

let selectedDiscount = 0; // 0, 10, or 20

let quantity = 1;

let sessionSales = [];

let sessionServices = [];

let sessionExpenses = [];

let activeShift = null;

let selectedPaymentMethod = 'cash';

let selectedServicePaymentMethod = 'cash';



// Scanner focus controller variables - no fragile buffer timings needed

let currentEditingOldStock = 0; // Tracks stock level prior to editing for label count calculations

let currentStatsData = null; // Caches analytics metrics globally for modal detail popups

let currentPrintProduct = null; // Caches product currently loaded in the print preview modal

let productsCache = [];

let productsBarcodeMap = new Map();

let productsIdMap = new Map();



function rebuildProductMaps() {

    productsBarcodeMap.clear();

    productsIdMap.clear();

    if (!Array.isArray(productsCache)) return;

    for (let i = 0; i < productsCache.length; i++) {

        const p = productsCache[i];

        if (p.id) productsIdMap.set(p.id, p);

        if (p.barcode) {

            const raw = String(p.barcode).trim();

            const clean = raw.replace(/\D/g, "");

            productsBarcodeMap.set(raw, p);

            if (clean && clean !== raw) {

                productsBarcodeMap.set(clean, p);

            }

            if (raw.includes(',')) {

                raw.split(',').forEach(sub => {

                    const sTrim = sub.trim();

                    const sClean = sTrim.replace(/\D/g, "");

                    if (sTrim) productsBarcodeMap.set(sTrim, p);

                    if (sClean) productsBarcodeMap.set(sClean, p);

                });

            }

        }

    }

}



let preloadedActiveShift = null;

let preloadedActiveShiftLoaded = false;

let preloadedCashiers = [];

let preloadedCashiersLoaded = false;

let auditSessionActive = false;

let auditProducts = []; // Caches warehouse products for voice searches

let collapsedGroups = {};

let selectedProductIds = new Set();

let groupsCache = {};

let visibleProductsCache = [];

let currentSearchQuery = "";

let filterType = "";

let filterBrand = "";

let filterModel = "";

let filterSuffix = "";

let filterGeneral = "";

let recognition = null; // Speech recognition instance

let isListening = false; // State of microphone listener



// --- Professional High-Volume Audio Feedback Engine ---
let audioCtx = null;

function getAppSoundVolume() {
    try {
        const stored = localStorage.getItem('easy_crm_sound_volume');
        if (stored !== null) {
            const val = parseFloat(stored);
            if (!isNaN(val) && val >= 0 && val <= 1) return val;
        }
    } catch(e) {}
    return 1.0; // 100% full scale digital volume by default
}

function isAppSoundEnabled() {
    try {
        const stored = localStorage.getItem('easy_crm_sound_enabled');
        if (stored !== null) return stored === 'true';
    } catch(e) {}
    return true; // enabled by default
}

function setAppSoundVolume(vol) {
    vol = Math.max(0, Math.min(1, parseFloat(vol) || 0));
    try { localStorage.setItem('easy_crm_sound_volume', vol.toString()); } catch(e) {}
}

function setAppSoundEnabled(enabled) {
    try { localStorage.setItem('easy_crm_sound_enabled', enabled ? 'true' : 'false'); } catch(e) {}
}

function initAudio() {
    if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === 'suspended') {
        audioCtx.resume();
    }
}

// Ensure AudioContext is unlocked on first touch/click across devices
if (typeof document !== 'undefined') {
    ['touchstart', 'touchend', 'mousedown', 'keydown'].forEach(evt => {
        document.addEventListener(evt, () => {
            if (audioCtx && audioCtx.state === 'suspended') {
                audioCtx.resume();
            }
        }, { passive: true });
    });
}

// Helper to detect if currently in Revision/Audit mode
function isAuditActive() {
    try {
        // 1. Owner's view is strictly active AND the current active tab is tab-reconciliation
        const viewOwner = document.getElementById("view-owner");
        if (viewOwner && viewOwner.classList.contains("active")) {
            const tabRecon = document.getElementById("tab-reconciliation");
            const tabReconBtn = document.getElementById("tab-reconciliation-btn");
            if (tabRecon && tabRecon.classList.contains("active")) return true;
            if (tabReconBtn && tabReconBtn.classList.contains("active")) return true;

            const mobRecon = document.querySelector(".mobile-bottom-nav-item[data-tab='tab-reconciliation'].active");
            if (mobRecon && tabRecon && tabRecon.classList.contains("active")) return true;
        }

        // 2. Cashier's view is strictly active AND the current active screen is cashier-recon-panel
        const viewCashier = document.getElementById("view-cashier");
        if (viewCashier && viewCashier.classList.contains("active")) {
            const cashierNavReconBtn = document.getElementById("cashier-nav-recon-btn");
            const cashierRecon = document.getElementById("cashier-recon-panel");
            if (cashierNavReconBtn && cashierNavReconBtn.classList.contains("active")) return true;
            if (cashierRecon && (cashierRecon.style.display === "grid" || cashierRecon.style.display === "block")) return true;
        }
    } catch(e) {}
    return false;
}

// 1. Barcode Scanner Recognition Beep (Loud only during revision; classic gentle beep elsewhere)
function playScanBeep(forceLoud) {
    if (!isAppSoundEnabled()) return;
    try {
        initAudio();
        const now = audioCtx.currentTime;
        const vol = getAppSoundVolume();
        if (vol <= 0.01) return;

        const isLoud = (forceLoud === true) || (forceLoud !== false && isAuditActive());

        if (isLoud) {
            // LOUD AUDIT/REVISION SOUND: Piercing high-volume 2093Hz + 1046Hz overtone for loud warehouse/store acoustics
            const osc1 = audioCtx.createOscillator();
            const gain1 = audioCtx.createGain();
            osc1.connect(gain1);
            gain1.connect(audioCtx.destination);

            osc1.type = 'triangle';
            osc1.frequency.setValueAtTime(2093, now); // C7 note
            osc1.frequency.exponentialRampToValueAtTime(2349, now + 0.04);

            const targetGain1 = 0.85 * vol;
            gain1.gain.setValueAtTime(0.001, now);
            gain1.gain.linearRampToValueAtTime(targetGain1, now + 0.006);
            gain1.gain.setValueAtTime(targetGain1, now + 0.06);
            gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.10);

            osc1.start(now);
            osc1.stop(now + 0.10);

            const osc2 = audioCtx.createOscillator();
            const gain2 = audioCtx.createGain();
            osc2.connect(gain2);
            gain2.connect(audioCtx.destination);

            osc2.type = 'sine';
            osc2.frequency.setValueAtTime(1046.5, now);
            const targetGain2 = 0.45 * vol;
            gain2.gain.setValueAtTime(0.001, now);
            gain2.gain.linearRampToValueAtTime(targetGain2, now + 0.006);
            gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.09);

            osc2.start(now);
            osc2.stop(now + 0.09);
        } else {
            // CLASSIC GENTLE SCAN SOUND (As before): 1000Hz sine wave, comfortable volume 0.08
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.connect(gain);
            gain.connect(audioCtx.destination);

            osc.type = 'sine';
            osc.frequency.setValueAtTime(1000, now);
            const targetGain = 0.08 * vol;
            gain.gain.setValueAtTime(targetGain, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);

            osc.start(now);
            osc.stop(now + 0.08);
        }
    } catch (e) {
        console.error("Audio error:", e);
    }
}

// 2. Success Confirmation Beep (Loud chord during revision; gentle two-tone chime elsewhere)
function playSuccessBeep(forceLoud) {
    if (!isAppSoundEnabled()) return;
    try {
        initAudio();
        const now = audioCtx.currentTime;
        const vol = getAppSoundVolume();
        if (vol <= 0.01) return;

        const isLoud = (forceLoud === true) || (forceLoud !== false && isAuditActive());

        if (isLoud) {
            // LOUD AUDIT/REVISION SOUND: Tri-Tone Rising Major Chord ~85% Volume
            const chords = [
                { freq: 1046.5, time: 0.00, dur: 0.10, gain: 0.70 * vol }, // C6
                { freq: 1318.5, time: 0.07, dur: 0.12, gain: 0.80 * vol }, // E6
                { freq: 2093.0, time: 0.14, dur: 0.22, gain: 0.90 * vol }  // C7
            ];

            chords.forEach(c => {
                const osc = audioCtx.createOscillator();
                const gain = audioCtx.createGain();
                osc.connect(gain);
                gain.connect(audioCtx.destination);

                osc.type = 'triangle';
                osc.frequency.setValueAtTime(c.freq, now + c.time);

                const startT = now + c.time;
                const endT = startT + c.dur;
                gain.gain.setValueAtTime(0.001, startT);
                gain.gain.linearRampToValueAtTime(c.gain, startT + 0.008);
                gain.gain.setValueAtTime(c.gain, startT + (c.dur * 0.5));
                gain.gain.exponentialRampToValueAtTime(0.001, endT);

                osc.start(startT);
                osc.stop(endT);
            });
        } else {
            // CLASSIC GENTLE SUCCESS SOUND (As before): Two sine notes B5 (987.77Hz) + E6 (1318.51Hz), 0.06 gain
            const osc1 = audioCtx.createOscillator();
            const gain1 = audioCtx.createGain();
            osc1.connect(gain1);
            gain1.connect(audioCtx.destination);
            osc1.type = 'sine';
            osc1.frequency.setValueAtTime(987.77, now);
            gain1.gain.setValueAtTime(0.06 * vol, now);
            gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
            osc1.start(now);
            osc1.stop(now + 0.15);

            const osc2 = audioCtx.createOscillator();
            const gain2 = audioCtx.createGain();
            osc2.connect(gain2);
            gain2.connect(audioCtx.destination);
            osc2.type = 'sine';
            osc2.frequency.setValueAtTime(1318.51, now + 0.05);
            gain2.gain.setValueAtTime(0.06 * vol, now + 0.05);
            gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
            osc2.start(now + 0.05);
            osc2.stop(now + 0.25);
        }
    } catch (e) {
        console.error("Audio error:", e);
    }
}

// 3. Error Alert Buzz (Loud double-buzz during revision; gentle low buzz elsewhere)
function playErrorBuzz(forceLoud) {
    if (!isAppSoundEnabled()) return;
    try {
        initAudio();
        const now = audioCtx.currentTime;
        const vol = getAppSoundVolume();
        if (vol <= 0.01) return;

        const isLoud = (forceLoud === true) || (forceLoud !== false && isAuditActive());

        if (isLoud) {
            // LOUD AUDIT/REVISION SOUND: High-Volume Double-BZZT at 340Hz+480Hz
            [0.00, 0.13].forEach(offset => {
                const burstStart = now + offset;
                const burstEnd = burstStart + 0.10;

                const osc1 = audioCtx.createOscillator();
                const osc2 = audioCtx.createOscillator();
                const gain = audioCtx.createGain();

                osc1.type = 'sawtooth';
                osc2.type = 'square';
                osc1.frequency.setValueAtTime(340, burstStart);
                osc2.frequency.setValueAtTime(480, burstStart);

                osc1.connect(gain);
                osc2.connect(gain);
                gain.connect(audioCtx.destination);

                const targetGain = 0.65 * vol;
                gain.gain.setValueAtTime(0.001, burstStart);
                gain.gain.linearRampToValueAtTime(targetGain, burstStart + 0.006);
                gain.gain.setValueAtTime(targetGain, burstStart + 0.07);
                gain.gain.exponentialRampToValueAtTime(0.001, burstEnd);

                osc1.start(burstStart);
                osc2.start(burstStart);
                osc1.stop(burstEnd);
                osc2.stop(burstEnd);
            });
        } else {
            // CLASSIC GENTLE ERROR SOUND (As before): 150Hz sawtooth, comfortable volume 0.08
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.connect(gain);
            gain.connect(audioCtx.destination);

            osc.type = 'sawtooth';
            osc.frequency.setValueAtTime(150, now);
            const targetGain = 0.08 * vol;
            gain.gain.setValueAtTime(targetGain, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);

            osc.start(now);
            osc.stop(now + 0.25);
        }
    } catch (e) {
        console.error("Audio error:", e);
    }
}

// --- Initial Setup & Listeners ---
function initAppBootstrap() {
    try { checkAuthStatus(); } catch(e) { console.error("checkAuthStatus error:", e); }
    try { preloadRoleSelectionData(); } catch(e) { console.error("preloadRoleSelectionData error:", e); }
    try { setupEventListeners(); } catch(e) { console.error("setupEventListeners error:", e); }
    try { setupScannerListener(); } catch(e) { console.error("setupScannerListener error:", e); }
    try { setupUpdateEventListeners(); } catch(e) { console.error("setupUpdateEventListeners error:", e); }
    try { checkAppVersionUpdate(); } catch(e) { console.error("checkAppVersionUpdate error:", e); }
    try { loadPrinterSettings(); } catch(e) { console.error("loadPrinterSettings error:", e); }
}

if (document.readyState === 'loading') {
    document.addEventListener("DOMContentLoaded", initAppBootstrap);
} else {
    initAppBootstrap();
}



function preloadRoleSelectionData() {
    // 1. Preload active shift in background
    fetch('/api/shift/active')
        .then(res => res.json())
        .then(data => {
            if (data && data.success) {
                preloadedActiveShift = data.shift;
                updateShiftUI(data.shift);
            } else {
                preloadedActiveShift = null;
            }
            preloadedActiveShiftLoaded = true;
        })
        .catch(() => { preloadedActiveShiftLoaded = true; });

    // 2. Preload cashiers list for instant 0ms auth modal
    fetch('/api/cashiers')
        .then(res => res.json())
        .then(cashiers => {
            const list = Array.isArray(cashiers) ? cashiers : (cashiers && Array.isArray(cashiers.cashiers) ? cashiers.cashiers : []);
            preloadedCashiers = list;
            populateCashierSelect(list);
            preloadedCashiersLoaded = true;
        })
        .catch(() => { preloadedCashiersLoaded = true; });

    // 3. Preload catalog products in background idle
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => loadProducts());
    } else {
        setTimeout(loadProducts, 150);
    }
}

function populateCashierSelect(cashiers) {

    const select = document.getElementById("cashier-login-select");

    if (!select || !Array.isArray(cashiers)) return;

    let html = '';

    cashiers.forEach(c => {

        html += `<option value="${c.id}">${escapeHtml(c.name)} (${escapeHtml(c.email || '')})</option>`;

    });

    select.innerHTML = html;

}



// =============================================================================

// MODERN APP UPDATE CONTROLLER (BASED ON SCREENSHOTS 1 & 2)

// =============================================================================

const AppUpdater = {

    pollTimer: null,

    isDownloading: false,

    platform: 'windows',

    remoteVersion: null,

    currentVersion: null,



    init() {

        const floatingBtn = document.getElementById("btn-floating-update-pill");

        const cancelBtn = document.getElementById("btn-update-cancel");

        const applyBtn = document.getElementById("btn-update-apply-now");



        if (floatingBtn) {

            floatingBtn.onclick = () => this.startUpdate();

        }

        if (cancelBtn) {

            cancelBtn.onclick = () => this.cancelUpdate();

        }

        if (applyBtn) {

            applyBtn.onclick = () => this.applyUpdate();

        }



        // Check for updates on startup

        setTimeout(() => this.checkForUpdates(), 1500);

        // Periodic check every 5 minutes

        setInterval(() => this.checkForUpdates(), 5 * 60 * 1000);

    },



    checkForUpdates(isManual = false) {

        const statusMsg = document.getElementById("settings-update-status-msg");

        const curVerEl = document.getElementById("settings-current-app-version");

        const remVerEl = document.getElementById("settings-remote-app-version");

        const startBtn = document.getElementById("btn-settings-start-update");



        if (isManual && statusMsg) {

            statusMsg.innerText = "⏳ Проверка сервера обновлений (89.124.92.53)...";

        }



        const url = isManual ? '/api/system/version?force=1' : '/api/system/version';



        fetch(url)

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    this.platform = data.platform || 'windows';

                    this.currentVersion = data.current_version;

                    this.remoteVersion = data.remote_version;



                    if (curVerEl) curVerEl.innerText = `v${data.current_version}`;

                    if (remVerEl) remVerEl.innerText = `v${data.remote_version}`;



                    const cornerBadge = document.getElementById("app-floating-version-badge");

                    if (cornerBadge && data.current_version) cornerBadge.innerText = `v${data.current_version}`;

                    const cashierVer = document.getElementById("cashier-header-version");

                    if (cashierVer && data.current_version) cashierVer.innerText = `v${data.current_version}`;

                    const ownerVer = document.getElementById("owner-header-version");

                    if (ownerVer && data.current_version) ownerVer.innerText = `v${data.current_version}`;



                    if (data.update_available) {

                        this.showFloatingButton();

                        if (startBtn) startBtn.style.display = "inline-block";

                        if (statusMsg) {

                            statusMsg.innerHTML = `<span style="color:#00e676; font-weight:bold;">🔥 Доступно обновление!</span> Новая версия: <strong>v${data.remote_version}</strong>.`;

                        }

                        if (typeof showToastMessage === 'function') {

                            showToastMessage(`🔥 Обнаружена новая версия Easy CRM v${data.remote_version}! Загрузка обновления...`);

                        }

                        

                        const isWebClient = (window.location.hostname !== '127.0.0.1' && window.location.hostname !== 'localhost') || (!window.pywebview && !(window.chrome && window.chrome.webview));
                        
                        if (isWebClient || data.server_mode || !data.is_frozen) {
                            // Web browser mode: do NOT auto-download or reload!
                            return;
                        }

                        // Automatically start update on launch if not dismissed (native desktop only)
                        if (!this.isDownloading && !this.userDismissed) {
                            setTimeout(() => {
                                if (!this.isDownloading && !this.userDismissed) {
                                    this.startUpdate();
                                }
                            }, 1000);
                        }

                    } else {

                        this.hideFloatingButton();

                        if (startBtn) startBtn.style.display = "none";

                        if (statusMsg) {

                            statusMsg.innerHTML = `<span style="color:#00e676;">✅ У вас установлена самая актуальная версия программы (v${data.current_version}).</span>`;

                        }

                        if (isManual && typeof showToastMessage === 'function') {

                            showToastMessage(`✅ У вас установлена последняя версия v${data.current_version}`);

                        }

                    }

                } else {

                    if (statusMsg) statusMsg.innerText = "Ошибка проверки обновлений: " + (data.message || "Неизвестная ошибка");

                }

            })

            .catch(err => {

                console.debug("AppUpdater: version check error", err);

                if (statusMsg) statusMsg.innerText = "Сервер обновлений временно недоступен";

                if (isManual) alert("Не удалось связаться с сервером обновлений (89.124.92.53). Проверьте интернет-соединение.");

            });

    },



    showFloatingButton() {

        const btn = document.getElementById("btn-floating-update-pill");

        if (btn) btn.style.display = "inline-flex";

    },



    hideFloatingButton() {

        const btn = document.getElementById("btn-floating-update-pill");

        if (btn && !this.isDownloading) btn.style.display = "none";

    },



    openModal() {

        const modal = document.getElementById("modal-update-download");

        if (modal) modal.style.display = "flex";

        

        const title = document.getElementById("update-modal-title");

        const subtitle = document.getElementById("update-modal-subtitle");

        const bar = document.getElementById("update-progress-bar");

        const dlText = document.getElementById("update-progress-downloaded-text");

        const cancelBtn = document.getElementById("btn-update-cancel");

        const applyBtn = document.getElementById("btn-update-apply-now");



        if (title) title.innerText = "Загрузка обновления";

        if (subtitle) subtitle.innerText = "Скачивание новой версии...";

        if (bar) bar.style.width = "0%";

        if (dlText) dlText.innerText = "0,0 МБ загружено";

        if (cancelBtn) {

            cancelBtn.style.display = "inline-block";

            cancelBtn.innerText = "Отмена";

        }

        if (applyBtn) applyBtn.style.display = "none";

    },



    closeModal() {

        const modal = document.getElementById("modal-update-download");

        if (modal) modal.style.display = "none";

    },



    startUpdate() {
        const isWebClient = (window.location.hostname !== '127.0.0.1' && window.location.hostname !== 'localhost') || (!window.pywebview && !(window.chrome && window.chrome.webview));
        if (isWebClient) {
            window.open('/portal/', '_blank');
            return;
        }

        this.openModal();

        this.isDownloading = true;



        fetch('/api/system/update/start', { method: 'POST' })

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    this.startPolling();

                } else {

                    alert(data.message || "Ошибка при запуске загрузки обновления");

                    this.closeModal();

                    this.isDownloading = false;

                }

            })

            .catch(err => {

                alert("Ошибка связи с сервером обновлений");

                this.closeModal();

                this.isDownloading = false;

            });

    },



    startPolling() {

        if (this.pollTimer) clearInterval(this.pollTimer);

        this.pollTimer = setInterval(() => this.pollProgress(), 350);

    },



    pollProgress() {

        fetch('/api/system/update/progress')

            .then(res => res.json())

            .then(data => {

                const bar = document.getElementById("update-progress-bar");

                const dlText = document.getElementById("update-progress-downloaded-text");

                const topBar = document.getElementById("app-update-top-status");

                const topFill = document.getElementById("update-top-progress-fill");

                const topPercent = document.getElementById("update-top-status-percent");

                const topText = document.getElementById("update-top-status-text");

                const topSpinner = document.getElementById("update-top-spinner");

                const topCheck = document.getElementById("update-top-checkmark");



                if (data.status === 'downloading') {

                    const percent = data.percent || 0;

                    const mbText = (data.downloaded_mb || "0,0") + " МБ загружено";

                    if (bar) bar.style.width = percent + "%";

                    if (dlText) dlText.innerText = mbText;



                    if (topBar) topBar.style.display = "block";

                    if (topFill) topFill.style.width = percent + "%";

                    if (topPercent) topPercent.innerText = percent + "%";

                    if (topText) topText.innerText = "Загрузка обновления...";

                    if (topSpinner) topSpinner.style.display = "inline-block";

                    if (topCheck) topCheck.style.display = "none";



                } else if (data.status === 'completed') {

                    clearInterval(this.pollTimer);

                    this.pollTimer = null;

                    this.isDownloading = false;



                    if (bar) bar.style.width = "100%";

                    if (dlText) dlText.innerText = (data.total_mb || data.downloaded_mb || "100") + " МБ загружено";



                    const title = document.getElementById("update-modal-title");

                    const subtitle = document.getElementById("update-modal-subtitle");

                    const cancelBtn = document.getElementById("btn-update-cancel");

                    const applyBtn = document.getElementById("btn-update-apply-now");



                    if (title) title.innerText = "Готово! 100%";

                    if (subtitle) {

                        subtitle.innerText = this.platform === 'windows'

                            ? "Обновление готово! Программа перезапускается..."

                            : "Обновление готово! Установка новой версии...";

                    }

                    if (cancelBtn) cancelBtn.style.display = "none";

                    if (applyBtn) {

                        applyBtn.style.display = "inline-block";

                        applyBtn.innerText = this.platform === 'windows' ? "Перезапустить" : "Установить";

                    }



                    if (topBar) topBar.style.display = "block";

                    if (topFill) topFill.style.width = "100%";

                    if (topPercent) topPercent.innerText = "100%";

                    if (topText) topText.innerText = "Готово!";

                    if (topSpinner) topSpinner.style.display = "none";

                    if (topCheck) topCheck.style.display = "inline-block";



                    // Automatically apply after 1 second

                    setTimeout(() => this.applyUpdate(), 1000);



                } else if (data.status === 'cancelled') {

                    clearInterval(this.pollTimer);

                    this.pollTimer = null;

                    this.isDownloading = false;

                    this.closeModal();

                    if (topBar) topBar.style.display = "none";



                } else if (data.status === 'error') {

                    clearInterval(this.pollTimer);

                    this.pollTimer = null;

                    this.isDownloading = false;

                    alert("Ошибка загрузки обновления: " + (data.error || "Неизвестная ошибка"));

                    this.closeModal();

                    if (topBar) topBar.style.display = "none";

                }

            })

            .catch(err => {

                console.warn("Poll progress error:", err);

            });

    },



    cancelUpdate() {

        this.userDismissed = true;

        fetch('/api/system/update/cancel', { method: 'POST' }).finally(() => {

            if (this.pollTimer) clearInterval(this.pollTimer);

            this.pollTimer = null;

            this.isDownloading = false;

            this.closeModal();

            const topBar = document.getElementById("app-update-top-status");

            if (topBar) topBar.style.display = "none";

        });

    },



    applyUpdate() {
        const isWebClient = (window.location.hostname !== '127.0.0.1' && window.location.hostname !== 'localhost') || (!window.pywebview && !(window.chrome && window.chrome.webview));
        if (isWebClient) {
            this.closeModal();
            return;
        }

        if (this.platform === 'windows') {

            const subtitle = document.getElementById("update-modal-subtitle");

            if (subtitle) subtitle.innerText = "Приложение перезапускается...";



            fetch('/api/system/update/install', { method: 'POST' })

                .then(r => r.json())

                .then(() => {

                    let attempts = 0;

                    const restartInterval = setInterval(() => {

                        attempts++;

                        fetch('/api/system/version')

                            .then(r => r.json())

                            .then(v => {

                                if (v.success) {

                                    clearInterval(restartInterval);

                                    window.location.reload();

                                }

                            })

                            .catch(() => {

                                if (attempts > 35) {

                                    clearInterval(restartInterval);

                                    window.location.reload();

                                }

                            });

                    }, 1000);

                })

                .catch(() => {

                    setTimeout(() => window.location.reload(), 4000);

                });

        } else {

            const downloadUrl = '/api/system/download_apk';

            window.location.href = downloadUrl;

            setTimeout(() => {

                this.closeModal();

            }, 2500);

        }

    }

};



function checkUpdatesManually() {

    AppUpdater.checkForUpdates(true);

}

window.checkUpdatesManually = checkUpdatesManually;

window.AppUpdater = AppUpdater;



function checkAppVersionUpdate() {

    AppUpdater.checkForUpdates();

}



function executeAppUpdate() {

    AppUpdater.startUpdate();

}



function setupUpdateEventListeners() {

    AppUpdater.init();

}



function checkAuthStatus() {

    fetch('/api/auth/status')

        .then(res => res.json())

        .then(data => {

            setupComplete = data.setup_complete;

            isLoggedIn = data.logged_in;

        })

        .catch(err => console.error("Error checking auth:", err));

}



// --- Navigation ---

function highlightText(text, query) {

    if (!text) return "";

    const str = String(text);

    if (!query || query.trim() === "") return escapeHtml(str);

    const q = query.toLowerCase().trim();

    const idx = str.toLowerCase().indexOf(q);

    if (idx === -1) return escapeHtml(str);

    

    const before = str.substring(0, idx);

    const match = str.substring(idx, idx + q.length);

    const after = str.substring(idx + q.length);

    

    return escapeHtml(before) + 

           `<mark style="background: #ffd54f; color: #000; padding: 1px 3px; border-radius: 3px; font-weight: bold;">${escapeHtml(match)}</mark>` + 

           highlightText(after, query);

}



function showView(viewId) {

    document.querySelectorAll(".view-panel").forEach(panel => {

        panel.classList.remove("active");

    });

    const target = document.getElementById(viewId);
    if (target) target.classList.add("active");

    if (window.innerWidth <= 960 || window.innerHeight <= 550) {
        window.scrollTo(0, 0);
    }

    if (viewId === 'view-cashier' && typeof renderSessionSales === 'function') {
        renderSessionSales();
    }

}



function showTab(tabId) {

    document.querySelectorAll(".nav-tab").forEach(tab => {

        tab.classList.remove("active");

    });

    document.querySelectorAll(".tab-content").forEach(content => {

        content.classList.remove("active");

    });

    

    // Find matching tab button

    const activeTabButton = document.querySelector(`.nav-tab[data-tab="${tabId}"]`);

    if (activeTabButton) activeTabButton.classList.add("active");

    // Sync mobile bottom navigation active state
    document.querySelectorAll(".mobile-bottom-nav-item").forEach(item => {
        item.classList.toggle("active", item.dataset.tab === tabId);
    });

    

    const targetContent = document.getElementById(tabId);

    if (targetContent) targetContent.classList.add("active");

    

    // Load fresh data if clicking specific tab

    if (tabId === 'tab-warehouse') {

        loadProducts();

    } else if (tabId === 'tab-reconciliation') {

        populateAuditFilters();

        if (typeof loadProducts === 'function') {

            loadProducts().then(() => {

                populateAuditFilters();

                if (typeof initAuditSession === 'function') initAuditSession();

            }).catch(() => {

                populateAuditFilters();

                if (typeof initAuditSession === 'function') initAuditSession();

            });

        } else {

            if (typeof initAuditSession === 'function') initAuditSession();

        }

        if (typeof loadDiscrepancies === 'function') loadDiscrepancies();

        if (typeof loadAuditActs === 'function') loadAuditActs();

    } else if (tabId === 'tab-analytics') {

        loadStats();

        setTimeout(loadWishes, 50);

    } else if (tabId === 'tab-charts') {

        loadChartsData();

    } else if (tabId === 'tab-case-matrix') {

        loadProcurementAnalytics();

        loadCaseMatrixAnalytics();

    } else if (tabId === 'tab-settings') {

        loadGDriveSettings();

        loadGDriveStatus();

        loadGDriveBackups();

        loadCashiersList();
        loadPrinterSettings();

    } else if (tabId === 'tab-shifts') {

        loadShiftsHistory();

    } else if (tabId === 'tab-audit-logs') {

        loadAuditLogs();

    } else if (tabId === 'tab-finance') {

        loadExpenses();

        loadPurchases();

    }

}



// --- Global Scanner Input Autofocus & Event Listener ---

// Capturing scanner keystrokes via native focus is 100% stable across all scanner models

function setupScannerListener() {

    const input = document.getElementById("manual-scan-input");

    if (!input) return;



    // Log character inputs in real-time for diagnostic checks

    input.addEventListener("input", (e) => {

        const debugEl = document.getElementById("debug-scan-status");

        if (debugEl) {

            debugEl.innerText = `Ввод символов: "${e.target.value}"`;

        }

    });



    // Handle keypresses on the scanner input field

    let isProcessingScanKey = false;
    input.addEventListener("keydown", (e) => {
        const debugEl = document.getElementById("debug-scan-status");
        if (e.key === 'Enter' || e.keyCode === 13) {
            e.preventDefault();
            e.stopPropagation();
            if (isProcessingScanKey) return;

            const code = input.value.trim();
            input.value = ""; // Clear input immediately BEFORE processing

            if (code) {
                isProcessingScanKey = true;
                if (debugEl) {
                    debugEl.innerText = `Нажат Enter. Запуск поиска для: "${code}"`;
                }
                try {
                    handleScannedBarcode(code);
                } finally {
                    setTimeout(() => { isProcessingScanKey = false; }, 80);
                }
            }
        }
    });
    // Restore focus to input on window click only when clicking on empty background
    window.addEventListener("click", (e) => {
        if (e && e.target && typeof e.target.closest === 'function') {
            if (e.target.closest('button, a, input, select, textarea, .btn, .nav-tab, .role-card, .theme-card, .display-mode-card, .modal-backdrop, .modal-dialog, [role="button"], label, .quick-theme-toggle-btn, .quick-scale-toggle-btn, tr, td, svg, path, span')) {
                return;
            }
        }
        setTimeout(keepScannerInputFocused, 80);
    });



    // Restore focus when Cashier workspace starts

    const cashierSelectBtn = document.getElementById("btn-select-cashier");

    if (cashierSelectBtn) {

        cashierSelectBtn.addEventListener("click", () => {

            setTimeout(() => {

                if (!isMobileTouchDevice() && input) input.focus();

            }, 100);

        });

    }



    // Safety interval autofocus check (every 1 second)

    setInterval(keepScannerInputFocused, 1000);

}



function isMobileTouchDevice() {
    return (window.innerWidth <= 768) || ('ontouchstart' in window && !window.matchMedia('(hover: hover)').matches);
}

function switchMobileCashierTab(tabName) {
    const viewCashier = document.getElementById("view-cashier");
    if (!viewCashier) return;
    viewCashier.setAttribute("data-mobile-tab", tabName);

    const subnav = document.getElementById("mobile-cashier-subnav");
    if (subnav) {
        subnav.querySelectorAll(".mobile-cashier-tab").forEach(btn => {
            if (btn.getAttribute("data-tab") === tabName) {
                btn.classList.add("active");
            } else {
                btn.classList.remove("active");
            }
        });
    }

    if (tabName === 'extra') {
        const sBody = document.getElementById("cashier-services-body");
        const eBody = document.getElementById("cashier-expenses-body");
        if (sBody) sBody.style.display = "block";
        if (eBody) eBody.style.display = "block";
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
}
window.switchMobileCashierTab = switchMobileCashierTab;

function keepScannerInputFocused() {
    // 0. NEVER autofocus scanner input on mobile/touch screens to prevent virtual keyboard popups
    if (isMobileTouchDevice()) {
        return;
    }

    // If any modal dialog is currently open, DO NOT autofocus scanner input
    if (document.querySelector(".modal-backdrop.active") || document.querySelector(".modal-backdrop[style*='display: flex']")) {
        return;
    }

    const activeEl = document.activeElement;
    if (activeEl && (
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'SELECT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'BUTTON' ||
        (typeof activeEl.closest === 'function' && (
            activeEl.closest('button') ||
            activeEl.closest('.btn') ||
            activeEl.closest('.nav-tab') ||
            activeEl.closest('.role-card') ||
            activeEl.closest('.theme-card') ||
            activeEl.closest('.display-mode-card') ||
            activeEl.closest('.modal-backdrop') ||
            activeEl.closest('.modal-dialog')
        ))
    )) {
        return;
    }

    // 1. Autofocus scanner on owner's reconciliation tab
    const viewOwner = document.getElementById("view-owner");
    const auditTab = document.getElementById("tab-reconciliation");
    const auditInput = document.getElementById("audit-scan-input");
    if (viewOwner && viewOwner.classList.contains("active") && auditTab && auditTab.classList.contains("active") && auditInput) {
        if (document.activeElement !== auditInput) {
            auditInput.focus();
        }
        return;
    }

    // 2. Cashier screen checks
    const viewCashier = document.getElementById("view-cashier");
    if (!viewCashier || !viewCashier.classList.contains("active")) {
        return;
    }

    const cashierSalesPanel = document.getElementById("cashier-sales-panel");
    const cashierReconPanel = document.getElementById("cashier-recon-panel");

    if (cashierSalesPanel && cashierSalesPanel.style.display !== "none") {
        const input = document.getElementById("manual-scan-input");
        if (input && document.activeElement !== input) input.focus();
    } else if (cashierReconPanel && cashierReconPanel.style.display === "grid") {
        const input = document.getElementById("cashier-recon-product-search");
        if (input && document.activeElement !== input) input.focus();
    }
}

// --- Handle Scanned Barcode/QR with Instant 0ms In-Memory Matching ---

// --- Global Hardware Scanner Anti-Duplicate & Debounce Engine ---
let lastScannedBarcodeCode = "";
let lastScannedBarcodeTime = 0;
const SCAN_DUPLICATE_THRESHOLD_MS = 650; // Ignore identical barcode scans within 650ms
const SCAN_MIN_BURST_INTERVAL_MS = 180;  // Ignore any burst under 180ms

function handleScannedBarcode(barcode) {
    const debugEl = document.getElementById("debug-scan-status");

    // On mobile screens, automatically switch to the active Sale / Cart tab so cashier sees item immediately
    if ((window.innerWidth <= 960 || window.innerHeight <= 550) && typeof switchMobileCashierTab === 'function') {
        switchMobileCashierTab('sale');
    }

    // Only process scans if cashier view is open
    const viewCashier = document.getElementById("view-cashier");
    if (!viewCashier || !viewCashier.classList.contains("active")) {
        console.log("Ignored scan: Cashier screen is not active.");
        if (debugEl) debugEl.innerText = "Игнорировано: Окно кассы не активно.";
        return;
    }

    if (!activeShift) {
        playErrorBuzz();
        alert("Смена не открыта! Пожалуйста, откройте смену, чтобы сканировать товары.");
        if (debugEl) debugEl.innerText = "Игнорировано: Смена закрыта.";
        return;
    }

    const rawBarcode = String(barcode).trim();
    const cleanBarcode = rawBarcode.replace(/\D/g, "");
    const barcodeKey = cleanBarcode || rawBarcode;

    if (!barcodeKey) {
        if (debugEl) debugEl.innerText = `Ошибка: пустой код (оригинал: "${barcode}")`;
        return;
    }

    // --- HARDWARE SCANNER ANTI-DUPLICATE FILTER ---
    const now = Date.now();
    if (barcodeKey === lastScannedBarcodeCode && (now - lastScannedBarcodeTime) < SCAN_DUPLICATE_THRESHOLD_MS) {
        console.warn(`[Scanner] Ignored duplicate rapid scan of "${barcodeKey}" (${now - lastScannedBarcodeTime}ms < ${SCAN_DUPLICATE_THRESHOLD_MS}ms)`);
        if (debugEl) debugEl.innerText = `⚡ Повторный сигнал подавлен (${barcodeKey})`;
        return;
    }
    if ((now - lastScannedBarcodeTime) < SCAN_MIN_BURST_INTERVAL_MS) {
        console.warn(`[Scanner] Ignored rapid scan under ${SCAN_MIN_BURST_INTERVAL_MS}ms (${now - lastScannedBarcodeTime}ms)`);
        return;
    }

    lastScannedBarcodeCode = barcodeKey;
    lastScannedBarcodeTime = now;

const addProductToCart = (prod) => {
        const targetId = String(prod.id).trim();
        const targetCleanBarcode = prod.barcode ? String(prod.barcode).trim().replace(/\D/g, "") : "";
        const existingItem = cart.find(item => {
            if (!item || !item.product) return false;
            if (String(item.product.id).trim() === targetId) return true;
            if (targetCleanBarcode && item.product.barcode) {
                const b = String(item.product.barcode).trim().replace(/\D/g, "");
                if (b && b === targetCleanBarcode) return true;
            }
            return false;
        });

        if (existingItem) {

            if (existingItem.quantity + 1 <= prod.stock) {

                existingItem.quantity += 1;

                playScanBeep(false);

                renderCart();

                if (debugEl) debugEl.innerText = `Добавлено: ${prod.name} (Кол-во: ${existingItem.quantity})`;

            } else {

                playErrorBuzz();

                alert(`Недостаточно товара "${prod.name}" на складе! В наличии всего ${prod.stock} шт.`);

            }

        } else {

            if (prod.stock >= 1) {

                cart.push({ product: prod, quantity: 1, discount: 0 });

                playScanBeep(false);

                renderCart();

                if (debugEl) debugEl.innerText = `В корзине: ${prod.name} (1 шт.)`;

            } else {

                playErrorBuzz();

                alert(`Товар "${prod.name}" закончился на складе!`);

            }

        }

    };



    // 1. ULTRA-FAST PATH: Instant lookup from client RAM Map (0.0001s)

    let prod = productsBarcodeMap.get(cleanBarcode) || productsBarcodeMap.get(rawBarcode);

    

    if (!prod && Array.isArray(productsCache) && productsCache.length > 0) {

        prod = productsCache.find(p => {

            if (!p.barcode) return false;

            const pb = String(p.barcode).trim();

            const pbClean = pb.replace(/\D/g, "");

            return pb === rawBarcode || (cleanBarcode && (pbClean === cleanBarcode || pb === cleanBarcode));

        });

        if (prod) {

            if (cleanBarcode) productsBarcodeMap.set(cleanBarcode, prod);

            productsBarcodeMap.set(rawBarcode, prod);

        }

    }



    if (prod) {

        // Instant match! Zero network round-trip!

        if (debugEl) debugEl.innerText = `⚡ Мгновенно (0 мс) из памяти: ${prod.name}`;

        addProductToCart(prod);

        return;

    }



    // 2. FALLBACK PATH: If product is not in memory, query server

    if (debugEl) debugEl.innerText = `Поиск на сервере: "${cleanBarcode || rawBarcode}"...`;

    const searchCode = cleanBarcode || encodeURIComponent(rawBarcode);

    fetch(`/api/products/${searchCode}`)

        .then(res => res.json())

        .then(data => {

            if (data.success && data.product) {

                const fetchedProd = data.product;

                if (Array.isArray(productsCache)) {

                    productsCache.push(fetchedProd);

                }

                if (cleanBarcode) productsBarcodeMap.set(cleanBarcode, fetchedProd);

                productsBarcodeMap.set(rawBarcode, fetchedProd);

                addProductToCart(fetchedProd);

            } else {

                playErrorBuzz();

                if (debugEl) debugEl.innerText = `База данных вернула ошибку: "${data.message}" (штрихкод: "${cleanBarcode || rawBarcode}")`;

                alert(`Штрихкод "${cleanBarcode || rawBarcode}" не найден в каталоге.`);

            }

        })

        .catch(err => {

            playErrorBuzz();

            console.error("Scan lookup error:", err);

            if (debugEl) debugEl.innerText = `Сетевая ошибка: ${err.message}`;

        });

}



function renderCart() {

    const placeholder = document.getElementById("scanned-product-placeholder");

    const details = document.getElementById("scanned-product-details");

    const mobileCartBadge = document.getElementById("mobile-cart-badge");
    if (mobileCartBadge) {
        const totalQty = cart.reduce((sum, item) => sum + (item.quantity || 1), 0);
        if (totalQty > 0) {
            mobileCartBadge.innerText = totalQty;
            mobileCartBadge.style.display = "inline-block";
        } else {
            mobileCartBadge.style.display = "none";
        }
    }

    if (cart.length === 0) {

        placeholder.classList.remove("display-none");

        details.classList.add("display-none");

        return;

    }

    

    placeholder.classList.add("display-none");

    details.classList.remove("display-none");

    

    const tbody = document.getElementById("cart-items-body");

    tbody.innerHTML = "";

    

    let totalOriginal = 0;

    let totalFinal = 0;

    

    cart.forEach((item, idx) => {

        const p = item.product;

        const origPrice = p.price;

        const itemDiscount = item.discount;

        const finalPrice = (item.final_price_override && item.final_price_override > 0)
            ? item.final_price_override
            : Math.round(origPrice * (1 - itemDiscount / 100));

        const subtotalOriginal = origPrice * item.quantity;

        const subtotalFinal = finalPrice * item.quantity;

        

        totalOriginal += subtotalOriginal;

        totalFinal += subtotalFinal;

        

        const tr = document.createElement("tr");

        tr.style.borderBottom = "1px solid var(--border-color)";

        tr.innerHTML = `

            <td style="padding: 10px 4px;">

                <div style="font-weight: 600; color: var(--text-primary);">${escapeHtml(p.name)}</div>

                <div style="font-size: 0.75rem; color: var(--text-secondary);">Код: ${(p.barcode ? p.barcode.split(',')[0] : '—')} | Ост: ${p.stock}</div>

            </td>

            <td style="padding: 10px 4px; text-align: right; white-space: nowrap;">${formatCurrency(origPrice)}</td>

            <td style="padding: 10px 4px; text-align: center;">

                <div class="quantity-input-wrapper" style="margin: 0 auto; width: fit-content;">

                    <button class="qty-btn" type="button" onclick="updateCartItemQty(${idx}, -1)" title="Уменьшить" style="font-weight: 800; font-size: 1.25rem; line-height: 1; color: var(--text-primary);">&#8722;</button>

                    <span style="min-width: 22px; text-align: center; font-weight: 800; font-size: 1rem; color: var(--text-primary); margin: 0 2px;">${item.quantity}</span>

                    <button class="qty-btn" type="button" onclick="updateCartItemQty(${idx}, 1)" title="Увеличить" style="font-weight: 800; font-size: 1.25rem; line-height: 1; color: var(--text-primary);">+</button>

                </div>

            </td>

            <td style="padding: 10px 4px; text-align: center;">

<div class="discount-control-wrapper" style="display: inline-flex; align-items: center; gap: 2px; margin: 0 auto; justify-content: center; width: fit-content;">

    <button class="qty-btn" type="button" onclick="adjustCartItemDiscount(${idx}, -1)" title="Меньше скидка" style="font-weight: 800; width: 24px; height: 24px; padding: 0; line-height: 1; font-size: 1.15rem; display: inline-flex; align-items: center; justify-content: center; color: var(--text-primary); background: var(--input-bg, #f1f5f9); border: 1px solid var(--border-color, #cbd5e1); border-radius: 6px;">&#8722;</button>

    <input type="number" value="${itemDiscount}" min="0" max="40" style="width: 42px; height: 24px; padding: 2px; border-radius: 6px; background: var(--input-bg, rgba(0,0,0,0.06)); border: 1px solid var(--border-color); color: var(--text-primary); text-align: center; font-weight: bold; font-size: 0.85rem;" onchange="updateCartItemDiscount(${idx}, this.value)" onfocus="this.select()">

    <span style="color: var(--text-secondary); font-size: 0.82rem; font-weight: bold; margin-left: -1px; margin-right: 1px;">%</span>

    <button class="qty-btn" type="button" onclick="adjustCartItemDiscount(${idx}, 1)" title="Больше скидка" style="font-weight: 800; width: 24px; height: 24px; padding: 0; line-height: 1; font-size: 1.15rem; display: inline-flex; align-items: center; justify-content: center; color: var(--text-primary); background: var(--input-bg, #f1f5f9); border: 1px solid var(--border-color, #cbd5e1); border-radius: 6px;">+</button>

</div>

</td>

            <td style="padding: 10px 4px; text-align: right; font-weight: 600; white-space: nowrap;">${formatCurrency(subtotalFinal)}</td>

            <td style="padding: 10px 4px; text-align: center;">

                <button type="button" class="action-icon-btn btn-defect-stock" style="background: rgba(255, 61, 0, 0.1); color: #ff3d00; border-color: rgba(255, 61, 0, 0.2); padding: 6px; display: inline-flex; align-items: center; justify-content: center; margin-top: 0;" onclick="removeCartItem(${idx})" title="Удалить">

                    <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2.5" fill="none"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>

                </button>

            </td>

        `;

        tbody.appendChild(tr);

    });

    

    const origEl = document.getElementById("cart-total-original");

    if (totalOriginal > totalFinal) {

        origEl.innerText = `${formatCurrency(totalOriginal)} сум`;

        origEl.style.display = "block";

    } else {

        origEl.style.display = "none";

    }

    document.getElementById("cart-total-final").innerText = `${formatCurrency(totalFinal)} сум`;
    window._lastCartFinalTotal = totalFinal;
    if (typeof updateCartChangePreview === 'function') updateCartChangePreview();

}

function getCartFinalTotalNumeric() {
    let total = 0;
    for (const item of cart) {
        const origPrice = item.product.price;
        const fp = (item.final_price_override && item.final_price_override > 0)
            ? item.final_price_override
            : Math.round(origPrice * (1 - (item.discount || 0) / 100));
        total += fp * item.quantity;
    }
    return total;
}

function roundCartToThousand() {
    if (!Array.isArray(cart) || cart.length === 0) return;
    const total = getCartFinalTotalNumeric();
    const rem = Math.round(total) % 1000;
    if (rem <= 0) {
        showToastMessage("Сумма уже ровная (кратна 1 000 сум)");
        return;
    }
    // Prefer an item with qty === 1 whose final price >= rem, else fallback to largest price unit
    let targetIdx = cart.findIndex(item => item.quantity === 1 && (
        (item.final_price_override > 0 ? item.final_price_override : Math.round(item.product.price * (1 - (item.discount || 0) / 100))) >= rem
    ));
    if (targetIdx < 0) {
        showToastMessage(`Невозможно ровно вычесть ${rem} сум (нет позиции с кол-вом 1 шт.). Используйте скидку.`);
        return;
    }
    const item = cart[targetIdx];
    const baseUnit = (item.final_price_override > 0)
        ? item.final_price_override
        : Math.round(item.product.price * (1 - (item.discount || 0) / 100));
    item.final_price_override = baseUnit - rem;
    renderCart();
    showToastMessage(`Сумма округлена: −${formatCurrency(rem)} сум`);
}

function updateCartChangePreview() {
    const input = document.getElementById("cart-received-cash");
    const disp = document.getElementById("cart-change-display");
    if (!input || !disp) return;
    const received = parseFloat(input.value) || 0;
    const total = getCartFinalTotalNumeric();
    if (received <= 0 || total <= 0) {
        disp.textContent = "—";
        disp.style.color = "#fbbf24";
        return;
    }
    const diff = received - total;
    if (diff >= 0) {
        disp.textContent = `${formatCurrency(diff)} сум`;
        disp.style.color = "#00e676";
    } else {
        disp.textContent = `не хватает ${formatCurrency(Math.abs(diff))}`;
        disp.style.color = "#f87171";
    }
}



function updateCartItemQty(idx, delta) {

    if (idx < 0 || idx >= cart.length) return;

    const item = cart[idx];

    const newQty = item.quantity + delta;

    if (newQty <= 0) {

        cart.splice(idx, 1);

        showToastMessage("Товар удален из корзины");

    } else if (newQty > item.product.stock) {

        alert(`Недостаточно товара на складе! Доступно: ${item.product.stock} шт.`);

    } else {

        item.quantity = newQty;
        delete item.final_price_override;

    }

    renderCart();

}



function updateCartItemDiscount(idx, val) {

    if (idx < 0 || idx >= cart.length) return;

    let num = parseInt(val);

    if (isNaN(num)) num = 0;

    if (num < 0) num = 0;

    if (num > 40) num = 40;

    cart[idx].discount = num;
    delete cart[idx].final_price_override;

    renderCart();

}



function adjustCartItemDiscount(idx, delta) {

    if (idx < 0 || idx >= cart.length) return;

    let num = cart[idx].discount + delta;

    if (num < 0) num = 0;

    if (num > 40) num = 40;

    cart[idx].discount = num;
    delete cart[idx].final_price_override;

    renderCart();

}



function removeCartItem(idx) {

    if (idx < 0 || idx >= cart.length) return;

    cart.splice(idx, 1);

    renderCart();

    showToastMessage("Товар удален из корзины");

}



function clearCart() {

    cart = [];

    renderCart();

    showToastMessage("Корзина очищена");

}





// --- GLOBAL BULLETPROOF ROLE SWITCH HANDLERS ---

window.handleSelectCashierClick = function() {
    try {
        if (typeof initAudio === 'function') initAudio();
    } catch (e) {}

    // Reset cashier screen
    try {
        scannedProduct = null;
        const placeholderEl = document.getElementById("scanned-product-placeholder");
        const detailsEl = document.getElementById("scanned-product-details");
        if (placeholderEl) placeholderEl.classList.remove("display-none");
        if (detailsEl) detailsEl.classList.add("display-none");
    } catch (e) {}

    const enterCashierScreen = (shift) => {
        showView("view-cashier");
        currentUserRole = 'cashier';
        if (typeof updateShiftUI === 'function') updateShiftUI(shift);
    };

    const showCashierLogin = (cashiers) => {
        const passInp = document.getElementById("cashier-login-password");
        if (passInp) passInp.value = "";
        if (Array.isArray(cashiers) && cashiers.length > 0) {
            if (typeof populateCashierSelect === 'function') populateCashierSelect(cashiers);
            const authModal = document.getElementById("modal-cashier-auth");
            if (authModal) authModal.classList.add("active");
            setTimeout(() => {
                const passInput = document.getElementById("cashier-login-password");
                if (passInput) passInput.focus();
            }, 50);
        } else {
            enterCashierScreen(null);
        }
    };

    // Instant 0ms transition: never freeze button with pointerEvents='none'
    if (preloadedActiveShift) {
        enterCashierScreen(preloadedActiveShift);
    } else if (preloadedCashiers && preloadedCashiers.length > 0) {
        showCashierLogin(preloadedCashiers);
    } else {
        enterCashierScreen(null);
        fetch('/api/shift/active').then(res => res.json()).then(data => {
            if (data && data.success && data.shift) {
                preloadedActiveShift = data.shift;
                updateShiftUI(data.shift);
            }
        }).catch(() => {});
        fetch('/api/cashiers').then(res => res.json()).then(cashiers => {
            if (Array.isArray(cashiers) && cashiers.length > 0) {
                preloadedCashiers = cashiers;
                populateCashierSelect(cashiers);
            }
        }).catch(() => {});
    }
};

window.handleSelectOwnerClick = function() {

    try {

        if (typeof initAudio === 'function') initAudio();

    } catch (e) {}



    if (typeof isLoggedIn !== 'undefined' && isLoggedIn) {

        showView("view-owner");

        if (typeof showTab === 'function') showTab("tab-warehouse");

        currentUserRole = 'owner';

    } else {

        if (typeof openAuthModal === 'function') {

            openAuthModal();

        } else {

            const m = document.getElementById("modal-owner-auth");

            if (m) m.classList.add("active");

        }

    }

};



// --- Event Listeners Setup ---

function setupEventListeners() {

    // Write-off Modal Close & Submit Events

    const btnWriteOffClose = document.getElementById("btn-write-off-close");

    if (btnWriteOffClose) {

        btnWriteOffClose.addEventListener("click", () => {

            document.getElementById("modal-write-off").classList.remove("active");

        });

    }

    const btnWriteOffCancel = document.getElementById("btn-write-off-cancel");

    if (btnWriteOffCancel) {

        btnWriteOffCancel.addEventListener("click", () => {

            document.getElementById("modal-write-off").classList.remove("active");

        });

    }

    const btnWriteOffSubmit = document.getElementById("btn-write-off-submit");

    if (btnWriteOffSubmit) {

        btnWriteOffSubmit.addEventListener("click", () => {

            const qtyInput = document.getElementById("write-off-qty");

            const reasonInput = document.getElementById("write-off-reason");

            

            const quantity = parseInt(qtyInput.value);

            const reason = reasonInput.value.trim();

            

            if (isNaN(quantity) || quantity <= 0) {

                alert("Пожалуйста, введите корректное количество!");

                return;

            }

            if (quantity > currentWriteOffProductStock) {

                alert(`Недостаточно товара на складе! В наличии: ${currentWriteOffProductStock} шт.`);

                return;

            }

            if (!reason) {

                alert("Пожалуйста, укажите причину списания!");

                return;

            }

            

            fetch(`/api/products/${currentWriteOffProductId}/defective`, {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({ quantity, reason })

            })

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    showToastMessage(`Успешно списано ${quantity} шт.`);

                    document.getElementById("modal-write-off").classList.remove("active");

                    loadProducts();

                    loadStats();

                } else {

                    alert(data.message);

                }

            })

            .catch(err => {

                console.error("Defective write-off error:", err);

                alert("Ошибка сети при списании товара.");

            });

        });

    }



    // Product History Close

    const btnHistClose = document.getElementById("btn-product-history-close");

    if (btnHistClose) {

        btnHistClose.addEventListener("click", () => {

            document.getElementById("modal-product-history").classList.remove("active");

        });

    }

    const btnHistCancel = document.getElementById("btn-product-history-cancel");

    if (btnHistCancel) {

        btnHistCancel.addEventListener("click", () => {

            document.getElementById("modal-product-history").classList.remove("active");

        });

    }



    // Audit scan input enter & button listener

    const auditScanInput = document.getElementById("audit-scan-input");

    const btnAuditScanSubmit = document.getElementById("btn-audit-scan-submit");



    const triggerAuditScan = () => {

        if (!auditScanInput) return;

        const code = auditScanInput.value.trim();

        if (code) {

            try {

                if (typeof processBarcodeScan === 'function') {
                    processBarcodeScan(code);
                } else if (typeof handleScanManualSubmit === 'function') {
                    handleScanManualSubmit();
                }

            } catch (err) {

                console.error("Audit scan error:", err);

            }

            auditScanInput.value = "";

        }

        setTimeout(() => {

            if (auditScanInput) auditScanInput.focus();

        }, 50);

    };



    if (auditScanInput) {

        auditScanInput.addEventListener("keydown", (e) => {

            if (e.key === 'Enter' || e.keyCode === 13 || e.which === 13) {

                e.preventDefault();

                triggerAuditScan();

            }

        });

    }

    if (btnAuditScanSubmit) {

        btnAuditScanSubmit.addEventListener("click", (e) => {

            e.preventDefault();

            triggerAuditScan();

        });

    }



    if (typeof setupAuditFilterListeners === 'function') {

        setupAuditFilterListeners();

    }



    // Setup bulk select all checkbox

    const bulkSelectAll = document.getElementById("bulk-select-all");

    if (bulkSelectAll) {

        bulkSelectAll.addEventListener("change", () => {

            if (bulkSelectAll.checked) {

                visibleProductsCache.forEach(p => selectedProductIds.add(p.id));

            } else {

                visibleProductsCache.forEach(p => selectedProductIds.delete(p.id));

            }

            updateSelectionUI();

        });

    }

    // Wish input Enter key handler

    const wishInp = document.getElementById("cashier-wish-input");

    if (wishInp) {

        wishInp.addEventListener("keydown", (e) => {

            if (e.key === 'Enter') {

                e.preventDefault();

                addCustomerWish();

            }

        });

    }

    

    // Global Enter key listener for print barcode label modal

    document.addEventListener("keydown", (e) => {

        if (e.key === 'Enter') {

            const printModal = document.getElementById("modal-print-label");

            if (printModal && printModal.classList.contains("active")) {

                e.preventDefault();

                const printBtn = document.getElementById("btn-print-action");

                if (printBtn) {

                    printBtn.click();

                }

            }

        }

    });



    // Edit sale modal close listeners

    const btnEditSaleClose = document.getElementById("btn-edit-sale-close");

    const btnEditSaleCancel = document.getElementById("btn-edit-sale-cancel");

    const modalEditSale = document.getElementById("modal-edit-sale");

    

    if (btnEditSaleClose && modalEditSale) {

        btnEditSaleClose.addEventListener("click", () => modalEditSale.classList.remove("active"));

    }

    if (btnEditSaleCancel && modalEditSale) {

        btnEditSaleCancel.addEventListener("click", () => modalEditSale.classList.remove("active"));

    }



    // Shift sales detail modal close

    const btnShiftSalesClose1 = document.getElementById("btn-shift-sales-modal-close");

    const btnShiftSalesClose2 = document.getElementById("btn-shift-sales-detail-close-btn");

    const modalShiftSales = document.getElementById("modal-shift-sales-detail");

    

    if (btnShiftSalesClose1 && modalShiftSales) {

        btnShiftSalesClose1.addEventListener("click", () => {

            modalShiftSales.classList.remove("active");

        });

    }

    if (btnShiftSalesClose2 && modalShiftSales) {

        btnShiftSalesClose2.addEventListener("click", () => {

            modalShiftSales.classList.remove("active");

        });

    }



    // Role selection - Wire to global handlers safely

    const btnSelectCashier = document.getElementById("btn-select-cashier");

    if (btnSelectCashier) {

        btnSelectCashier.addEventListener("click", () => window.handleSelectCashierClick());

    }



    const btnSelectOwner = document.getElementById("btn-select-owner");

    if (btnSelectOwner) {

        btnSelectOwner.addEventListener("click", () => window.handleSelectOwnerClick());

    }



    // Back to roles buttons

    const btnCashierBack = document.getElementById("btn-cashier-back");

    if (btnCashierBack) {

        btnCashierBack.addEventListener("click", () => {

            showView("view-role-selection");

            currentUserRole = 'none';

            isLoggedIn = false;

            fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});

        });

    }

    

    // Owner logout

    const btnOwnerLogout = document.getElementById("btn-owner-logout");

    if (btnOwnerLogout) {

        btnOwnerLogout.addEventListener("click", () => {

            fetch('/api/auth/logout', { method: 'POST' })

                .then(res => res.json())

                .then(() => {

                    isLoggedIn = false;

                    showView("view-role-selection");

                    currentUserRole = 'none';

                });

        });

    }



    // Tabs navigation

    document.querySelectorAll(".nav-tab").forEach(tab => {

        tab.addEventListener("click", () => {

            showTab(tab.dataset.tab);

        });

    });



    // Period Toggle listeners in Analytics tab
    document.querySelectorAll(".btn-period").forEach(btn => {
        btn.addEventListener("click", (e) => {
            const period = btn.dataset.period;
            if (period === 'custom') {
                openPeriodPickerModal();
                return;
            }

            document.querySelectorAll(".btn-period").forEach(b => {
                b.classList.remove("active");
                b.style.background = "transparent";
                b.style.color = "var(--text-secondary)";
            });

            btn.classList.add("active");
            btn.style.background = "linear-gradient(135deg, #1a73e8, #7c4dff)";
            btn.style.color = "white";

            const customLabel = document.getElementById("label-period-custom");
            if (customLabel) customLabel.innerText = "Период";
            const badge = document.getElementById("analytics-active-period-badge");
            if (badge) badge.style.display = "none";

            analyticsPeriod = period;
            renderStats();
            if (currentStatsData && typeof renderCharts === 'function') { 
                renderCharts(currentStatsData); 
            }
        });
    });



    // Manual scan button

    document.getElementById("btn-manual-scan").addEventListener("click", () => {

        const input = document.getElementById("manual-scan-input");

        const val = input.value.trim();

        if (val) {

            handleScannedBarcode(val);

            input.value = "";

        }

    });



    // Payment method toggles

    document.querySelectorAll("#cart-payment-methods .discount-btn").forEach(btn => {

        btn.addEventListener("click", (e) => {

            document.querySelectorAll("#cart-payment-methods .discount-btn").forEach(b => b.classList.remove("active"));

            e.currentTarget.classList.add("active");

            selectedPaymentMethod = e.currentTarget.dataset.payment;

            

            const splitBox = document.getElementById("cart-mix-split-box");

            if (selectedPaymentMethod === 'mix') {

                if (splitBox) splitBox.style.display = "block";

                openMixModal();

            } else {

                if (splitBox) splitBox.style.display = "none";

            }

        });

    });



    // Mix modal close & confirm listeners

    const btnMixClose = document.getElementById("btn-mix-modal-close");

    if (btnMixClose) btnMixClose.addEventListener("click", closeMixModal);

    const btnMixCancel = document.getElementById("btn-mix-cancel");

    if (btnMixCancel) btnMixCancel.addEventListener("click", closeMixModal);

    const btnMixConfirm = document.getElementById("btn-confirm-mix-sale");

    if (btnMixConfirm) btnMixConfirm.addEventListener("click", submitMixSale);

    

    // Mix cash input listeners (Modal)

    const mixCashInp = document.getElementById("mix-cash-input");

    if (mixCashInp) {

        mixCashInp.addEventListener("input", () => updateMixCalculations('modal'));

        mixCashInp.addEventListener("keydown", (e) => {

            if (e.key === 'Enter') {

                e.preventDefault();

                submitMixSale();

            }

        });

    }



    // Mix cash input listeners (Inline Box)

    const inlineMixCashInp = document.getElementById("inline-mix-cash-input");

    if (inlineMixCashInp) {

        inlineMixCashInp.addEventListener("input", () => updateMixCalculations('inline'));

        inlineMixCashInp.addEventListener("keydown", (e) => {

            if (e.key === 'Enter') {

                e.preventDefault();

                submitSale();

            }

        });

    }



    // Confirm checkout sale

    document.getElementById("btn-confirm-sale").addEventListener("click", submitSale);



    // Clear cart

    document.getElementById("btn-clear-cart").addEventListener("click", () => {

        clearCart();

    });



    // Auth modal controls

    document.getElementById("btn-auth-modal-close").addEventListener("click", closeAuthModal);

    document.getElementById("btn-auth-cancel").addEventListener("click", closeAuthModal);

    document.getElementById("form-owner-auth").addEventListener("submit", submitOwnerAuth);



    // Warehouse search filters

    const inpType = document.getElementById("filter-prd-type");

    const inpBrand = document.getElementById("filter-prd-brand");

    const inpModel = document.getElementById("filter-prd-model");

    const inpSuffix = document.getElementById("filter-prd-suffix");

    const inpGeneral = document.getElementById("filter-prd-general");



    const onFilterChange = () => {

        filterType = inpType ? inpType.value.toLowerCase().trim() : "";

        filterBrand = inpBrand ? inpBrand.value.toLowerCase().trim() : "";

        filterModel = inpModel ? inpModel.value.toLowerCase().trim() : "";

        filterSuffix = inpSuffix ? inpSuffix.value.toLowerCase().trim() : "";

        filterGeneral = inpGeneral ? inpGeneral.value.toLowerCase().trim() : "";

        renderProductsTable();

    };



    // Cascading datalist triggers for filters context

    const triggerFilterDatalistUpdate = () => updateDynamicDatalists('filter');



    if (inpType) {

        inpType.addEventListener("input", onFilterChange);

        inpType.addEventListener("input", triggerFilterDatalistUpdate);

        inpType.addEventListener("focus", triggerFilterDatalistUpdate);

    }

    if (inpBrand) {

        inpBrand.addEventListener("input", onFilterChange);

        inpBrand.addEventListener("input", triggerFilterDatalistUpdate);

        inpBrand.addEventListener("focus", triggerFilterDatalistUpdate);

    }

    if (inpModel) {

        inpModel.addEventListener("input", onFilterChange);

        inpModel.addEventListener("input", triggerFilterDatalistUpdate);

        inpModel.addEventListener("focus", triggerFilterDatalistUpdate);

    }

    if (inpSuffix) {

        inpSuffix.addEventListener("input", onFilterChange);

        inpSuffix.addEventListener("input", triggerFilterDatalistUpdate);

        inpSuffix.addEventListener("focus", triggerFilterDatalistUpdate);

    }

    if (inpGeneral) {

        inpGeneral.addEventListener("input", onFilterChange);

    }



    // Cascading datalist triggers for Add Product context

    const addTypeEl = document.getElementById("new-prd-type");

    const addBrandEl = document.getElementById("new-prd-brand");

    const addModelEl = document.getElementById("new-prd-model");

    const addSuffixEl = document.getElementById("new-prd-suffix");



    const triggerAddDatalistUpdate = () => updateDynamicDatalists('add');



    if (addTypeEl) {

        addTypeEl.addEventListener("input", triggerAddDatalistUpdate);

        addTypeEl.addEventListener("focus", triggerAddDatalistUpdate);

    }

    if (addBrandEl) {

        addBrandEl.addEventListener("input", triggerAddDatalistUpdate);

        addBrandEl.addEventListener("focus", triggerAddDatalistUpdate);

    }

    if (addModelEl) {

        addModelEl.addEventListener("input", triggerAddDatalistUpdate);

        addModelEl.addEventListener("focus", triggerAddDatalistUpdate);

    }

    if (addSuffixEl) {

        addSuffixEl.addEventListener("input", triggerAddDatalistUpdate);

        addSuffixEl.addEventListener("focus", triggerAddDatalistUpdate);

    }



    const whSearch = document.getElementById("warehouse-search");

    if (whSearch) {

        whSearch.addEventListener("input", (e) => {

            filterGeneral = e.target.value.toLowerCase().trim();

            renderProductsTable();

        });

    }



    // Product form submission

    document.getElementById("form-add-product").addEventListener("submit", submitAddProduct);



    // Edit Modal close

    document.getElementById("btn-edit-modal-close").addEventListener("click", closeEditModal);

    document.getElementById("btn-edit-cancel").addEventListener("click", closeEditModal);

    document.getElementById("form-edit-product").addEventListener("submit", submitEditProduct);



    // Shutdown System

    document.getElementById("btn-shutdown-system").addEventListener("click", () => {

        if (confirm("Вы уверены, что хотите полностью выключить CRM-систему?\nФоновый процесс сервера будет остановлен.")) {

            fetch('/api/app/shutdown', { method: 'POST' })

                .then(res => res.json())

                .then(data => {

                    if (data.success) {

                        alert(data.message);

                        document.body.innerHTML = `

                            <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100vh; background:#121212; color:#fff; font-family:sans-serif; text-align:center; padding: 20px;">

                                <svg viewBox="0 0 24 24" width="64" height="64" stroke="#ff3d00" stroke-width="2" fill="none" style="margin-bottom:20px;"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path><line x1="12" y1="2" x2="12" y2="12"></line></svg>

                                <h2 style="font-size:1.8rem; margin-bottom:10px;">CRM система выключена</h2>

                                <p style="color:#888; font-size:1rem; max-width:400px; line-height:1.5;">Фоновый сервер остановлен. Теперь вы можете безопасно закрыть эту вкладку или окно браузера.</p>

                            </div>

                        `;

                    } else {

                        alert(data.message);

                    }

                })

                .catch(err => {

                    // Since server shut down, request might fail/cancel immediately - that's expected

                    document.body.innerHTML = `

                        <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100vh; background:#121212; color:#fff; font-family:sans-serif; text-align:center; padding: 20px;">

                            <svg viewBox="0 0 24 24" width="64" height="64" stroke="#ff3d00" stroke-width="2" fill="none" style="margin-bottom:20px;"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path><line x1="12" y1="2" x2="12" y2="12"></line></svg>

                            <h2 style="font-size:1.8rem; margin-bottom:10px;">CRM система выключена</h2>

                            <p style="color:#888; font-size:1rem; max-width:400px; line-height:1.5;">Фоновый сервер успешно остановлен. Теперь вы можете безопасно закрыть эту вкладку или окно браузера.</p>

                        </div>

                    `;

                });

        }

    });



    // Print Modal close

    document.getElementById("btn-print-modal-close").addEventListener("click", closePrintModal);

    document.getElementById("btn-print-cancel").addEventListener("click", closePrintModal);

    document.getElementById("btn-print-action").addEventListener("click", () => {

        if (!currentPrintProduct) {

            closePrintModal();

            return;

        }

        

        const countInput = document.getElementById("print-label-count");
        const count = Math.max(1, countInput ? (parseInt(countInput.value) || 1) : 1);
        const sizeSelect = document.getElementById("print-label-size-select");
        const labelSize = sizeSelect ? sizeSelect.value : (currentPrinterSettings.label_size || '30x20');
        const printBtn = document.getElementById("btn-print-action");

        printBtn.disabled = true;
        printBtn.innerText = "Печать...";

        let labelPkg = null;
        try {
            labelPkg = generateLabelPackage(
                currentPrintProduct.barcode,
                currentPrintProduct.name,
                currentPrintProduct.price,
                labelSize,
                count,
                currentPrinterSettings.barcode_stretch !== false
            );
        } catch (e) {
            console.warn("Failed to generate label package:", e);
        }

        const printerSelect = document.getElementById("print-modal-printer-select");
        const chosenPrinter = printerSelect ? printerSelect.value : (currentPrinterSettings.printer_name || '');
        const isNetwork = (chosenPrinter === 'easy_crm_network');
        const senderLabel = currentPrinterSettings.host_name || (window.location.hostname && window.location.hostname !== '127.0.0.1' ? window.location.hostname : 'Сотрудник');

        fetch('/api/print', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                barcode: currentPrintProduct.barcode,
                name: currentPrintProduct.name,
                price: currentPrintProduct.price,
                count: count,
                label_size: labelSize,
                printer_name: chosenPrinter,
                is_network: isNetwork,
                sender_name: senderLabel,
                barcode_stretch: currentPrinterSettings.barcode_stretch !== false,
                image_base64: labelPkg ? labelPkg.dataUrl : "",
                tspl_raw: labelPkg ? labelPkg.tsplRaw : ""
            })
        })
        .then(res => res.json())
        .then(data => {
            printBtn.disabled = false;
            printBtn.innerText = "Распечатать";
            if (data.success) {
                if (data.queued) {
                    showToastMessage(`📡 Отправлено на кассовый принтер (${count} шт.)! Задание #${data.job_id || ''} в очереди.`);
                } else {
                    showToastMessage(`Отправлено на принтер (${count} шт.)!`);
                }
                refreshNetworkPrintStatus();
                closePrintModal();
            } else {
                alert(data.message || "Ошибка печати");
            }
        })
        .catch(err => {
            printBtn.disabled = false;
            printBtn.innerText = "Распечатать";
            console.error("Print error:", err);
            alert("Ошибка сети при отправке на печать.");
        });

    });



    // Analytics Detail Modal close

    const closeDetailModal = () => {

        document.getElementById("modal-analytics-detail").classList.remove("active");

    };

    document.getElementById("btn-analytics-detail-close").addEventListener("click", closeDetailModal);

    document.getElementById("btn-analytics-detail-close-btn").addEventListener("click", closeDetailModal);



    // Widget card click actions

    document.getElementById("card-revenue").addEventListener("click", () => openAnalyticsDetailModal("revenue"));

    document.getElementById("card-items-sold").addEventListener("click", () => openAnalyticsDetailModal("items-sold"));

    document.getElementById("card-net-profit").addEventListener("click", () => openAnalyticsDetailModal("net-profit"));

    document.getElementById("card-stock-valuation").addEventListener("click", () => openAnalyticsDetailModal("stock-valuation"));

    document.getElementById("card-shift-earnings").addEventListener("click", () => openAnalyticsDetailModal("shift-earnings"));

    document.getElementById("card-out-of-stock").addEventListener("click", () => openAnalyticsDetailModal("out-of-stock"));

    document.getElementById("card-total-products").addEventListener("click", () => openAnalyticsDetailModal("total-products"));



    // Gemini voice button event

    const voiceBtn = document.getElementById("btn-owner-voice");

    if (voiceBtn) {

        voiceBtn.addEventListener("click", toggleListening);

    }



    // Google Drive Sync tab listeners

    const gdriveForm = document.getElementById("form-gdrive-settings");

    if (gdriveForm) {

        gdriveForm.addEventListener("submit", saveGDriveSettings);

    }

    const gdriveAuthBtn = document.getElementById("btn-gdrive-auth");

    if (gdriveAuthBtn) {

        gdriveAuthBtn.addEventListener("click", authorizeGDrive);

    }

    const gdriveSyncBtn = document.getElementById("btn-gdrive-sync-now");

    if (gdriveSyncBtn) {

        gdriveSyncBtn.addEventListener("click", syncGDriveNow);

    }

    const gdriveBackupBtn = document.getElementById("btn-gdrive-backup-now");

    if (gdriveBackupBtn) {

        gdriveBackupBtn.addEventListener("click", backupGDriveNow);

    }

    const gdriveRestoreBtn = document.getElementById("btn-gdrive-restore");

    if (gdriveRestoreBtn) {

        gdriveRestoreBtn.addEventListener("click", restoreGDriveBackup);

    }



    // Shift controls listeners

    const btnShiftAction = document.getElementById("btn-shift-action");

    if (btnShiftAction) {

        btnShiftAction.addEventListener("click", handleShiftActionClick);

    }

    document.getElementById("btn-shift-open-close").addEventListener("click", () => document.getElementById("modal-shift-open").classList.remove("active"));

    document.getElementById("btn-shift-open-cancel").addEventListener("click", () => document.getElementById("modal-shift-open").classList.remove("active"));

    document.getElementById("form-shift-open").addEventListener("submit", submitShiftOpen);



    document.getElementById("btn-shift-close-close").addEventListener("click", () => document.getElementById("modal-shift-close").classList.remove("active"));

    document.getElementById("btn-shift-close-cancel").addEventListener("click", () => document.getElementById("modal-shift-close").classList.remove("active"));

    document.getElementById("form-shift-close").addEventListener("submit", submitShiftClose);



    // Cashier auth modal controls

    const cashierAuthClose = document.getElementById("btn-cashier-auth-close");

    if (cashierAuthClose) cashierAuthClose.addEventListener("click", () => document.getElementById("modal-cashier-auth").classList.remove("active"));

    const cashierAuthCancel = document.getElementById("btn-cashier-auth-cancel");

    if (cashierAuthCancel) cashierAuthCancel.addEventListener("click", () => document.getElementById("modal-cashier-auth").classList.remove("active"));

    const formCashierAuth = document.getElementById("form-cashier-auth");

    if (formCashierAuth) {

        formCashierAuth.addEventListener("submit", (e) => {

            e.preventDefault();

            const rawCashierId = document.getElementById("cashier-login-select").value;
            const cashier_id = parseInt(rawCashierId, 10);
            const password = document.getElementById("cashier-login-password").value;

            if (!Number.isFinite(cashier_id)) {
                alert("Выберите кассира из списка.");
                return;
            }

            const btnSubmit = formCashierAuth.querySelector("button[type='submit']");

            if (btnSubmit) {

                btnSubmit.disabled = true;

                btnSubmit.innerText = "Вход...";

            }

            fetch('/api/auth/cashier_login', {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({ cashier_id, password })

            })

            .then(async res => {

                const data = await res.json().catch(() => null);

                if (data && typeof data.success !== 'undefined') {

                    return data;

                }

                if (!res.ok) {

                    throw new Error(`HTTP ${res.status}`);

                }

                return data || {};

            })

            .then(data => {

                if (btnSubmit) {

                    btnSubmit.disabled = false;

                    btnSubmit.innerText = "Войти";

                }

                if (data.success) {

                    document.getElementById("modal-cashier-auth").classList.remove("active");

                    document.getElementById("cashier-login-password").value = '';

                    showView("view-cashier");

                    currentUserRole = 'cashier';

                    checkActiveShiftStatus();

                    showToastMessage(data.message);

                } else {

                    alert(data.message || "Неверный пароль или PIN-код кассира.");

                }

            })

            .catch(err => {

                if (btnSubmit) {

                    btnSubmit.disabled = false;

                    btnSubmit.innerText = "Войти";

                }

                console.error("Cashier login error:", err);

                alert("Ошибка сети или сервера при входе кассира.");

            });

        });

    }



    // Settings Owner Password change listener

    const formOwnerPassword = document.getElementById("form-change-owner-password");

    if (formOwnerPassword) {

        formOwnerPassword.addEventListener("submit", (e) => {

            e.preventDefault();

            const old_password = document.getElementById("owner-old-password").value;

            const new_password = document.getElementById("owner-new-password").value;

            const confirm_password = document.getElementById("owner-confirm-password").value;

            fetch('/api/auth/change_owner_password', {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({ old_password, new_password, confirm_password })

            })

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    showToastMessage("Пароль владельца успешно изменен!");

                    document.getElementById("owner-old-password").value = '';

                    document.getElementById("owner-new-password").value = '';

                    document.getElementById("owner-confirm-password").value = '';

                } else {

                    alert(data.message);

                }

            })

            .catch(err => {

                console.error("Owner password change error:", err);

                alert("Ошибка сети при изменении пароля.");

            });

        });

    }



    // Settings Add Cashier listener

    const formAddCashier = document.getElementById("form-add-cashier");

    if (formAddCashier) {

        formAddCashier.addEventListener("submit", (e) => {

            e.preventDefault();

            const name = document.getElementById("cashier-name").value;

            const email = document.getElementById("cashier-email").value;

            const password = document.getElementById("cashier-password").value;

            fetch('/api/cashiers', {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({ name, email, password })

            })

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    showToastMessage("Кассир успешно добавлен!");

                    document.getElementById("cashier-name").value = '';

                    document.getElementById("cashier-email").value = '';

                    document.getElementById("cashier-password").value = '';

                    loadCashiersList();

                } else {

                    alert(data.message);

                }

            })

            .catch(err => {

                console.error("Add cashier error:", err);

                alert("Ошибка сети при добавлении кассира.");

            });

        });

    }



    // Restock modal cancel/close listeners

    const btnRestockClose = document.getElementById("btn-restock-modal-close");

    if (btnRestockClose) btnRestockClose.addEventListener("click", () => document.getElementById("modal-restock-product").classList.remove("active"));

    const btnRestockCancel = document.getElementById("btn-restock-cancel");

    if (btnRestockCancel) btnRestockCancel.addEventListener("click", () => document.getElementById("modal-restock-product").classList.remove("active"));



    // Form restock product submit listener

    const formRestockProduct = document.getElementById("form-restock-product");

    if (formRestockProduct) {

        formRestockProduct.addEventListener("submit", (e) => {

            e.preventDefault();

            const id = document.getElementById("restock-prd-id").value;

            const quantity = parseInt(document.getElementById("restock-quantity").value);

            const purchase_price = parseFloat(document.getElementById("restock-purchase-price").value);

            const supplier = document.getElementById("restock-supplier").value;

            const status = document.getElementById("restock-payment-status").value;



            fetch(`/api/products/${id}/restock`, {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({ quantity, purchase_price, supplier, status })

            })

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    document.getElementById("modal-restock-product").classList.remove("active");

                    showToastMessage(`Успешно пополнено на ${quantity} шт.`);

                    loadProducts();

                    loadStats();



                    // Offer to print stickers

                    setTimeout(() => {

                        if (confirm(`Товар успешно добавлен! Хотите распечатать этикетки для добавленного количества (${quantity} шт.)?`)) {

                            openPrintModal(data.product, quantity);

                        }

                    }, 100);

                } else {

                    alert(data.message);

                }

            })

            .catch(err => {

                console.error("Restock error:", err);

                alert("Ошибка сети при пополнении товара.");

            });

        });

    }



    // Add Expense listener

    const formAddExpense = document.getElementById("form-add-expense");

    if (formAddExpense) {

        formAddExpense.addEventListener("submit", (e) => {

            e.preventDefault();

            const amount = parseFloat(document.getElementById("expense-amount").value);

            const category = document.getElementById("expense-category").value;

            const description = document.getElementById("expense-description").value;



            fetch('/api/expenses', {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({ amount, category, description })

            })

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    showToastMessage("Расход успешно сохранен!");

                    document.getElementById("expense-amount").value = "";

                    document.getElementById("expense-description").value = "";

                    loadExpenses();

                    loadStats();

                } else {

                    alert(data.message);

                }

            })

            .catch(err => {

                console.error("Add expense error:", err);

                alert("Ошибка сети при записи расхода.");

            });

        });

    }

}



// --- Auth Modal Code ---

function openAuthModal() {

    const modal = document.getElementById("modal-owner-auth");

    const title = document.getElementById("auth-modal-title");

    const desc = document.getElementById("auth-modal-description");

    const passLabel = document.getElementById("auth-password-label");

    const submitBtn = document.getElementById("btn-auth-submit");

    

    document.getElementById("owner-auth-password").value = "";

    

    if (setupComplete) {

        title.innerText = "Вход в панель владельца";

        desc.innerText = "Введите пароль для доступа к управлению складом и аналитике.";

        passLabel.innerText = "Пароль владельца";

        submitBtn.innerText = "Войти";

    } else {

        title.innerText = "Настройка пароля владельца";

        desc.innerText = "Это первый запуск приложения. Пожалуйста, придумайте и введите пароль владельца для доступа к складу.";

        passLabel.innerText = "Придумайте пароль";

        submitBtn.innerText = "Установить пароль и войти";

    }

    

    modal.classList.add("active");

    document.getElementById("owner-auth-password").focus();

}



function closeAuthModal() {

    document.getElementById("modal-owner-auth").classList.remove("active");

}



function submitOwnerAuth(e) {

    e.preventDefault();

    const password = document.getElementById("owner-auth-password").value.trim();

    const btnSubmit = document.getElementById("btn-auth-submit");

    if (btnSubmit) {

        btnSubmit.disabled = true;

        btnSubmit.innerText = "Вход...";

    }

    

    const url = setupComplete ? '/api/auth/login' : '/api/auth/setup';

    

    fetch(url, {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ password })

    })

    .then(res => res.json())

    .then(data => {

        if (btnSubmit) {

            btnSubmit.disabled = false;

            btnSubmit.innerText = setupComplete ? "Войти" : "Установить пароль и войти";

        }

        if (data.success) {

            isLoggedIn = true;

            setupComplete = true; // Setup is complete if we just registered

            closeAuthModal();

            showView("view-owner");

            showTab("tab-warehouse");

            currentUserRole = 'owner';

        } else {

            alert(data.message);

        }

    })

    .catch(err => {

        if (btnSubmit) {

            btnSubmit.disabled = false;

            btnSubmit.innerText = setupComplete ? "Войти" : "Установить пароль и войти";

        }

        console.error("Auth error:", err);

        alert("Ошибка сервера при аутентификации.");

    });

}



// --- Checkout Sale ---

function submitSale() {
    if (isCheckoutInProgress) {
        console.warn("Продажа уже оформляется, повторный клик заблокирован.");
        return;
    }
    if (cart.length === 0) {

        showToastMessage("Корзина пуста! Отсканируйте товары.");

        alert("Корзина пуста! Отсканируйте товары перед оформлением.");

        return;

    }

    

    if (!activeShift) {

        alert("Смена не открыта! Откройте смену, чтобы проводить продажи.");

        showToastMessage("Ошибка: Смена закрыта");

        return;

    }

    

    if (selectedPaymentMethod === 'mix') {

        let total = 0;

        cart.forEach(item => {

            const origPrice = parseFloat(item.product.price) || 0;

            const discount = parseFloat(item.discount) || 0;

            const qty = parseInt(item.quantity) || 1;

            total += Math.round(origPrice * (1 - discount / 100)) * qty;

        });



        const cashInp = document.getElementById("mix-cash-input");

        const inlineCashInp = document.getElementById("inline-mix-cash-input");

        

        let cash = 0;

        if (cashInp && cashInp.value) {

            cash = parseFloat(cashInp.value) || 0;

        } else if (inlineCashInp && inlineCashInp.value) {

            cash = parseFloat(inlineCashInp.value) || 0;

        }



        if (cash < 0) cash = 0;

        if (cash > total) cash = total;

        const card = Math.max(0, total - cash);



        closeMixModal();

        executeCheckoutSale('mix', cash, card);

        return;

    }

    

    executeCheckoutSale(selectedPaymentMethod, 0, 0);

}



function openMixModal() {

    // 1. Highlight Mix payment button in UI & show inline box

    document.querySelectorAll("#cart-payment-methods .discount-btn").forEach(b => {

        if (b.dataset.payment === 'mix') {

            b.classList.add("active");

        } else {

            b.classList.remove("active");

        }

    });

    selectedPaymentMethod = 'mix';



    const splitBox = document.getElementById("cart-mix-split-box");

    if (splitBox) splitBox.style.display = "block";



    let totalFinal = 0;

    cart.forEach(item => {

        const origPrice = parseFloat(item.product.price) || 0;

        const discount = parseFloat(item.discount) || 0;

        const qty = parseInt(item.quantity) || 1;

        const finalPrice = Math.round(origPrice * (1 - discount / 100));

        totalFinal += finalPrice * qty;

    });

    

    const modal = document.getElementById("modal-mix-payment");

    const totalEl = document.getElementById("mix-modal-total-display");

    const cardEl = document.getElementById("mix-modal-card-display");

    const cashInp = document.getElementById("mix-cash-input");

    const inlineCashInp = document.getElementById("inline-mix-cash-input");

    const inlineCardEl = document.getElementById("inline-mix-card-display");



    if (totalEl) {

        totalEl.innerText = `${formatCurrency(totalFinal)} сум`;

        totalEl.dataset.total = totalFinal;

    }

    if (cardEl) cardEl.innerText = `${formatCurrency(totalFinal)} сум`;

    if (inlineCardEl) inlineCardEl.innerText = `${formatCurrency(totalFinal)} сум`;

    

    if (cart.length === 0) {

        showToastMessage("Сначала добавьте товары в корзину!");

        return;

    }



    if (modal) {

        modal.classList.add("active");

        modal.style.display = "flex";

    }

    

    setTimeout(() => {

        if (cashInp) {

            cashInp.focus();

            cashInp.select();

        } else if (inlineCashInp) {

            inlineCashInp.focus();

            inlineCashInp.select();

        }

    }, 150);

}



function closeMixModal() {

    const modal = document.getElementById("modal-mix-payment");

    if (modal) {

        modal.classList.remove("active");

        modal.style.display = "none";

    }

    const input = document.getElementById("manual-scan-input");

    if (!isMobileTouchDevice() && input) input.focus();

}



    

function updateMixCalculations(source = 'modal') {

    let total = 0;

    cart.forEach(item => {

        const origPrice = parseFloat(item.product.price) || 0;

        const discount = parseFloat(item.discount) || 0;

        const qty = parseInt(item.quantity) || 1;

        total += Math.round(origPrice * (1 - discount / 100)) * qty;

    });



    const cashInp = document.getElementById("mix-cash-input");

    const cardEl = document.getElementById("mix-modal-card-display");

    const inlineCashInp = document.getElementById("inline-mix-cash-input");

    const inlineCardEl = document.getElementById("inline-mix-card-display");



    let cash = 0;

    if (source === 'inline' && inlineCashInp) {

        cash = parseFloat(inlineCashInp.value) || 0;

    } else if (cashInp) {

        cash = parseFloat(cashInp.value) || 0;

    }

    

    if (cash < 0) cash = 0;

    if (cash > total) {

        cash = total;

        if (cashInp) cashInp.value = total;

        if (inlineCashInp) inlineCashInp.value = total;

    }

    

    const card = Math.max(0, total - cash);



    if (cashInp && source !== 'modal') cashInp.value = cash > 0 ? cash : "";

    if (inlineCashInp && source !== 'inline') inlineCashInp.value = cash > 0 ? cash : "";

    if (cardEl) cardEl.innerText = `${formatCurrency(card)} сум`;

    if (inlineCardEl) inlineCardEl.innerText = `${formatCurrency(card)} сум`;

}



function setMixCashPreset(ratio) {

    let total = 0;

    cart.forEach(item => {

        const origPrice = parseFloat(item.product.price) || 0;

        const discount = parseFloat(item.discount) || 0;

        const qty = parseInt(item.quantity) || 1;

        total += Math.round(origPrice * (1 - discount / 100)) * qty;

    });



    const cashInp = document.getElementById("mix-cash-input");

    const inlineCashInp = document.getElementById("inline-mix-cash-input");

    const cash = Math.round(total * ratio);

    

    if (cashInp) cashInp.value = cash > 0 ? cash : (ratio === 0 ? "0" : "");

    if (inlineCashInp) inlineCashInp.value = cash > 0 ? cash : (ratio === 0 ? "0" : "");

    

    updateMixCalculations('modal');

}



function submitMixSale() {
    if (isCheckoutInProgress) {
        console.warn("Смешанная продажа уже оформляется, повторный клик заблокирован.");
        return;
    }
    let total = 0;

    cart.forEach(item => {

        const origPrice = parseFloat(item.product.price) || 0;

        const discount = parseFloat(item.discount) || 0;

        const qty = parseInt(item.quantity) || 1;

        total += Math.round(origPrice * (1 - discount / 100)) * qty;

    });



    const cashInp = document.getElementById("mix-cash-input");

    const inlineCashInp = document.getElementById("inline-mix-cash-input");

    

    let cash = 0;

    if (cashInp && cashInp.value) {

        cash = parseFloat(cashInp.value) || 0;

    } else if (inlineCashInp && inlineCashInp.value) {

        cash = parseFloat(inlineCashInp.value) || 0;

    }



    if (cash < 0) cash = 0;

    if (cash > total) cash = total;

    const card = Math.max(0, total - cash);

    

    closeMixModal();

    executeCheckoutSale('mix', cash, card);

}



// Global scope window assignments

window.openMixModal = openMixModal;

window.closeMixModal = closeMixModal;

window.updateMixCalculations = updateMixCalculations;

window.setMixCashPreset = setMixCashPreset;

window.submitMixSale = submitMixSale;



function executeCheckoutSale(paymentMethod, mixCash = 0, mixCard = 0) {
    if (cart.length === 0) return;
    if (isCheckoutInProgress) {
        console.warn("Продажа уже выполняется, повторный вызов заблокирован.");
        return;
    }
    isCheckoutInProgress = true;

    // Visual button locking to prevent double-clicks
    const btnConfirm = document.getElementById("btn-confirm-sale");
    const btnMixConfirm = document.getElementById("btn-confirm-mix-sale");
    const origBtnHtml = btnConfirm ? btnConfirm.innerHTML : '';
    const origMixHtml = btnMixConfirm ? btnMixConfirm.innerHTML : '';

    if (btnConfirm) {
        btnConfirm.disabled = true;
        btnConfirm.style.pointerEvents = 'none';
        btnConfirm.style.opacity = '0.65';
        btnConfirm.innerHTML = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> ⏳ Оформление продажи...';
    }
    if (btnMixConfirm) {
        btnMixConfirm.disabled = true;
        btnMixConfirm.style.pointerEvents = 'none';
        btnMixConfirm.style.opacity = '0.65';
        btnMixConfirm.innerHTML = '⏳ Оформление...';
    }

    const unlockButtons = () => {
        isCheckoutInProgress = false;
        if (btnConfirm) {
            btnConfirm.disabled = false;
            btnConfirm.style.pointerEvents = 'auto';
            btnConfirm.style.opacity = '1';
            btnConfirm.innerHTML = origBtnHtml;
        }
        if (btnMixConfirm) {
            btnMixConfirm.disabled = false;
            btnMixConfirm.style.pointerEvents = 'auto';
            btnMixConfirm.style.opacity = '1';
            btnMixConfirm.innerHTML = origMixHtml;
        }
    };

    const requestId = "req_" + Date.now() + "_" + Math.random().toString(36).substring(2, 9);
    const checkoutData = {
        request_id: requestId,
        payment_method: paymentMethod,
        mix_cash: mixCash,
        mix_card: mixCard,
        items: cart.map(item => {
            const payloadItem = {
                barcode: (item.product.barcode ? item.product.barcode.split(',')[0].trim() : ''),
                quantity: item.quantity,
                discount_percent: item.discount
            };
            if (item.final_price_override && item.final_price_override > 0) {
                payloadItem.final_price = item.final_price_override;
            }
            return payloadItem;
        })
    };

    fetch('/api/sales', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(checkoutData)
    })
    .then(res => res.json())
    .then(data => {
        if (data.success) {
            playSuccessBeep();

            // 1. Instant 0ms optimistic render: display new sale items immediately
            if (data.sales && data.sales.length > 0) {
                data.sales.forEach(sale => {
                    if (!sessionSales.some(existing => existing.id === sale.id)) {
                        sessionSales.unshift(sale);
                    }
                });
            } else if (data.sale) {
                if (!sessionSales.some(existing => existing.id === data.sale.id)) {
                    sessionSales.unshift(data.sale);
                }
            }
            renderSessionSales();

            // 2. Background sync from server to verify and reconcile
            fetch('/api/shift/sales')
                .then(r => r.json())
                .then(sData => {
                    if (sData.success) {
                        sessionSales = sData.sales || [];
                        sessionServices = sData.services || [];
                        sessionExpenses = sData.expenses || [];
                        renderSessionSales();
                    }
                })
                .catch(() => {});

            // Reset cart
            cart = [];
            renderCart();

            // Toast notification
            showToastMessage("Продажа успешно проведена!");

            // Re-sync all analytics and products in the background
            loadStats();
            loadProducts();
            if (typeof loadChartsData === 'function') {
                loadChartsData();
            }
        } else {
            playErrorBuzz();
            alert(data.message);
        }
    })
    .catch(err => {
        playErrorBuzz();
        console.error("Checkout error:", err);
        alert("Ошибка сети при проведении продажи.");
    })
    .finally(() => {
        // Unlock after 1.2s debounce buffer to absorb fast multi-clicks
        setTimeout(unlockButtons, 1200);
    });
}

function openCashierServiceModal() {
    const modal = document.getElementById('modal-cashier-service');
    if (modal) {
        modal.classList.add('active');
        const amountInput = document.getElementById('cashier-service-amount');
        if (amountInput) setTimeout(() => amountInput.focus(), 80);
    }
}

function closeCashierServiceModal() {
    const modal = document.getElementById('modal-cashier-service');
    if (modal) modal.classList.remove('active');
}

function openCashierExpenseModal() {
    const modal = document.getElementById('modal-cashier-expense');
    if (modal) {
        modal.classList.add('active');
        const amountInput = document.getElementById('cashier-expense-amount');
        if (amountInput) setTimeout(() => amountInput.focus(), 80);
    }
}

function closeCashierExpenseModal() {
    const modal = document.getElementById('modal-cashier-expense');
    if (modal) modal.classList.remove('active');
}

document.addEventListener('click', function(e) {
    if (e.target && e.target.classList && e.target.classList.contains('modal-backdrop')) {
        if (e.target.id === 'modal-cashier-service') closeCashierServiceModal();
        if (e.target.id === 'modal-cashier-expense') closeCashierExpenseModal();
    }
});

document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
        const srv = document.getElementById('modal-cashier-service');
        if (srv && srv.classList.contains('active')) closeCashierServiceModal();
        const exp = document.getElementById('modal-cashier-expense');
        if (exp && exp.classList.contains('active')) closeCashierExpenseModal();
    }
});

function toggleCashierDropdown(bodyId) {

    const bodyEl = document.getElementById(bodyId);

    if (!bodyEl) return;

    const isVisible = bodyEl.style.display !== 'none';

    bodyEl.style.display = isVisible ? 'none' : 'block';

    

    // Toggle chevron

    if (bodyId === 'cashier-services-body') {

        const chev = document.getElementById('cashier-services-chevron');

        if (chev) chev.style.transform = isVisible ? 'rotate(-90deg)' : 'rotate(0deg)';

    } else if (bodyId === 'cashier-expenses-body') {

        const chev = document.getElementById('cashier-expenses-chevron');

        if (chev) chev.style.transform = isVisible ? 'rotate(-90deg)' : 'rotate(0deg)';

    }

}



function handleServicePresetChange(val) {

    const customContainer = document.getElementById('cashier-service-custom-name-container');

    const amountInput = document.getElementById('cashier-service-amount');

    const select = document.getElementById('cashier-service-preset');

    

    if (val === 'custom') {

        if (customContainer) customContainer.style.display = 'block';

        if (amountInput && (!amountInput.value || amountInput.value === '0')) amountInput.value = '';

        const customName = document.getElementById('cashier-service-custom-name');

        if (customName) customName.focus();

    } else if (val) {

        if (customContainer) customContainer.style.display = 'none';

        const selectedOpt = select.options[select.selectedIndex];

        const price = selectedOpt ? selectedOpt.getAttribute('data-price') : 0;

        if (amountInput && price) amountInput.value = price;

    } else {

        if (customContainer) customContainer.style.display = 'none';

    }

}



function setServicePaymentMethod(method) {

    selectedServicePaymentMethod = method;

    document.querySelectorAll('.cashier-srv-pay-btn').forEach(btn => {

        if (btn.getAttribute('data-method') === method) {

            btn.classList.add('active');

            if (method === 'cash') {

                btn.style.background = 'rgba(0, 230, 118, 0.2)';

                btn.style.borderColor = '#00e676';

            } else if (method === 'card') {

                btn.style.background = 'rgba(0, 229, 255, 0.2)';

                btn.style.borderColor = '#00e5ff';

            } else {

                btn.style.background = 'rgba(255, 235, 59, 0.2)';

                btn.style.borderColor = '#ffeb3b';

            }

            btn.style.color = '#fff';

        } else {

            btn.classList.remove('active');

            btn.style.background = 'transparent';

            btn.style.borderColor = 'var(--border-color)';

            btn.style.color = 'var(--text-secondary)';

        }

    });

}



function submitCashierService(e) {

    e.preventDefault();

    if (!activeShift) {

        alert("Смена не открыта! Пожалуйста, откройте смену в кассе.");

        return;

    }

    

    const preset = document.getElementById('cashier-service-preset').value;

    let serviceName = '';

    if (preset === 'custom') {

        serviceName = (document.getElementById('cashier-service-custom-name').value || '').trim();

    } else if (preset) {

        serviceName = preset;

    } else {

        alert("Пожалуйста, выберите услугу или укажите свое название.");

        return;

    }

    

    if (!serviceName) {

        alert("Пожалуйста, введите название услуги!");

        return;

    }

    

    const amount = parseFloat(document.getElementById('cashier-service-amount').value) || 0;

    if (amount <= 0) {

        alert("Сумма услуги должна быть больше нуля!");

        return;

    }

    

    fetch('/api/shift/services', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({

            name: serviceName,

            amount: amount,

            payment_method: selectedServicePaymentMethod

        })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            playSuccessBeep();

            showToastMessage(data.message || "Услуга успешно добавлена (+ в кассу)!");

            closeCashierServiceModal();

            if (data.service) {

                sessionServices.unshift(data.service);

            }

            // Reset form

            document.getElementById('cashier-service-preset').value = '';

            document.getElementById('cashier-service-amount').value = '';

            const customName = document.getElementById('cashier-service-custom-name');

            if (customName) customName.value = '';

            const customContainer = document.getElementById('cashier-service-custom-name-container');

            if (customContainer) customContainer.style.display = 'none';

            setServicePaymentMethod('cash');

            

            renderSessionSales();

        } else {

            playErrorBuzz();

            alert(data.message);

        }

    })

    .catch(err => {

        playErrorBuzz();

        console.error("Error adding service:", err);

        alert("Ошибка сети при добавлении услуги.");

    });

}



function deleteSessionService(serviceId) {

    if (!confirm("Вы уверены, что хотите отменить эту услугу и вычесть её из смены?")) return;

    

    fetch(`/api/shift/services/${serviceId}`, { method: 'DELETE' })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            sessionServices = sessionServices.filter(s => s.id !== serviceId);

            showToastMessage("Услуга отменена");

            renderSessionSales();

        } else {

            alert(data.message);

        }

    })

    .catch(err => {

        console.error("Error deleting service:", err);

        alert("Ошибка сети при отмене услуги.");

    });

}



function handleExpenseCategoryChange(val) {

    const customContainer = document.getElementById('cashier-expense-custom-category-container');

    if (val === 'custom') {

        if (customContainer) customContainer.style.display = 'block';

        const customCat = document.getElementById('cashier-expense-custom-category');

        if (customCat) customCat.focus();

    } else {

        if (customContainer) customContainer.style.display = 'none';

    }

}



function submitCashierExpense(e) {

    e.preventDefault();

    if (!activeShift) {

        alert("Смена не открыта! Пожалуйста, откройте смену в кассе.");

        return;

    }

    

    const categorySelect = document.getElementById('cashier-expense-category').value;

    let category = categorySelect;

    if (categorySelect === 'custom') {

        category = (document.getElementById('cashier-expense-custom-category').value || '').trim() || 'Прочий расход';

    }

    

    const amount = parseFloat(document.getElementById('cashier-expense-amount').value) || 0;

    if (amount <= 0) {

        alert("Сумма расхода должна быть больше нуля!");

        return;

    }

    

    const description = (document.getElementById('cashier-expense-desc').value || '').trim();

    

    fetch('/api/shift/expenses', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({

            category: category,

            amount: amount,

            description: description

        })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            playSuccessBeep();

            showToastMessage(data.message || "Расход списан из кассы (-)");

            closeCashierExpenseModal();

            if (data.expense) {

                sessionExpenses.unshift(data.expense);

            }

            // Reset form

            document.getElementById('cashier-expense-category').value = 'Обед / Питание';

            document.getElementById('cashier-expense-amount').value = '';

            document.getElementById('cashier-expense-desc').value = '';

            const customCat = document.getElementById('cashier-expense-custom-category');

            if (customCat) customCat.value = '';

            const customContainer = document.getElementById('cashier-expense-custom-category-container');

            if (customContainer) customContainer.style.display = 'none';

            

            renderSessionSales();

            loadStats(); // Update stats in background

        } else {

            playErrorBuzz();

            alert(data.message);

        }

    })

    .catch(err => {

        playErrorBuzz();

        console.error("Error adding expense:", err);

        alert("Ошибка сети при списании расхода.");

    });

}



function deleteSessionExpense(expenseId) {

    if (!confirm("Вы уверены, что хотите отменить этот расход и вернуть сумму в кассу смены?")) return;

    

    fetch(`/api/shift/expenses/${expenseId}`, { method: 'DELETE' })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            sessionExpenses = sessionExpenses.filter(e => e.id !== expenseId);

            showToastMessage("Расход отменен");

            renderSessionSales();

            loadStats();

        } else {

            alert(data.message);

        }

    })

    .catch(err => {

        console.error("Error deleting expense:", err);

        alert("Ошибка сети при отмене расхода.");

    });

}




function formatOperationTime(dateStr) {
    if (!dateStr) return '';
    try {
        const s = String(dateStr).trim();
        if (s.includes(' ') || s.includes('T')) {
            const timePart = s.includes('T') ? s.split('T')[1] : s.split(' ')[1];
            if (timePart) {
                const parts = timePart.split(':');
                if (parts.length >= 2) {
                    return `${parts[0]}:${parts[1]}`;
                }
            }
        }
        const d = new Date(s);
        if (!isNaN(d.getTime())) {
            const h = String(d.getHours()).padStart(2, '0');
            const m = String(d.getMinutes()).padStart(2, '0');
            return `${h}:${m}`;
        }
    } catch (e) {}
    return '';
}

function getProductCurrentStock(item) {
    if (!item) return null;
    const pid = item.product_id || (item.raw && item.raw.product_id);
    if (pid && typeof productsIdMap !== 'undefined' && productsIdMap.has(pid)) {
        const p = productsIdMap.get(pid);
        if (p && p.stock !== undefined && p.stock !== null) return parseInt(p.stock, 10);
    }
    const bcode = item.barcode || (item.raw && item.raw.barcode);
    if (bcode && typeof productsBarcodeMap !== 'undefined' && productsBarcodeMap.has(bcode)) {
        const p = productsBarcodeMap.get(bcode);
        if (p && p.stock !== undefined && p.stock !== null) return parseInt(p.stock, 10);
    }
    if (item.current_stock !== undefined && item.current_stock !== null) {
        return parseInt(item.current_stock, 10);
    }
    if (item.raw && item.raw.current_stock !== undefined && item.raw.current_stock !== null) {
        return parseInt(item.raw.current_stock, 10);
    }
    return null;
}

function renderSessionSales() {

    const listEl = document.getElementById("session-sales-list");

    if (!listEl) return;

    listEl.innerHTML = "";

    

    const totalContainer = document.getElementById("session-sales-total-container");

    const totalValEl = document.getElementById("session-sales-total-val");

    

    const hasOperations = (sessionSales.length > 0 || sessionServices.length > 0 || sessionExpenses.length > 0);

    

    if (!hasOperations) {

        listEl.innerHTML = '<div class="empty-list-placeholder">В этой смене операций еще не было</div>';

        if (totalContainer) totalContainer.style.display = "none";

        return;

    }

    

    let totalSalesSum = 0;

    let cashSalesSum = 0;

    let totalServicesSum = 0;

    let cashServicesSum = 0;

    let totalExpensesSum = 0;

    

    // Combine all shift items into a unified timeline
    const timelineItems = [];

    sessionSales.forEach(sale => {
        const finalPrice = (sale.price_final || 0) * (sale.quantity || 1);
        totalSalesSum += finalPrice;
        if (sale.payment_method === 'cash') {
            cashSalesSum += finalPrice;
        } else if (sale.payment_method === 'mix') {
            cashSalesSum += (parseFloat(sale.mix_cash) || 0);
        }

        timelineItems.push({
            type: 'sale',
            id: sale.id,
            product_id: sale.product_id,
            barcode: sale.barcode,
            date: sale.sold_at || '',
            name: sale.product_name || 'Товар',
            amount: finalPrice,
            quantity: sale.quantity || 1,
            price_original: sale.price_original || 0,
            discount: sale.discount_percent || 0,
            payment_method: sale.payment_method || 'cash',
            current_stock: sale.current_stock,
            raw: sale
        });
    });

    sessionServices.forEach(srv => {
        const amt = parseFloat(srv.amount) || 0;
        totalServicesSum += amt;
        if (srv.payment_method === 'cash') {
            cashServicesSum += amt;
        }
        timelineItems.push({
            type: 'service',
            id: srv.id,
            date: srv.created_at || '',
            name: srv.name || 'Услуга',
            amount: amt,
            payment_method: srv.payment_method || 'cash',
            cashier_name: srv.cashier_name || '',
            raw: srv
        });
    });

    sessionExpenses.forEach(exp => {
        const amt = parseFloat(exp.amount) || 0;
        totalExpensesSum += amt;
        timelineItems.push({
            type: 'expense',
            id: exp.id,
            date: exp.expense_date || exp.created_at || '',
            name: exp.category || 'Расход',
            description: exp.description || '',
            amount: amt,
            cashier_name: exp.cashier_name || '',
            raw: exp
        });
    });

    // Sort timeline strictly by ID descending: latest/newest sales (highest ID) ALWAYS on TOP, oldest at the bottom
    timelineItems.sort((a, b) => {
        return (b.id || 0) - (a.id || 0);
    });

    // Pre-calculate multi-item sale groups in sessionSales (2, 3, 4+ items)
    const sessionSaleGroups = {};
    sessionSales.forEach(s => {
        const k = s.receipt_id || (s.sold_at && s.sold_at !== '—' ? 'T_' + s.sold_at : 'ID_' + s.id);
        if (!sessionSaleGroups[k]) sessionSaleGroups[k] = [];
        sessionSaleGroups[k].push(s);
    });

    // Render timeline items
    timelineItems.forEach(item => {
        const row = document.createElement("div");
        row.className = "session-sale-item";
        row.style.display = "flex";
        row.style.justifyContent = "space-between";
        row.style.alignItems = "center";
        row.style.padding = "4px 8px";
        row.style.borderBottom = "1px solid var(--border-color)";
        row.style.borderRadius = "6px";
        row.style.marginBottom = "2px";

        // Format sale/operation time (e.g. 14:35)
        const timeStr = formatOperationTime(item.date);

        let payBadge = '';
        if (item.payment_method === 'card') {
            payBadge = '<span style="background: rgba(0, 229, 255, 0.15); color: #00e5ff; font-size: 0.7rem; padding: 2px 6px; border-radius: 4px; margin-left: 4px;">💳 Карта</span>';
        } else if (item.payment_method === 'transfer') {
            payBadge = '<span style="background: rgba(255, 235, 59, 0.15); color: #ffeb3b; font-size: 0.7rem; padding: 2px 6px; border-radius: 4px; margin-left: 4px;">📱 Перевод</span>';
        } else if (item.payment_method === 'mix') {
            const mCash = item.raw && item.raw.mix_cash ? formatCurrency(item.raw.mix_cash) : '';
            const mCard = item.raw && item.raw.mix_card ? formatCurrency(item.raw.mix_card) : '';
            const detailStr = (mCash && mCard) ? ` (${mCash} нал + ${mCard} карта)` : '';
            payBadge = `<span style="background: rgba(186, 104, 200, 0.2); color: #ce93d8; font-size: 0.7rem; padding: 2px 6px; border-radius: 4px; margin-left: 4px;">🔄 Mix${detailStr}</span>`;
        }

        if (item.type === 'sale') {
            let discountSpan = "";
            if (item.discount > 0) {
                discountSpan = `<span class="session-sale-discount-badge">-${item.discount}%</span>`;
            }

            row.style.background = "rgba(255, 255, 255, 0.02)";

            // Warehouse stock badge for the same position: "ост: X шт."
            const sVal = getProductCurrentStock(item);
            let stockBadge = "";
            if (sVal !== null && sVal !== undefined && !isNaN(sVal)) {
                const stockColor = sVal <= 0 ? '#ef4444' : (sVal <= 3 ? '#fbbf24' : '#38bdf8');
                stockBadge = `<span style="background: rgba(255, 255, 255, 0.05); padding: 1px 6px; border-radius: 4px; color: #94a3b8; font-size: 0.72rem; border: 1px solid rgba(255,255,255,0.08); display: inline-flex; align-items: center; gap: 3px;" title="Остаток на складе">ост: <strong style="color: ${stockColor}; font-weight: 700;">${sVal} шт.</strong></span>`;
            }

            row.innerHTML = `
                <div class="session-sale-left" style="display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; padding-right: 12px;">
                    <span class="session-sale-name" style="font-weight: 600; color: #fff; font-size: 0.85rem; line-height: 1.25; word-break: break-word; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;" title="${escapeHtml(item.name)}">🛒 ${escapeHtml(item.name)}</span>
                    <div class="session-sale-details" style="font-size: 0.72rem; color: var(--text-secondary); display: flex; align-items: center; gap: 4px; flex-wrap: wrap;">
                        <span>${formatCurrency(item.price_original)} сум / шт</span>
                        ${discountSpan}
                        ${payBadge}
                        ${stockBadge}
                    </div>
                </div>
                <div class="session-sale-right" style="text-align: right; display: flex; flex-direction: column; gap: 2px; align-items: flex-end; flex-shrink: 0;">
                    <span class="session-sale-price" style="font-weight: 700; color: #00e676; font-size: 0.88rem;">+${formatCurrency(item.amount)} сум</span>
                    <div class="session-sale-qty" style="font-size: 0.72rem; color: var(--text-secondary); display: flex; align-items: center; gap: 4px;">
                        ${timeStr ? `<span style="color: #94a3b8; font-weight: 600;">${timeStr}</span> <span style="color: #475569;">•</span>` : ''}
                        <span>${item.quantity} шт.</span>
                    </div>
                </div>
            `;
        } else if (item.type === 'service') {
            row.style.background = "rgba(0, 230, 118, 0.04)";
            row.style.borderLeft = "3px solid #00e676";
            row.innerHTML = `
                <div class="session-sale-left" style="display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; padding-right: 12px;">
                    <span class="session-sale-name" style="font-weight: 600; color: #00e676; font-size: 0.88rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(item.name)}">🛠️ ${escapeHtml(item.name)}</span>
                    <div class="session-sale-details" style="font-size: 0.75rem; color: var(--text-secondary); display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                        <span>Услуга сервиса</span>
                        ${payBadge}
                    </div>
                </div>
                <div class="session-sale-right" style="text-align: right; display: flex; flex-direction: column; gap: 2px; align-items: flex-end; flex-shrink: 0;">
                    <span class="session-sale-price" style="font-weight: 700; color: #00e676; font-size: 0.92rem;">+${formatCurrency(item.amount)} сум</span>
                    ${timeStr ? `<div style="font-size: 0.75rem; color: #94a3b8; font-weight: 600;">${timeStr}</div>` : ''}
                </div>
            `;
        } else if (item.type === 'expense') {
            row.style.background = "rgba(255, 61, 0, 0.04)";
            row.style.borderLeft = "3px solid #ff3d00";
            const descHtml = item.description ? `<span style="font-size: 0.75rem; color: var(--text-secondary);">${escapeHtml(item.description)}</span>` : '';
            row.innerHTML = `
                <div class="session-sale-left" style="display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; padding-right: 12px;">
                    <span class="session-sale-name" style="font-weight: 600; color: #ff3d00; font-size: 0.88rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(item.name)}">💸 ${escapeHtml(item.name)}</span>
                    ${descHtml}
                </div>
                <div class="session-sale-right" style="text-align: right; display: flex; flex-direction: column; gap: 2px; align-items: flex-end; flex-shrink: 0;">
                    <span class="session-sale-price" style="font-weight: 700; color: #ff3d00; font-size: 0.92rem;">-${formatCurrency(item.amount)} сум</span>
                    ${timeStr ? `<div style="font-size: 0.75rem; color: #94a3b8; font-weight: 600;">${timeStr}</div>` : ''}
                </div>
            `;
        }

        listEl.appendChild(row);
    });

    // Auto-scroll to the top of the sales list so latest sales are immediately visible

    setTimeout(() => {

        listEl.scrollTop = 0;

    }, 50);

    

    // Calculate expected cash in drawer

    const cashStart = activeShift ? (parseFloat(activeShift.cash_start) || 0) : 0;

    const expectedCashInDrawer = cashStart + cashSalesSum + cashServicesSum - totalExpensesSum;

    

    if (totalContainer && totalValEl) {

        totalContainer.style.display = "flex";

        totalContainer.style.flexDirection = "column";

        totalContainer.style.gap = "3px";

        totalContainer.style.marginTop = "auto";

        totalContainer.style.flexShrink = "0";

        totalContainer.style.marginTop = "auto";

        totalContainer.style.flexShrink = "0";

        

        const cardSalesTotal = (totalSalesSum - cashSalesSum) + (totalServicesSum - cashServicesSum);

        // Calculate shift total taking into account deduction of expenses (cash + card + services - expenses)

        const totalShiftRevenue = (totalSalesSum + totalServicesSum) - totalExpensesSum;

        const totalShiftRevenueFormatted = totalShiftRevenue >= 0 ? `+${formatCurrency(totalShiftRevenue)} сум` : `-${formatCurrency(Math.abs(totalShiftRevenue))} сум`;



        totalContainer.innerHTML = `

            <div style="display: flex; flex-direction: column; gap: 2px; font-size: 0.76rem; padding-bottom: 4px; border-bottom: 1px solid var(--border-color);">

                <div style="display: flex; justify-content: space-between; color: var(--text-secondary);">

                    <span>🛒 Продажи товаров (нал):</span>

                    <span style="color: #fff; font-weight: 600;">+${formatCurrency(cashSalesSum)} сум</span>

                </div>

                ${cardSalesTotal > 0 ? `

                <div style="display: flex; justify-content: space-between; color: var(--text-secondary);">

                    <span>💳 Терминал (безнал):</span>

                    <span style="color: #00e5ff; font-weight: 600;">+${formatCurrency(cardSalesTotal)} сум</span>

                </div>` : ''}

                <div style="display: flex; justify-content: space-between; color: var(--text-secondary);">

                    <span>🛠️ Услуги (нал в кассу):</span>

                    <span style="color: #00e676; font-weight: 600;">+${formatCurrency(cashServicesSum)} сум</span>

                </div>

                <div style="display: flex; justify-content: space-between; color: var(--text-secondary);">

                    <span>💸 Расходы (- из кассы):</span>

                    <span style="color: #ff3d00; font-weight: 600;">-${formatCurrency(totalExpensesSum)} сум</span>

                </div>

            </div>

            

            <!-- Общая сумма за смену (нал + безнал с учетом вычета расходов) -->

            <div style="display: flex; justify-content: space-between; align-items: center; background: rgba(0, 229, 255, 0.08); border: 1px solid rgba(0, 229, 255, 0.25); border-radius: 6px; padding: 4px 8px; margin: 2px 0;">

                <span style="color: #00e5ff; font-weight: 700; font-size: 0.8rem; display: flex; align-items: center; gap: 4px;">

                    <span>📊 Общая сумма в смену:</span>

                </span>

                <span style="color: #00e5ff; font-weight: 800; font-size: 0.95rem;">${totalShiftRevenueFormatted}</span>

            </div>



            <div style="display: flex; justify-content: space-between; align-items: center; font-size: 0.85rem; font-weight: bold; padding-top: 2px;">

                <span style="color: #fff; font-size: 0.82rem;">Итого в кассе (наличные):</span>

                <span id="session-sales-total-val" style="color: #00e676; font-size: 1.02rem; font-weight: 800;">${formatCurrency(expectedCashInDrawer)} сум</span>

            </div>

        `;

    }

}



// --- Warehouse CRUD ---

let productsETag = '';



let loadProductsPromise = null;

function loadProducts() {
    if (loadProductsPromise) {
        return loadProductsPromise;
    }

    const headers = {};
    if (productsETag && productsCache && productsCache.length > 0) {
        headers['If-None-Match'] = productsETag;
    }

    loadProductsPromise = fetch('/api/products', { headers })
    .then(res => {
        if (res.status === 304) {
            // Not modified: 0 bytes transferred! Use existing in-memory cache instantly
            return null;
        }
        const newETag = res.headers.get('ETag');
        if (newETag) productsETag = newETag;
        return res.json();
    })
    .then(products => {
        if (products === null) {
            // 304 Not Modified: cache is completely fresh! Avoid costly table re-rendering
            if (!productsCache || productsCache.length === 0) {
                productsETag = '';
                return fetch('/api/products').then(r => r.json()).then(data => {
                    const freshList = Array.isArray(data) ? data : (data && Array.isArray(data.products) ? data.products : []);
                    productsCache = freshList;
                    for (let i = 0; i < productsCache.length; i++) {
                        const p = productsCache[i];
                        p._searchStr = `${p.name || ''} ${p.barcode || ''} ${p.type || ''} ${p.brand || ''} ${p.model || ''} ${p.unique_suffix || ''} ${p.further_spec || ''} ${p.note || ''}`.toLowerCase();
                    }
                    rebuildProductMaps();
                    renderProductsTable();
                    updateDatalists();
                    return productsCache;
                });
            }
            return productsCache;
        }

        const list = Array.isArray(products) ? products : (products && Array.isArray(products.products) ? products.products : []);
        if (list.length > 0 || Array.isArray(products)) {
            productsCache = list;
            // Precompute search string for instantaneous lookup without allocations
            for (let i = 0; i < productsCache.length; i++) {
                const p = productsCache[i];
                p._searchStr = `${p.name || ''} ${p.barcode || ''} ${p.type || ''} ${p.brand || ''} ${p.model || ''} ${p.unique_suffix || ''} ${p.further_spec || ''} ${p.note || ''}`.toLowerCase();
            }
            rebuildProductMaps();
        } else if (productsCache && productsCache.length > 0) {
            rebuildProductMaps();
        }

        renderProductsTable();
        updateDatalists();

        if (typeof updateDynamicDatalistsForAudit === 'function') {
            updateDynamicDatalistsForAudit();
        }

        if (typeof renderSessionSales === 'function') {
            renderSessionSales();
        }

        return productsCache;
    })
    .catch(err => {
        console.error("Error loading products:", err);
        if (productsCache && productsCache.length > 0) {
            renderProductsTable();
            updateDatalists();
            if (typeof updateDynamicDatalistsForAudit === 'function') {
                updateDynamicDatalistsForAudit();
            }
        }
        return productsCache;
    })
    .finally(() => {
        loadProductsPromise = null;
    });

    return loadProductsPromise;
}

// Periodic live background sync for warehouse stock changes (e.g. from cashier sales on another device/tab)
setInterval(() => {
    if (!document.hidden) {
        const warehouseTab = document.getElementById('tab-warehouse');
        if (warehouseTab && warehouseTab.classList.contains('active')) {
            loadProducts();
        }
    }
}, 10000);

// Fast cross-device live sync for Cashier Terminal (instant sync between laptops)
let lastShiftSalesSignature = '';
let isShiftSalesSyncInProgress = false;

function pollShiftSalesLiveSync() {
    if (document.hidden) return;
    const cashierView = document.getElementById('view-cashier');
    if (!cashierView || cashierView.classList.contains('display-none') || !activeShift) {
        return;
    }
    if (isShiftSalesSyncInProgress) return;
    isShiftSalesSyncInProgress = true;

    fetch('/api/shift/sales')
        .then(r => r.json())
        .then(sData => {
            if (sData.success) {
                const sales = sData.sales || [];
                const services = sData.services || [];
                const expenses = sData.expenses || [];
                const sig = `${sales.length}_${sales[0]?.id || 0}_${services.length}_${services[0]?.id || 0}_${expenses.length}_${expenses[0]?.id || 0}`;

                if (sig !== lastShiftSalesSignature) {
                    lastShiftSalesSignature = sig;
                    sessionSales = sales;
                    sessionServices = services;
                    sessionExpenses = expenses;
                    if (sData.shift) activeShift = sData.shift;
                    renderSessionSales();
                }
            }
        })
        .catch(() => {})
        .finally(() => {
            isShiftSalesSyncInProgress = false;
        });
}

setInterval(pollShiftSalesLiveSync, 3000);



function updateLiveWarehouseCounter(filteredStockOverride, filteredSKUOverride) {

    if (!productsCache || !Array.isArray(productsCache)) return;



    // 1. Overall warehouse metrics across all cached products

    const totalStock = productsCache.reduce((acc, p) => acc + (p.stock || 0), 0);

    const totalSKU = productsCache.length;

    const totalRetail = productsCache.reduce((acc, p) => acc + ((p.stock || 0) * (p.price || 0)), 0);



    // 2. Filtered metrics

    let filteredStock = 0;

    let filteredSKU = 0;

    let filteredRetail = 0;



    if (typeof filteredStockOverride === 'number' && typeof filteredSKUOverride === 'number') {

        filteredStock = filteredStockOverride;

        filteredSKU = filteredSKUOverride;

        const visibleList = (typeof visibleProductsCache !== 'undefined') ? visibleProductsCache : [];

        filteredRetail = visibleList.reduce((acc, p) => acc + ((p.stock || 0) * (p.price || 0)), 0);

    } else {

        const visibleList = (typeof visibleProductsCache !== 'undefined' && visibleProductsCache.length > 0) 

            ? visibleProductsCache 

            : productsCache;

        filteredStock = visibleList.reduce((acc, p) => acc + (p.stock || 0), 0);

        filteredSKU = visibleList.length;

        filteredRetail = visibleList.reduce((acc, p) => acc + ((p.stock || 0) * (p.price || 0)), 0);

    }



    const elTotalStock = document.getElementById("live-warehouse-total-stock");

    const elTotalSKU = document.getElementById("live-warehouse-total-sku");

    const elFilteredStock = document.getElementById("live-warehouse-filtered-stock");

    const elFilteredSKU = document.getElementById("live-warehouse-filtered-sku");

    const elTotalRetail = document.getElementById("live-warehouse-total-retail");

    const elFilteredRetail = document.getElementById("live-warehouse-filtered-retail");



    if (elTotalStock) elTotalStock.textContent = `${totalStock.toLocaleString()} шт.`;

    if (elTotalSKU) elTotalSKU.textContent = `${totalSKU.toLocaleString()} наименований (SKU)`;

    if (elFilteredStock) elFilteredStock.textContent = `${filteredStock.toLocaleString()} шт.`;

    if (elFilteredSKU) elFilteredSKU.textContent = `${filteredSKU.toLocaleString()} наименований`;

    if (elTotalRetail) elTotalRetail.textContent = `${typeof formatCurrency === 'function' ? formatCurrency(totalRetail) : totalRetail.toLocaleString()} сум`;

    if (elFilteredRetail) elFilteredRetail.textContent = `В фильтре: ${typeof formatCurrency === 'function' ? formatCurrency(filteredRetail) : filteredRetail.toLocaleString()} сум`;

}



let currentTableRenderToken = 0;

function createProductGroupFragment(sortedGroupKeys, startIdx, endIdx, isFilterActive) {
    const fragment = document.createDocumentFragment();
    for (let i = startIdx; i < endIdx && i < sortedGroupKeys.length; i++) {
        const key = sortedGroupKeys[i];
        const group = groupsCache[key];
        if (!group) continue;
        const isCollapsed = isFilterActive ? false : (collapsedGroups[key] === true);

        const highlightedType = filterType ? highlightText(group.type, filterType) : (filterGeneral ? highlightText(group.type, filterGeneral) : escapeHtml(group.type));
        const highlightedBrand = filterBrand ? highlightText(group.brand, filterBrand) : (filterGeneral ? highlightText(group.brand, filterGeneral) : escapeHtml(group.brand));
        const highlightedModel = filterModel ? highlightText(group.model, filterModel) : (filterGeneral ? highlightText(group.model, filterGeneral) : escapeHtml(group.model));

        // Group Header Row
        const headerTr = document.createElement("tr");
        headerTr.className = `group-header-row ${isCollapsed ? 'collapsed' : ''}`;
        headerTr.dataset.groupKey = key;
        headerTr.innerHTML = `
            <td style="text-align: center;">
                <input type="checkbox" class="group-select-checkbox" data-group-key="${escapeHtml(key)}" style="cursor: pointer; width: 15px; height: 15px;">
            </td>
            <td colspan="8" style="padding-left: 15px;">
                <span class="group-toggle-icon">${isCollapsed ? '▶' : '▼'}</span>
                <strong style="color: #fff;">${highlightedType} ${highlightedBrand} ${highlightedModel}</strong>
                <span style="background: rgba(124,77,255,0.15); color: #b388ff; padding: 2px 8px; border-radius: 12px; font-size: 0.78rem; margin-left: 10px; font-weight: 500;">
                    ${group.total_stock} шт.
                </span>
            </td>
        `;
        fragment.appendChild(headerTr);

        // Group Items Rows
        group.items.forEach(p => {
            const tr = document.createElement("tr");
            tr.className = `product-row ${isCollapsed ? 'collapsed-variant' : ''}`;
            tr.dataset.productId = p.id;
            tr.dataset.groupKey = key;

            const stockClass = p.stock === 0 ? 'table-stock out' : 'table-stock';
            const isSelected = selectedProductIds.has(p.id);
            if (isSelected) tr.classList.add("selected-row");

            const highlightedBarcode = filterGeneral ? highlightText(p.barcode, filterGeneral) : escapeHtml(p.barcode);
            const fallbackFullName = [p.type, p.brand, p.model, p.unique_suffix].filter(Boolean).join(" ").trim();
            const variantName = p.unique_suffix || p.name || fallbackFullName || "Товар";
            const safeDisplayName = p.name || fallbackFullName || "Товар";
            const highlightedName = filterSuffix ? highlightText(variantName, filterSuffix) : (filterGeneral ? highlightText(variantName, filterGeneral) : escapeHtml(variantName));
            const highlightedRowType = filterType ? highlightText(p.type, filterType) : (filterGeneral ? highlightText(p.type, filterGeneral) : escapeHtml(p.type || '—'));
            const highlightedRowSupplier = filterGeneral ? highlightText(p.supplier, filterGeneral) : escapeHtml(p.supplier || '—');

            tr.innerHTML = `
                <td style="text-align: center;">
                    <input type="checkbox" class="product-select-checkbox" data-product-id="${p.id}" ${isSelected ? 'checked' : ''} style="cursor: pointer; width: 14px; height: 14px;">
                </td>
                <td class="table-barcode">${highlightedBarcode}</td>
                <td class="table-name" style="font-weight: 500; cursor: pointer; text-decoration: underline; color: #00b0ff;" onclick="openProductHistoryCard(${p.id})">${highlightedName}</td>
                <td style="color: var(--text-secondary); font-size: 0.85rem;">${highlightedRowType}</td>
                <td style="color: var(--text-secondary);">${formatCurrency(p.cost_price || 0.0)} сум</td>
                <td class="table-price" style="font-weight: 600;">${formatCurrency(p.price)} сум</td>
                <td class="${stockClass}">${p.stock} шт.</td>
                <td style="color: var(--text-secondary); font-size: 0.85rem;">${highlightedRowSupplier}</td>
                <td class="table-actions">
                    <button class="action-icon-btn btn-add-stock" title="Приход" onclick="event.stopPropagation(); restockProduct(${p.id}, '${escapeHtml(safeDisplayName)}')" style="background: rgba(0, 230, 118, 0.1); color: #00e676; border-color: rgba(0, 230, 118, 0.2);">
                        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                    </button>
                    <button class="action-icon-btn btn-defect-stock" title="Списание" onclick="event.stopPropagation(); defectiveProduct(${p.id}, '${escapeHtml(safeDisplayName)}', ${p.stock})" style="background: rgba(255, 61, 0, 0.1); color: #ff3d00; border-color: rgba(255, 61, 0, 0.2);">
                        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                    </button>
                    <button class="action-icon-btn btn-print-qr" title="Печать штрихкода" onclick="event.stopPropagation(); triggerManualPrint(${JSON.stringify(p).replace(/"/g, '&quot;')})">
                        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg>
                    </button>
                    <button class="action-icon-btn btn-edit-prd" title="Изменить" onclick="event.stopPropagation(); openEditModal(${p.id}, '${escapeHtml(safeDisplayName)}', ${p.price}, ${p.stock}, ${p.cost_price || 0.0}, '${escapeHtml(p.supplier || '')}', '${escapeHtml(p.type || '')}', '${escapeHtml(p.brand || '')}', '${escapeHtml(p.model || '')}', '${escapeHtml(p.unique_suffix || '')}', '${escapeHtml(p.barcode || '')}')">
                        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
                    </button>
                    <button class="action-icon-btn btn-delete-prd" title="Удалить" onclick="event.stopPropagation(); deleteProduct(${p.id})">
                        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
                    </button>
                </td>
            `;
            fragment.appendChild(tr);
        });
    }
    return fragment;
}

function renderProductsTable() {
    const tbody = document.getElementById("products-table-body");
    if (!tbody) return;
    tbody.innerHTML = "";

    const isFilterActive = !!(filterType || filterBrand || filterModel || filterSuffix || filterGeneral);

    // 1. Filter products based on multi-field precision search queries
    visibleProductsCache = productsCache.filter(p => {
        const type = (p.type || "").toLowerCase();
        const brand = (p.brand || "").toLowerCase();
        const model = (p.model || "").toLowerCase();
        const suffix = (p.unique_suffix || "").toLowerCase();
        const barcode = (p.barcode || "").toLowerCase();
        const name = (p.name || "").toLowerCase();
        const supplier = (p.supplier || "").toLowerCase();

        if (filterType && type !== filterType) return false;
        if (filterBrand && brand !== filterBrand) return false;
        if (filterModel && model !== filterModel) return false;
        if (filterSuffix && suffix !== filterSuffix) return false;

        if (filterGeneral) {
            if (!name.includes(filterGeneral) && 
                !barcode.includes(filterGeneral) && 
                !type.includes(filterGeneral) && 
                !brand.includes(filterGeneral) && 
                !model.includes(filterGeneral) && 
                !suffix.includes(filterGeneral) &&
                !supplier.includes(filterGeneral)) {
                return false;
            }
        }
        return true;
    });

    // Update summary metrics for filtered warehouse products
    const sumStock = visibleProductsCache.reduce((acc, p) => acc + (p.stock || 0), 0);
    const sumSold = visibleProductsCache.reduce((acc, p) => acc + (p.sold_qty || 0), 0);
    const sumInitial = visibleProductsCache.reduce((acc, p) => acc + (p.initial_qty || ((p.stock || 0) + (p.sold_qty || 0))), 0);
    const countSKU = visibleProductsCache.length;

    // Update Live Warehouse Counter widget at the top
    updateLiveWarehouseCounter(sumStock, countSKU);

    const elStock = document.getElementById("warehouse-summary-stock-qty");
    const elInitial = document.getElementById("warehouse-summary-initial-qty");
    const elSold = document.getElementById("warehouse-summary-sold-qty");
    const elSKU = document.getElementById("warehouse-summary-sku-count");
    const elLabel = document.getElementById("warehouse-filter-summary-label");

    if (elStock) elStock.textContent = `${sumStock.toLocaleString()} шт.`;
    if (elInitial) elInitial.textContent = `${sumInitial.toLocaleString()} шт.`;
    if (elSold) elSold.textContent = `${sumSold.toLocaleString()} шт.`;
    if (elSKU) elSKU.textContent = `${countSKU.toLocaleString()} поз.`;

    if (elLabel) {
        if (isFilterActive) {
            const activeFilters = [];
            if (filterType) activeFilters.push(`Тип: "${filterType}"`);
            if (filterBrand) activeFilters.push(`Бренд: "${filterBrand}"`);
            if (filterModel) activeFilters.push(`Модель: "${filterModel}"`);
            if (filterSuffix) activeFilters.push(`Дополнение: "${filterSuffix}"`);
            if (filterGeneral) activeFilters.push(`Поиск: "${filterGeneral}"`);
            elLabel.textContent = `Выбрано: ${activeFilters.join(', ')}`;
        } else {
            elLabel.textContent = 'Все товары на складе';
        }
    }

    if (visibleProductsCache.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-secondary); padding: 25px;">Товары не найдены.</td></tr>';
        updateSelectionUI();
        return;
    }

    // 2. Group products by model type (type + brand + model)
    groupsCache = {};
    visibleProductsCache.forEach(p => {
        const key = `${p.type || 'Без категории'} | ${p.brand || ''} | ${p.model || ''}`;
        if (!groupsCache[key]) {
            groupsCache[key] = {
                type: p.type || 'Без категории',
                brand: p.brand || '',
                model: p.model || '',
                items: [],
                total_stock: 0
            };
        }
        groupsCache[key].items.push(p);
        groupsCache[key].total_stock += (p.stock || 0);
    });

    const sortedGroupKeys = Object.keys(groupsCache).sort();

    // 3. Ultra-fast initial paint: render top 40 groups immediately (<5ms)
    const initialLimit = Math.min(40, sortedGroupKeys.length);
    const initialFragment = createProductGroupFragment(sortedGroupKeys, 0, initialLimit, isFilterActive);
    tbody.appendChild(initialFragment);

    // 4. Background smooth chunking for remaining groups via requestAnimationFrame
    if (sortedGroupKeys.length > initialLimit) {
        const renderToken = ++currentTableRenderToken;
        let nextIdx = initialLimit;
        const chunkSize = 50;

        function renderNextChunk() {
            if (renderToken !== currentTableRenderToken) return;
            if (nextIdx >= sortedGroupKeys.length) return;

            const chunkFragment = createProductGroupFragment(sortedGroupKeys, nextIdx, nextIdx + chunkSize, isFilterActive);
            tbody.appendChild(chunkFragment);
            nextIdx += chunkSize;

            if (nextIdx < sortedGroupKeys.length) {
                requestAnimationFrame(renderNextChunk);
            }
        }
        requestAnimationFrame(renderNextChunk);
    }

    // 5. High-performance event delegation on tbody (attached once instead of 5,000 listeners)
    if (!tbody._eventsAttached) {
        tbody._eventsAttached = true;

        tbody.addEventListener("click", (e) => {
            // Group Collapse Toggle
            const header = e.target.closest(".group-header-row");
            if (header && !e.target.closest("input[type='checkbox']")) {
                const key = header.dataset.groupKey;
                collapsedGroups[key] = !collapsedGroups[key];
                const isCollapsed = collapsedGroups[key];
                header.classList.toggle("collapsed", isCollapsed);
                const toggleIcon = header.querySelector(".group-toggle-icon");
                if (toggleIcon) toggleIcon.innerText = isCollapsed ? '▶' : '▼';
                document.querySelectorAll(`.product-row[data-group-key="${CSS.escape(key)}"]`).forEach(row => {
                    row.classList.toggle("collapsed-variant", isCollapsed);
                });
                return;
            }

            // Product Row Click (Ctrl + Click or Single Select)
            const row = e.target.closest(".product-row");
            if (row && !e.target.closest(".table-actions") && !e.target.closest("input[type='checkbox']") && !e.target.closest(".table-name")) {
                const prdId = parseInt(row.dataset.productId);
                if (e.ctrlKey) {
                    if (selectedProductIds.has(prdId)) {
                        selectedProductIds.delete(prdId);
                    } else {
                        selectedProductIds.add(prdId);
                    }
                } else {
                    selectedProductIds.clear();
                    selectedProductIds.add(prdId);
                }
                updateSelectionUI();
                return;
            }
        });

        tbody.addEventListener("change", (e) => {
            // Group Checkbox Select
            const groupChk = e.target.closest(".group-select-checkbox");
            if (groupChk) {
                const key = groupChk.dataset.groupKey;
                const group = groupsCache[key];
                if (!group) return;
                if (groupChk.checked) {
                    group.items.forEach(p => selectedProductIds.add(p.id));
                } else {
                    group.items.forEach(p => selectedProductIds.delete(p.id));
                }
                updateSelectionUI();
                return;
            }

            // Product Checkbox Select
            const prodChk = e.target.closest(".product-select-checkbox");
            if (prodChk) {
                const prdId = parseInt(prodChk.dataset.productId);
                if (prodChk.checked) {
                    selectedProductIds.add(prdId);
                } else {
                    selectedProductIds.delete(prdId);
                }
                updateSelectionUI();
                return;
            }
        });
    }

    updateSelectionUI();
}

function updateDatalists() {

    updateDynamicDatalists('filter');

}



function updateDynamicDatalists(context) {

    const typeId = context === 'add' ? 'new-prd-type' : 'filter-prd-type';

    const brandId = context === 'add' ? 'new-prd-brand' : 'filter-prd-brand';

    const modelId = context === 'add' ? 'new-prd-model' : 'filter-prd-model';

    const suffixId = context === 'add' ? 'new-prd-suffix' : 'filter-prd-suffix';



    const valType = document.getElementById(typeId) ? document.getElementById(typeId).value.trim().toLowerCase() : "";

    const valBrand = document.getElementById(brandId) ? document.getElementById(brandId).value.trim().toLowerCase() : "";

    const valModel = document.getElementById(modelId) ? document.getElementById(modelId).value.trim().toLowerCase() : "";



    const dlTypes = document.getElementById("datalist-product-types");

    const dlBrands = document.getElementById("datalist-product-brands");

    const dlModels = document.getElementById("datalist-product-models");

    const dlSuffixes = document.getElementById("datalist-product-suffixes");

    const dlSuppliers = document.getElementById("datalist-product-suppliers");



    const types = new Set();

    const brands = new Set();

    const models = new Set();

    const suffixes = new Set();

    const suppliers = new Set();



    (productsCache || []).forEach(p => {

        const pType = (p.type || "").trim();

        const pBrand = (p.brand || "").trim();

        const pModel = (p.model || "").trim();

        const pSuffix = (p.unique_suffix || "").trim();

        const pSupplier = (p.supplier || "").trim();



        if (pType) types.add(pType);



        if (!valType || pType.toLowerCase() === valType) {

            if (pBrand) brands.add(pBrand);

        }



        if ((!valType || pType.toLowerCase() === valType) &&

            (!valBrand || pBrand.toLowerCase() === valBrand)) {

            if (pModel) models.add(pModel);

        }



        if ((!valType || pType.toLowerCase() === valType) &&

            (!valBrand || pBrand.toLowerCase() === valBrand) &&

            (!valModel || pModel.toLowerCase() === valModel)) {

            if (pSuffix) suffixes.add(pSuffix);

        }



        if (pSupplier) suppliers.add(pSupplier);

    });



    if (dlTypes) {

        dlTypes.innerHTML = "";

        Array.from(types).sort().forEach(t => {

            const opt = document.createElement("option");

            opt.value = t;

            dlTypes.appendChild(opt);

        });

    }

    if (dlBrands) {

        dlBrands.innerHTML = "";

        Array.from(brands).sort().forEach(b => {

            const opt = document.createElement("option");

            opt.value = b;

            dlBrands.appendChild(opt);

        });

    }

    if (dlModels) {

        dlModels.innerHTML = "";

        Array.from(models).sort().forEach(m => {

            const opt = document.createElement("option");

            opt.value = m;

            dlModels.appendChild(opt);

        });

    }

    if (dlSuffixes) {

        dlSuffixes.innerHTML = "";

        Array.from(suffixes).sort().forEach(s => {

            const opt = document.createElement("option");

            opt.value = s;

            dlSuffixes.appendChild(opt);

        });

    }

    if (dlSuppliers) {

        dlSuppliers.innerHTML = "";

        Array.from(suppliers).sort().forEach(s => {

            const opt = document.createElement("option");

            opt.value = s;

            dlSuppliers.appendChild(opt);

        });

    }

}



function checkAddProductDuplicates() {
    const box = document.getElementById("add-product-duplicate-warning");
    if (!box) return;
    const type = (document.getElementById("new-prd-type")?.value || "").trim().toLowerCase();
    const brand = (document.getElementById("new-prd-brand")?.value || "").trim().toLowerCase();
    const model = (document.getElementById("new-prd-model")?.value || "").trim().toLowerCase();
    const suffix = (document.getElementById("new-prd-suffix")?.value || "").trim().toLowerCase();
    const barcode = (document.getElementById("new-prd-barcode")?.value || "").trim().toLowerCase();

    const queryParts = [type, brand, model, suffix].filter(Boolean);
    if (!barcode && (!model && !suffix && queryParts.length < 2)) {
        box.style.display = "none";
        box.innerHTML = "";
        return;
    }

    const matches = (Array.isArray(productsCache) ? productsCache : []).filter(p => {
        const pbc = String(p.barcode || "").toLowerCase();
        if (barcode && barcode.length >= 3 && pbc.split(',').map(s => s.trim()).includes(barcode)) {
            return true;
        }
        const pname = getProductDisplayNameSafe(p).toLowerCase();
        const pm = String(p.model || "").toLowerCase();
        const pb = String(p.brand || "").toLowerCase();
        const pt = String(p.type || "").toLowerCase();
        const ps = String(p.unique_suffix || "").toLowerCase();
        if (type && brand && model && pt === type && pb === brand && pm === model) {
            if (!suffix || ps === suffix || ps.includes(suffix)) return true;
        }
        if (queryParts.length >= 2 && queryParts.every(part => pname.includes(part))) {
            return true;
        }
        return false;
    }).slice(0, 4);

    if (matches.length === 0) {
        box.style.display = "none";
        box.innerHTML = "";
        return;
    }

    const rows = matches.map(p => {
        const disp = getProductDisplayNameSafe(p);
        const bc = escapeHtml((p.barcode || '—').split(',')[0].trim());
        const stockCol = p.stock > 0 ? '#6ee7b7' : '#f87171';
        const safeJsName = disp.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        return `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:6px 0; border-top:1px solid rgba(245,158,11,0.2);">
            <div style="min-width:0;">
                <div style="font-weight:700; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(disp)}</div>
                <div style="font-size:0.76rem; color:#fde68a;">Арт: <code>${bc}</code> • Остаток: <strong style="color:${stockCol};">${p.stock} шт.</strong> • ${formatCurrency(p.price)} сум</div>
            </div>
            <button type="button" onclick="restockProduct(${Number(p.id)}, '${safeJsName}')" style="flex-shrink:0; padding:5px 10px; border-radius:7px; border:1px solid rgba(0,230,118,0.45); background:rgba(0,230,118,0.16); color:#6ee7b7; font-size:0.76rem; font-weight:700; cursor:pointer;">+ Пополнить</button>
        </div>`;
    }).join('');

    box.innerHTML = `<div style="font-weight:800; margin-bottom:4px;">⚠️ Похожие товары уже есть в базе (в т.ч. с остатком 0):</div>${rows}`;
    box.style.display = "block";
}

document.addEventListener("DOMContentLoaded", () => {
    ["new-prd-type", "new-prd-brand", "new-prd-model", "new-prd-suffix", "new-prd-barcode"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener("input", checkAddProductDuplicates);
    });
});

function submitAddProduct(e) {

    e.preventDefault();

    const type = document.getElementById("new-prd-type").value.trim();

    const brand = document.getElementById("new-prd-brand").value.trim();

    const model = document.getElementById("new-prd-model").value.trim();

    const suffix = document.getElementById("new-prd-suffix").value.trim();

    if (!type && !brand && !model && !suffix) {
        alert("Заполните хотя бы тип, фирму или модель товара.");
        return;
    }

    const price = parseFloat(document.getElementById("new-prd-price").value);

    const stock = parseInt(document.getElementById("new-prd-stock").value);

    const cost_price = parseFloat(document.getElementById("new-prd-cost").value) || 0.0;

    const supplier = document.getElementById("new-prd-supplier").value.trim();

    const barcode = document.getElementById("new-prd-barcode").value.trim();

    

    fetch('/api/products', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ name: "", price, stock, cost_price, supplier, type, brand, model, suffix, barcode })

    })

    .then(res => {

        if (!res.ok) {

            return res.json().then(errData => {

                if (errData.is_duplicate) {

                    if (confirm(`${errData.message}\nХотите открыть пополнение остатков для этого товара?`)) {

                        restockProduct(errData.product_id, errData.product_name);

                    }

                } else {

                    alert(errData.message || "Ошибка при добавлении товара");

                }

                throw new Error("Validation error");

            });

        }

        return res.json();

    })

    .then(data => {

        if (data.success) {

            // Reset form

            handleProductFormResetAndPreserve();

            // Reload table

            loadProducts();

            const createdName = (data.product && data.product.name) ? data.product.name : [type, brand, model, suffix].filter(Boolean).join(" ").trim();
            const createdBc = (data.product && data.product.barcode) ? data.product.barcode : barcode;
            if (typeof showToastMessage === 'function') {
                showToastMessage(`✅ Товар «${createdName}» добавлен! Штрихкод: ${createdBc || '—'}`);
            }

            // Immediately open print barcode dialog for initial stock amount

            if (stock > 0 && data.product) {

                openPrintModal(data.product, stock);

            }

        } else {

            if (data.is_duplicate) {
                if (confirm(`${data.message}\nХотите открыть пополнение остатков для этого товара?`)) {
                    restockProduct(data.product_id, data.product_name);
                }
            } else {
                alert(data.message || "Ошибка при добавлении товара");
            }

        }

    })

    .catch(err => {

        if (err.message !== "Validation error") {

            console.error("Error adding product:", err);

        }

    });

}



function filterProductsTable(query) {

    const q = query.toLowerCase().trim();

    const rows = document.querySelectorAll("#products-table-body tr");

    

    rows.forEach(row => {

        const name = row.dataset.name || "";

        const barcode = row.dataset.barcode || "";

        if (name.includes(q) || barcode.includes(q)) {

            row.classList.remove("display-none");

        } else {

            row.classList.add("display-none");

        }

    });

}



// --- Edit Product ---

function openEditModal(id, name, price, stock, costPrice = 0.0, supplier = '', type = '', brand = '', model = '', unique_suffix = '', barcode = '') {

    currentEditingOldStock = stock; // Store old stock level to calculate difference

    

    document.getElementById("edit-prd-id").value = id;

    document.getElementById("edit-prd-price").value = price;

    document.getElementById("edit-prd-stock").value = stock;

    document.getElementById("edit-prd-cost").value = costPrice;

    document.getElementById("edit-prd-supplier").value = supplier;

    document.getElementById("edit-prd-type").value = type;

    document.getElementById("edit-prd-brand").value = brand;

    document.getElementById("edit-prd-model").value = model;

    document.getElementById("edit-prd-suffix").value = unique_suffix;

    document.getElementById("edit-prd-barcode").value = barcode;

    

    document.getElementById("modal-edit-product").classList.add("active");

}



function closeEditModal() {

    document.getElementById("modal-edit-product").classList.remove("active");

}



function submitEditProduct(e) {

    e.preventDefault();

    const id = document.getElementById("edit-prd-id").value;

    const type = document.getElementById("edit-prd-type").value.trim();

    const brand = document.getElementById("edit-prd-brand").value.trim();

    const model = document.getElementById("edit-prd-model").value.trim();

    const suffix = document.getElementById("edit-prd-suffix").value.trim();

    const price = parseFloat(document.getElementById("edit-prd-price").value);

    const stock = parseInt(document.getElementById("edit-prd-stock").value);

    const cost_price = parseFloat(document.getElementById("edit-prd-cost").value) || 0.0;

    const supplier = document.getElementById("edit-prd-supplier").value.trim();

    const barcode = document.getElementById("edit-prd-barcode").value.trim();

    

    const addedQty = stock - currentEditingOldStock;

    

    fetch(`/api/products/${id}`, {

        method: 'PUT',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ name: "", price, stock, cost_price, supplier, type, brand, model, suffix, barcode })

    })

    .then(res => {

        if (!res.ok) {

            return res.json().then(errData => {

                if (errData.is_duplicate) {

                    if (confirm(`${errData.message}\nХотите открыть пополнение остатков для этого товара?`)) {

                        closeEditModal();

                        restockProduct(errData.product_id, errData.product_name);

                    }

                } else {

                    alert(errData.message || "Ошибка при изменении товара");

                }

                throw new Error("Validation error");

            });

        }

        return res.json();

    })

    .then(data => {

        if (data.success) {

            closeEditModal();

            loadProducts();

            if (data.restock_recorded) {

                if (typeof showToastMessage === 'function') {

                    showToastMessage(data.message || `Оформлено пополнение (+${data.restocked_quantity || addedQty} шт.)`);

                }

                if (typeof loadPurchases === 'function') {

                    loadPurchases();

                }

            }

            // If the user added more stock, open print preview dialog with the exact quantity added

            if (addedQty > 0 && data.product) {

                openPrintModal(data.product, addedQty);

            }

        } else {

            alert(data.message);

        }

    })

    .catch(err => console.error("Error updating product:", err));

}



function deleteProduct(id, rowEl) {

    if (confirm("Вы уверены, что хотите полностью удалить этот товар из базы данных?")) {

        fetch(`/api/products/${id}`, { method: 'DELETE' })

            .then(res => res.json())

            .then(data => {

                if (data.success) {
                    if (rowEl && typeof rowEl.remove === 'function') rowEl.remove();

                    loadProducts();

                    loadStats();

                } else {

                    alert(data.message);

                }

            })

            .catch(err => console.error("Error deleting product:", err));

    }

}



function restockProduct(id, name) {

    // Fetch product details to prefill price and supplier

    fetch(`/api/products`)

        .then(res => res.json())

        .then(products => {
            const list = Array.isArray(products) ? products : (products && Array.isArray(products.products) ? products.products : []);
            const product = list.find(p => p.id === id);

            if (!product) {

                alert("Товар не найден!");

                return;

            }

            

            document.getElementById("restock-prd-id").value = id;

            document.getElementById("restock-prd-title").innerText = `Товар: ${name}`;

            document.getElementById("restock-quantity").value = 1;

            document.getElementById("restock-purchase-price").value = product.cost_price || 0;

            document.getElementById("restock-supplier").value = product.supplier || "";

            document.getElementById("restock-payment-status").value = "paid";

            

            document.getElementById("modal-restock-product").classList.add("active");

        })

        .catch(err => {

            console.error("Error pre-filling restock modal:", err);

            alert("Не удалось загрузить данные о товаре.");

        });

}



let currentWriteOffProductId = null;

let currentWriteOffProductStock = 0;



function defectiveProduct(id, name, currentStock) {

    if (window.isKeyPHeld) {

        if (currentStock <= 0) {

            showToastMessage("Недостаточно товара на складе для секретной продажи.");

            return;

        }

        fetch(`/api/products/${id}/secret-sell`, {

            method: 'POST',

            headers: { 'Content-Type': 'application/json' }

        })

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                // Refresh lists

                loadProducts();

                if (typeof loadWarehouseData === 'function') loadWarehouseData();

                showToastMessage(`Секретная продажа выполнена для ${name}!`);

            } else {

                alert("Ошибка секретной продажи: " + data.message);

            }

        })

        .catch(err => {

            console.error(err);

            showToastMessage("Ошибка сети при секретной продаже.");

        });

        return;

    }

    

    currentWriteOffProductId = id;

    currentWriteOffProductStock = currentStock;

    

    document.getElementById("write-off-product-name").innerText = name;

    document.getElementById("write-off-product-stock").innerText = currentStock + " шт.";

    document.getElementById("write-off-qty").value = 1;

    document.getElementById("write-off-reason").value = "";

    

    document.getElementById("modal-write-off").classList.add("active");

}



// --- THERMAL PRINTER & BARCODE LABEL MANAGER ---

let currentPrinterSettings = {
    printer_name: '',
    label_size: '30x20',
    barcode_stretch: true,
    printers: [],
    host_name: '',
    thermal_printer: ''
};

function isVirtualOrOfficePrinterName(name) {
    if (!name) return false;
    const lower = String(name).trim().toLowerCase();
    if (!lower) return false;
    const excluded = [
        'xps', 'pdf', 'fax', 'onenote', 'anydesk', 'teamviewer',
        'send to', 'document writer', 'microsoft print', 'epson l',
        'canon', 'hp laser', 'hp deskjet', 'hp ink', 'brother', 'virtual'
    ];
    return excluded.some(k => lower.includes(k));
}

function isThermalPrinterName(name) {
    if (!name || isVirtualOrOfficePrinterName(name)) return false;
    const lower = String(name).trim().toLowerCase();
    const thermalKeys = [
        'xprinter', 'xp-', 'xp ', 'xp2', 'xp3', 'xp5', 'xp8',
        'pos-', 'pos58', 'pos80', 'thermal', 'tsc', 'gprinter', 'gp-',
        'barcode', 'label', 'zebra', 'godex', 'honeywell', 'hprt',
        'rongta', 'bixolon', 'dymo', 'sato', 'vretti', 'netum',
        'gainscha', 'sewoo', 'hoin', 'zjiang', 'zj-', '58mm', '80mm',
        '365b', '235b', '360b', 'термо', 'этикет'
    ];
    return thermalKeys.some(k => lower.includes(k));
}

function hasLocalThermalPrinter(printers) {
    if (!Array.isArray(printers) || printers.length === 0) return false;
    return printers.some(p => isThermalPrinterName(p));
}

function getVerifiedLocalThermalPrinter(printers, preferred) {
    if (!Array.isArray(printers) || printers.length === 0) return '';
    if (preferred && printers.includes(preferred) && isThermalPrinterName(preferred)) {
        return preferred;
    }
    return printers.find(p => isThermalPrinterName(p)) || '';
}

function loadPrinterSettings() {
    return fetch('/api/printers')
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                const printers = Array.isArray(data.printers) ? data.printers : [];
                const printersDetailed = Array.isArray(data.printers_detailed) ? data.printers_detailed : [];
                const thermalPrinter = data.thermal_printer || printers.find(p => isThermalPrinterName(p)) || '';
                const hasThermal = Boolean(data.has_thermal_printer || thermalPrinter);
                const hostName = (data.host_name || '').trim();
                const primaryHost = (data.primary_print_host || '').trim();
                const isThisPrimary = Boolean(data.is_this_primary_host);
                const isPrintServerEnabled = Boolean(
                    data.is_print_server_enabled !== undefined
                        ? data.is_print_server_enabled
                        : (isThisPrimary || (hasThermal && !primaryHost))
                );
                const nativeWorker = Boolean(data.native_print_worker);
                const localSaved = localStorage.getItem('easycrm_local_printer_name');

                let chosenPrinter = 'easy_crm_network';
                if (!hostName) {
                    // Web / mobile mode always routes via queue
                    chosenPrinter = 'easy_crm_network';
                } else if (primaryHost && !isThisPrimary) {
                    // Another machine is designated as the print cashier -> auto-route there
                    chosenPrinter = 'easy_crm_network';
                    localStorage.setItem('easycrm_local_printer_name', 'easy_crm_network');
                } else if (isThisPrimary || hasThermal) {
                    if (
                        data.selected_printer &&
                        data.selected_printer !== 'easy_crm_network' &&
                        printers.includes(data.selected_printer) &&
                        !isVirtualOrOfficePrinterName(data.selected_printer)
                    ) {
                        chosenPrinter = data.selected_printer;
                    } else if (
                        localSaved &&
                        localSaved !== 'easy_crm_network' &&
                        printers.includes(localSaved) &&
                        !isVirtualOrOfficePrinterName(localSaved)
                    ) {
                        chosenPrinter = localSaved;
                    } else {
                        chosenPrinter = thermalPrinter || 'easy_crm_network';
                    }
                } else if (localSaved && localSaved !== 'easy_crm_network' && printers.includes(localSaved) && !isVirtualOrOfficePrinterName(localSaved)) {
                    chosenPrinter = localSaved;
                }

                currentPrinterSettings = {
                    printer_name: chosenPrinter,
                    label_size: data.label_size || '30x20',
                    barcode_stretch: data.barcode_stretch !== false,
                    printers: printers,
                    printers_detailed: printersDetailed,
                    host_name: hostName,
                    primary_print_host: primaryHost,
                    is_this_primary_host: isThisPrimary,
                    is_print_server_enabled: isPrintServerEnabled,
                    native_print_worker: nativeWorker,
                    thermal_printer: thermalPrinter
                };
                renderPrinterSettingsUI();
                refreshNetworkPrintStatus();
            }
        })
        .catch(err => console.error("Error loading printer settings:", err));
}

function renderPrinterSettingsUI() {
    const sel = document.getElementById("setting-printer-name");
    const sizeSel = document.getElementById("setting-printer-label-size");
    const stretchCheck = document.getElementById("setting-printer-barcode-stretch");
    const serverCheck = document.getElementById("setting-printer-is-server");
    const serverHint = document.getElementById("setting-printer-is-server-hint");
    const statusText = document.getElementById("printer-status-text");
    const hasThermal = hasLocalThermalPrinter(currentPrinterSettings.printers);
    const primaryHost = (currentPrinterSettings.primary_print_host || '').trim();
    const hostName = (currentPrinterSettings.host_name || '').trim();
    const detailMap = new Map(
        (currentPrinterSettings.printers_detailed || []).map(d => [d.name, d])
    );

    if (sel) {
        sel.innerHTML = '';

        // 1. Network Printer Option
        const netGroup = document.createElement("optgroup");
        netGroup.label = "🌐 Сетевая печать Easy CRM";
        const netOpt = document.createElement("option");
        netOpt.value = "easy_crm_network";
        netOpt.textContent = primaryHost
            ? `🌐 На кассу: ${primaryHost} (по сети)`
            : "🌐 Кассовый принтер Easy CRM (по сети)";
        if (currentPrinterSettings.printer_name === 'easy_crm_network') {
            netOpt.selected = true;
        }
        netGroup.appendChild(netOpt);
        sel.appendChild(netGroup);

        // 2. Local Windows Printers
        const locGroup = document.createElement("optgroup");
        locGroup.label = "🔌 Локальные принтеры (USB / Windows)";
        const defOpt = document.createElement("option");
        defOpt.value = "";
        defOpt.textContent = "Автовыбор (живой термопринтер)";
        if (!currentPrinterSettings.printer_name) {
            defOpt.selected = true;
        }
        locGroup.appendChild(defOpt);

        currentPrinterSettings.printers.forEach(p => {
            const opt = document.createElement("option");
            opt.value = p;
            const info = detailMap.get(p);
            const stateSuffix = info ? (info.is_offline ? " [оффлайн]" : (info.port_name ? ` [${info.port_name}]` : "")) : "";
            opt.textContent = (isThermalPrinterName(p) ? "🖨️ " : "📄 ") + p + stateSuffix;
            if (p === currentPrinterSettings.printer_name) {
                opt.selected = true;
            }
            locGroup.appendChild(opt);
        });
        sel.appendChild(locGroup);

        if (statusText) {
            if (currentPrinterSettings.printer_name === 'easy_crm_network') {
                statusText.textContent = primaryHost
                    ? `Сетевой → касса ${primaryHost}`
                    : "Режим: Сетевой (через кассу)";
            } else if (hasThermal) {
                const activeTherm = getVerifiedLocalThermalPrinter(currentPrinterSettings.printers, currentPrinterSettings.printer_name);
                statusText.textContent = activeTherm ? `Кассовый: ${activeTherm}` : `Принтеров: ${currentPrinterSettings.printers.length}`;
            } else if (currentPrinterSettings.printers.length > 0) {
                statusText.textContent = `Локальные ПК: ${currentPrinterSettings.printers.length} (нет термо)`;
            } else {
                statusText.textContent = "Веб-режим (сетевая очередь)";
            }
        }
    }

    if (sizeSel && currentPrinterSettings.label_size) {
        sizeSel.value = currentPrinterSettings.label_size;
    }

    if (stretchCheck) {
        stretchCheck.checked = currentPrinterSettings.barcode_stretch;
    }

    if (serverCheck) {
        if (!hostName) {
            serverCheck.checked = false;
            serverCheck.disabled = true;
            if (serverHint) {
                serverHint.textContent = primaryHost
                    ? `Сейчас главная касса печати: ${primaryHost}. Чтобы сменить её, откройте Настройки в десктоп-приложении на нужном компьютере.`
                    : `Настройка доступна в Windows-приложении Easy CRM на кассовом компьютере.`;
            }
        } else {
            serverCheck.disabled = false;
            serverCheck.checked = Boolean(currentPrinterSettings.is_print_server_enabled);
            if (serverHint) {
                if (currentPrinterSettings.is_this_primary_host) {
                    serverHint.textContent = `✅ Этот компьютер (${hostName}) закреплён в базе как главная касса печати. Остальные машины автоматически шлют задания сюда.`;
                } else if (primaryHost) {
                    serverHint.textContent = `Этот ПК: ${hostName}. Сейчас главная касса: ${primaryHost}. Если поставить галочку здесь — главным станет ${hostName}.`;
                } else {
                    serverHint.textContent = `Поставьте галочку на компьютере, к которому подключён термопринтер (${hostName}), чтобы остальные ПК и браузер слали печать на него.`;
                }
            }
        }
    }
}

function refreshPrintersList() {
    showToastMessage("Поиск принтеров...");
    loadPrinterSettings().then(() => {
        showToastMessage("Список принтеров обновлен!");
    });
}

function saveThermalPrinterSettings(fromCheckboxToggle = false) {
    const sel = document.getElementById("setting-printer-name");
    const sizeSel = document.getElementById("setting-printer-label-size");
    const stretchCheck = document.getElementById("setting-printer-barcode-stretch");
    const serverCheck = document.getElementById("setting-printer-is-server");

    const isServer = serverCheck ? Boolean(serverCheck.checked) : false;
    let chosenPrinter = sel ? sel.value : '';

    if (fromCheckboxToggle && serverCheck) {
        if (isServer && (!chosenPrinter || chosenPrinter === 'easy_crm_network') && currentPrinterSettings.thermal_printer) {
            chosenPrinter = currentPrinterSettings.thermal_printer;
            if (sel) sel.value = chosenPrinter;
        } else if (!isServer && currentPrinterSettings.primary_print_host && !currentPrinterSettings.is_this_primary_host) {
            chosenPrinter = 'easy_crm_network';
            if (sel) sel.value = chosenPrinter;
        }
    }

    const payload = {
        printer_name: chosenPrinter,
        label_size: sizeSel ? sizeSel.value : '30x20',
        barcode_stretch: stretchCheck ? stretchCheck.checked : true,
        is_print_server: serverCheck && !serverCheck.disabled ? isServer : undefined,
        host_name: currentPrinterSettings.host_name || ''
    };

    localStorage.setItem('easycrm_local_printer_name', payload.printer_name);
    if (serverCheck && !serverCheck.disabled) {
        localStorage.setItem('easycrm_is_print_server', isServer ? 'true' : 'false');
    }

    fetch('/api/settings/printer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
    .then(res => res.json())
    .then(data => {
        if (data.success) {
            currentPrinterSettings.printer_name = payload.printer_name;
            currentPrinterSettings.label_size = payload.label_size;
            currentPrinterSettings.barcode_stretch = payload.barcode_stretch;
            if (data.primary_print_host !== undefined) {
                currentPrinterSettings.primary_print_host = data.primary_print_host || '';
                currentPrinterSettings.is_this_primary_host = Boolean(data.is_this_primary_host);
                currentPrinterSettings.is_print_server_enabled = serverCheck && !serverCheck.disabled ? isServer : currentPrinterSettings.is_this_primary_host;
            }
            if (fromCheckboxToggle) {
                loadPrinterSettings();
            } else {
                renderPrinterSettingsUI();
                refreshNetworkPrintStatus();
            }
            if (serverCheck && !serverCheck.disabled && isServer) {
                showToastMessage(`🖨️ Машина ${currentPrinterSettings.host_name || 'эта касса'} назначена главным сервером печати!`);
            } else {
                showToastMessage(
                    payload.printer_name === 'easy_crm_network'
                        ? "Настроен сетевой принтер (печать через кассу)!"
                        : "Настройки принтера успешно сохранены!"
                );
            }
        } else {
            alert(data.message || "Ошибка сохранения настроек");
        }
    })
    .catch(err => alert("Ошибка соединения: " + err));
}

async function retryPrintQueueJob(jobId) {
    try {
        const res = await fetch('/api/print/queue/retry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: Number(jobId) })
        });
        const data = await res.json();
        if (data.success) {
            showToastMessage(`🔄 Задание #${jobId} повторно отправлено в очередь печати`);
            refreshNetworkPrintStatus();
        } else {
            alert(data.message || "Не удалось повторить задание");
        }
    } catch (e) {
        alert("Ошибка соединения: " + e);
    }
}

function handleHeaderPrintPillClick(role) {
    if (role === 'owner' && typeof showTab === 'function') {
        showTab('tab-settings');
        setTimeout(() => {
            const el = document.getElementById('settings-network-print-status');
            if (el && typeof el.scrollIntoView === 'function') {
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            refreshNetworkPrintStatus();
        }, 120);
        return;
    }
    const last = window._lastPrintQueueStatusData;
    if (!last) {
        refreshNetworkPrintStatus();
        showToastMessage('Проверка статуса принтера...');
        return;
    }
    const st = (last.stations || [])[0];
    const failed = Number(last.failed_count || 0);
    const pending = Number(last.pending_count || 0);
    if (st) {
        window.appAlert(
            `Активная касса печати: ${st.host_name || 'Касса'} — ${st.printer_name} (v${st.app_version || '?'})\n` +
            `В очереди: ${pending} • Ошибок за 24ч: ${failed}`,
            '🖨️ Статус принтера'
        );
    } else {
        window.appAlert(
            last.primary_host_online_no_printer
                ? `Касса ${last.primary_print_host || ''} в сети, но USB-термопринтер не обнаружен. Проверьте кабель и питание Xprinter.`
                : `Касса с термопринтером сейчас не видна в сети. Убедитесь, что Easy CRM запущен на кассовом ПК.`,
            '🟠 Принтер не в сети'
        );
    }
}

function updateHeaderPrintPills(data) {
    window._lastPrintQueueStatusData = data;
    const pills = [
        document.getElementById('cashier-header-print-pill'),
        document.getElementById('owner-header-print-pill'),
    ].filter(Boolean);
    if (pills.length === 0) return;

    const stations = Array.isArray(data.stations) ? data.stations : [];
    const activeStation = stations.length > 0 ? stations[0] : null;
    const pendingCount = Number(data.pending_count || 0);
    const failedCount = Number(data.failed_count || 0);
    const primaryNoPrinter = Boolean(data.primary_host_online_no_printer);

    let text = '🟠 Принтер оффлайн';
    let bg = 'rgba(245, 158, 11, 0.14)';
    let bd = 'rgba(245, 158, 11, 0.45)';
    let fg = '#fde68a';

    if (failedCount > 0) {
        text = `🔴 Ошибка печати (${failedCount})`;
        bg = 'rgba(239, 68, 68, 0.18)';
        bd = 'rgba(239, 68, 68, 0.55)';
        fg = '#fca5a5';
    } else if (pendingCount > 0) {
        text = `⏳ Печать: ${pendingCount}`;
        bg = 'rgba(56, 189, 248, 0.16)';
        bd = 'rgba(56, 189, 248, 0.5)';
        fg = '#7dd3fc';
    } else if (activeStation) {
        text = '🟢 Принтер онлайн';
        bg = 'rgba(0, 230, 118, 0.12)';
        bd = 'rgba(0, 230, 118, 0.4)';
        fg = '#6ee7b7';
    } else if (primaryNoPrinter) {
        text = '🟡 Нет USB-принтера';
    }

    pills.forEach(p => {
        p.textContent = text;
        p.style.background = bg;
        p.style.borderColor = bd;
        p.style.color = fg;
    });
}

async function refreshNetworkPrintStatus() {
    const modalEl = document.getElementById("print-modal-network-status");
    const settingsEl = document.getElementById("settings-network-print-status");
    const pillA = document.getElementById("cashier-header-print-pill");
    const pillB = document.getElementById("owner-header-print-pill");
    if (!modalEl && !settingsEl && !pillA && !pillB) return;

    const esc = (s) => String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    try {
        const res = await fetch('/api/print/queue/status');
        if (!res.ok) return;
        const data = await res.json();
        if (!data.success) return;
        updateHeaderPrintPills(data);

        const stations = Array.isArray(data.stations) ? data.stations : [];
        const jobs = Array.isArray(data.recent_jobs) ? data.recent_jobs : [];
        const activeStation = stations.length > 0 ? stations[0] : null;
        const lastJob = jobs.length > 0 ? jobs[0] : null;
        const primaryHost = (data.primary_print_host || '').trim();
        const primaryNoPrinter = Boolean(data.primary_host_online_no_printer);

        if (modalEl) {
            if (activeStation) {
                const stVer = activeStation.app_version ? ` • v${esc(activeStation.app_version)}` : '';
                const stHost = activeStation.host_name ? ` (${esc(activeStation.host_name)})` : '';
                let jobBadge = '';
                if (lastJob) {
                    if (lastJob.status === 'pending' || lastJob.status === 'processing') {
                        jobBadge = `<span style="margin-left: 8px; color: #38bdf8;">• ⏳ Очередь #${lastJob.id}</span>`;
                    } else if (lastJob.status === 'failed') {
                        jobBadge = `<span style="margin-left: 8px; color: #f87171;">• ❌ Ошибка #${lastJob.id}: ${esc(lastJob.error_message || 'принтер')}</span>`;
                    }
                }
                modalEl.style.background = 'rgba(0, 230, 118, 0.08)';
                modalEl.style.borderColor = 'rgba(0, 230, 118, 0.32)';
                modalEl.style.color = '#d1fae5';
                modalEl.innerHTML = `🟢 Кассовый принтер в сети: <strong>${esc(activeStation.printer_name)}</strong>${stHost}${stVer}${jobBadge}`;
            } else if (primaryNoPrinter && primaryHost) {
                modalEl.style.background = 'rgba(245, 158, 11, 0.12)';
                modalEl.style.borderColor = 'rgba(245, 158, 11, 0.45)';
                modalEl.style.color = '#fde68a';
                modalEl.innerHTML = `🟡 Касса <strong>${esc(primaryHost)}</strong> в сети, но USB-термопринтер не найден — проверьте кабель и питание Xprinter.`;
            } else {
                modalEl.style.background = 'rgba(245, 158, 11, 0.1)';
                modalEl.style.borderColor = 'rgba(245, 158, 11, 0.35)';
                modalEl.style.color = '#fde68a';
                modalEl.innerHTML = primaryHost
                    ? `🟠 Назначенная касса <strong>${esc(primaryHost)}</strong> сейчас не в сети — запустите Easy CRM на этом ПК.`
                    : `🟠 Главная касса печати не назначена — поставьте галочку «Эта касса с принтером» в Настройках на кассовом ПК.`;
            }
        }

        if (settingsEl) {
            let html = '';
            if (activeStation) {
                const stVer = activeStation.app_version ? ` (v${esc(activeStation.app_version)})` : '';
                const stHost = activeStation.host_name ? `${esc(activeStation.host_name)} — ` : '';
                html += `<div style="color: #6ee7b7; font-weight: 700; margin-bottom: 6px;">🟢 Активная касса печати: ${stHost}${esc(activeStation.printer_name)}${stVer}</div>`;
            } else if (primaryNoPrinter && primaryHost) {
                html += `<div style="color: #fde68a; font-weight: 700; margin-bottom: 6px;">🟡 Касса ${esc(primaryHost)} в сети, но USB-термопринтер не обнаружен — проверьте USB/питание принтера.</div>`;
            } else if (primaryHost) {
                html += `<div style="color: #fbbf24; font-weight: 700; margin-bottom: 6px;">🟠 Назначенная касса ${esc(primaryHost)} сейчас оффлайн — запустите Easy CRM на этом ПК.</div>`;
            } else {
                html += `<div style="color: #fbbf24; font-weight: 700; margin-bottom: 6px;">🟠 Главная касса не выбрана — поставьте галочку «Эта касса с принтером» на кассовом ПК с Xprinter.</div>`;
            }

            if (jobs.length > 0) {
                html += `<div style="font-size: 0.78rem; color: var(--text-secondary); display: flex; flex-direction: column; gap: 4px;">`;
                jobs.slice(0, 4).forEach(j => {
                    const icon = j.status === 'printed' ? '✅' : (j.status === 'failed' ? '❌' : '⏳');
                    const who = j.executed_printer ? ` → ${esc(j.executed_printer)}` : '';
                    const errTxt = (j.status === 'failed' && j.error_message) ? ` (${esc(j.error_message)})` : '';
                    const retryBtn = (j.status === 'failed' || j.status === 'printed')
                        ? ` <button type="button" onclick="retryPrintQueueJob(${Number(j.id)})" style="margin-left: 6px; padding: 1px 7px; font-size: 0.72rem; border-radius: 5px; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.08); color: #fff; cursor: pointer;">↻ Повторить</button>`
                        : '';
                    html += `<div>${icon} #${j.id} • <code>${esc(j.barcode)}</code> • ${esc(j.product_name || 'Товар')} (${j.count || 1} шт.) от ${esc(j.sender_name || 'Сотрудник')}${who}${errTxt}${retryBtn}</div>`;
                });
                html += `</div>`;
            }
            settingsEl.innerHTML = html;
        }
    } catch (e) {
        // silent
    }
}

// Background Print Queue Worker: Runs natively inside Rust desktop app when available; JS fallback for local browser only
setInterval(() => {
    if (!document.hidden) refreshNetworkPrintStatus();
}, 15000);
setTimeout(refreshNetworkPrintStatus, 1800);

let isPollingPrintQueue = false;
async function pollPrintQueue() {
    if (isPollingPrintQueue || (currentPrinterSettings && currentPrinterSettings.native_print_worker)) return;

    // A computer without a physical thermal printer MUST NOT consume cashier thermal jobs!
    const localPrinter = getVerifiedLocalThermalPrinter(
        currentPrinterSettings.printers,
        currentPrinterSettings.printer_name
    );
    if (!localPrinter) {
        return;
    }

    const isServerSaved = localStorage.getItem('easycrm_is_print_server');
    if (isServerSaved === 'false') {
        return;
    }

    isPollingPrintQueue = true;
    try {
        const params = new URLSearchParams({
            target: 'cashier',
            printer: localPrinter,
            host: currentPrinterSettings.host_name || 'Cashier-PC',
            ver: window.EASY_CRM_VERSION || '3.19'
        });
        const res = await fetch(`/api/print/queue/pending?${params.toString()}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && Array.isArray(data.jobs) && data.jobs.length > 0) {
            for (const job of data.jobs) {
                try {
                    const printRes = await fetch('/api/print', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            barcode: job.barcode,
                            name: job.product_name,
                            price: job.price,
                            count: job.count || 1,
                            label_size: job.label_size || currentPrinterSettings.label_size || '30x20',
                            printer_name: localPrinter,
                            image_base64: job.image_base64 || '',
                            tspl_raw: job.tspl_raw || '',
                            is_network: false,
                            from_queue: true
                        })
                    });
                    let pData = { success: false, message: 'Ошибка ответа локальной печати' };
                    try {
                        pData = await printRes.json();
                    } catch (parseErr) {
                        pData = { success: false, message: 'Некорректный JSON от службы печати' };
                    }
                    await fetch('/api/print/queue/done', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            id: job.id,
                            error: pData.success ? null : (pData.message || 'Ошибка печати'),
                            executed_by: currentPrinterSettings.host_name || 'Cashier-PC',
                            executed_printer: localPrinter
                        })
                    });
                    if (pData.success) {
                        if (typeof showToastMessage === 'function') {
                            showToastMessage(`🖨️ Сетевая печать (${localPrinter}): ${job.product_name || 'Этикетка'} (${job.count || 1} шт.) от ${job.sender_name || 'Сотрудник'}`);
                        }
                    } else if (typeof showToastMessage === 'function') {
                        showToastMessage(`❌ Ошибка сетевой печати: ${pData.message || 'проверьте принтер'}`);
                    }
                    refreshNetworkPrintStatus();
                } catch (jobErr) {
                    console.error("Error executing network print job:", jobErr);
                    await fetch('/api/print/queue/done', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            id: job.id,
                            error: String(jobErr || 'Исключение печати'),
                            executed_by: currentPrinterSettings.host_name || 'Cashier-PC',
                            executed_printer: localPrinter
                        })
                    }).catch(() => {});
                }
            }
        }
    } catch (e) {
        // silent
    } finally {
        isPollingPrintQueue = false;
    }
}
setInterval(pollPrintQueue, 2500);

function generateTsplFromCanvas(canvas, labelSize = '30x20', count = 1) {
    const sizes = {
        '30x20': { w_mm: 30, h_mm: 20, dots_w: 240, dots_h: 160 },
        '40x25': { w_mm: 40, h_mm: 25, dots_w: 320, dots_h: 200 },
        '58x30': { w_mm: 58, h_mm: 30, dots_w: 464, dots_h: 240 },
        '58x40': { w_mm: 58, h_mm: 40, dots_w: 464, dots_h: 320 }
    };
    const cfg = sizes[labelSize] || sizes['30x20'];
    const targetW = cfg.dots_w;
    const targetH = cfg.dots_h;
    const widthBytes = Math.ceil(targetW / 8);

    // If caller already rendered 1:1 native thermal dots canvas, read directly without any blur resampling
    let srcCanvas = canvas;
    if (canvas.width !== targetW || canvas.height !== targetH) {
        const offCanvas = document.createElement("canvas");
        offCanvas.width = targetW;
        offCanvas.height = targetH;
        const offCtx = offCanvas.getContext("2d");
        offCtx.fillStyle = "#ffffff";
        offCtx.fillRect(0, 0, targetW, targetH);
        offCtx.imageSmoothingEnabled = false;
        offCtx.drawImage(canvas, 0, 0, targetW, targetH);
        srcCanvas = offCanvas;
    }

    const imgData = srcCanvas.getContext("2d").getImageData(0, 0, targetW, targetH);
    const pixels = imgData.data;

    const totalBytes = widthBytes * targetH;
    const bitmapBytes = new Uint8Array(totalBytes);

    let bytePos = 0;
    for (let y = 0; y < targetH; y++) {
        for (let b = 0; b < widthBytes; b++) {
            let byteVal = 0;
            for (let bit = 0; bit < 8; bit++) {
                const x = b * 8 + bit;
                if (x < targetW) {
                    const idx = (y * targetW + x) * 4;
                    const r = pixels[idx];
                    const g = pixels[idx + 1];
                    const b_val = pixels[idx + 2];
                    const lum = 0.299 * r + 0.587 * g + 0.114 * b_val;
                    // TSPL BITMAP Mode 0 (OVERWRITE):
                    //   Bit 1 = White dot (Heater OFF / Clean white paper)
                    //   Bit 0 = Black dot (Heater ON / Solid black dot)
                    // Threshold 196 preserves anti-aliased strokes cleanly without thin broken gaps on 203 dpi
                    if (lum >= 196) {
                        byteVal |= (0x80 >> bit);
                    }
                } else {
                    byteVal |= (0x80 >> bit);
                }
            }
            bitmapBytes[bytePos++] = byteVal;
        }
    }

    const header = `SIZE ${cfg.w_mm} mm, ${cfg.h_mm} mm\r\nGAP 2 mm, 0 mm\r\nDIRECTION 1\r\nREFERENCE 0,0\r\nCLS\r\nBITMAP 0,0,${widthBytes},${targetH},0,`;
    const footer = `\r\nPRINT ${Math.max(1, count)},1\r\n`;

    const encoder = new TextEncoder();
    const headerBytes = encoder.encode(header);
    const footerBytes = encoder.encode(footer);

    const fullCmd = new Uint8Array(headerBytes.length + bitmapBytes.length + footerBytes.length);
    fullCmd.set(headerBytes, 0);
    fullCmd.set(bitmapBytes, headerBytes.length);
    fullCmd.set(footerBytes, headerBytes.length + bitmapBytes.length);

    let binary = "";
    const len = fullCmd.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(fullCmd[i]);
    }
    return btoa(binary);
}

function buildSharpBarcodeCanvas(bCode, targetMinW, targetMaxW, barH) {
    if (typeof JsBarcode !== 'function' || !bCode) return null;
    const isShortDigits = /^\d{4,7}$/.test(bCode);
    const candidates = isShortDigits
        ? [
            { format: "CODE128B", width: 2 },
            { format: "CODE128", width: 3 },
            { format: "CODE128", width: 2 },
            { format: "CODE128B", width: 3 },
            { format: "CODE128", width: 4 }
        ]
        : [
            { format: "CODE128", width: 3 },
            { format: "CODE128", width: 2 },
            { format: "CODE128", width: 4 },
            { format: "CODE128", width: 1 }
        ];

    // Pass 1: find an integer module width fitting strictly in [targetMinW .. targetMaxW] (zero resampling moire)
    for (const cand of candidates) {
        try {
            const c = document.createElement("canvas");
            JsBarcode(c, bCode, {
                format: cand.format,
                width: cand.width,
                height: Math.max(24, Math.round(barH)),
                displayValue: false,
                margin: 0,
                background: "#ffffff",
                lineColor: "#000000"
            });
            if (c.width >= targetMinW && c.width <= targetMaxW) {
                return { canvas: c, drawW: c.width, exact: true };
            }
        } catch (e) {}
    }

    // Pass 2: largest integer width <= targetMaxW (preferred over fractional scaling)
    let bestFitting = null;
    for (const cand of candidates) {
        try {
            const c = document.createElement("canvas");
            JsBarcode(c, bCode, {
                format: cand.format,
                width: cand.width,
                height: Math.max(24, Math.round(barH)),
                displayValue: false,
                margin: 0,
                background: "#ffffff",
                lineColor: "#000000"
            });
            if (c.width <= targetMaxW && (!bestFitting || c.width > bestFitting.drawW)) {
                bestFitting = { canvas: c, drawW: c.width, exact: true };
            }
        } catch (e) {}
    }
    if (bestFitting && bestFitting.drawW >= Math.round(targetMinW * 0.85)) {
        return bestFitting;
    }

    // Fallback for long alphanumeric strings: clamp cleanly into targetMaxW without smoothing
    try {
        const c = document.createElement("canvas");
        JsBarcode(c, bCode, {
            format: "CODE128",
            width: 2,
            height: Math.max(24, Math.round(barH)),
            displayValue: false,
            margin: 0,
            background: "#ffffff",
            lineColor: "#000000"
        });
        return { canvas: c, drawW: Math.min(c.width, targetMaxW), exact: false };
    } catch (e) {
        return null;
    }
}

function renderLabelLayout(canvas, cfg, scale, barcode, name, price, barcodeStretch = true) {
    const w = Math.round(cfg.dots_w * scale);
    const h = Math.round(cfg.dots_h * scale);
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");

    // 1. Pure solid white background
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#000000";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";

    // Physical die-cut center compensation (+6 dots right on 30x20 prevents left-edge crowding on XP-Q371U)
    const centerX = Math.round(w / 2 + cfg.offsetX * scale);
    const safePadL = Math.round(cfg.sidePad * scale);
    const safePadR = Math.round(cfg.sidePad * scale);
    const maxTextW = Math.max(80, Math.min(centerX - safePadL, w - safePadR - centerX) * 2);

    const cleanName = (name || "Товар").replace(/\s+/g, " ").trim() || "Товар";
    const fontStack = "Tahoma, Verdana, Arial, sans-serif";
    const priceFontStack = "Arial, Tahoma, sans-serif";

    // Helper: wrap text accurately using actual pixel measurements
    const wrapByWidth = (text, fontPx, maxLines) => {
        ctx.font = `700 ${fontPx}px ${fontStack}`;
        const words = text.split(" ").filter(Boolean);
        const lines = [];
        let cur = "";
        for (let word of words) {
            const test = cur ? (cur + " " + word) : word;
            if (ctx.measureText(test).width <= maxTextW) {
                cur = test;
            } else {
                if (cur) lines.push(cur);
                while (ctx.measureText(word).width > maxTextW && word.length > 1) {
                    let cut = word.length - 1;
                    while (cut > 1 && ctx.measureText(word.slice(0, cut)).width > maxTextW) cut--;
                    lines.push(word.slice(0, cut));
                    word = word.slice(cut);
                }
                cur = word;
            }
        }
        if (cur) lines.push(cur);
        if (lines.length === 0) return ["Товар"];
        if (lines.length > maxLines) {
            const clipped = lines.slice(0, maxLines);
            let last = clipped[maxLines - 1];
            while (last.length > 1 && ctx.measureText(last + "...").width > maxTextW) {
                last = last.slice(0, -1);
            }
            clipped[maxLines - 1] = last.trimEnd() + "...";
            return clipped;
        }
        return lines;
    };

    // Pick crispest bold title size that fits within maxTextW (prefer 1-2 lines, fallback 3 lines)
    let titleFontSize = Math.round(cfg.title2 * scale);
    let wrappedLines = wrapByWidth(cleanName, titleFontSize, 2);
    if (wrappedLines.length === 1 && ctx.measureText(wrappedLines[0]).width <= maxTextW * 0.92) {
        // Test larger single-line size first
        const singleTestPx = Math.round(cfg.title1 * scale);
        ctx.font = `700 ${singleTestPx}px ${fontStack}`;
        if (ctx.measureText(cleanName).width <= maxTextW) {
            titleFontSize = singleTestPx;
            wrappedLines = [cleanName];
        }
    } else if (wrappedLines.length === 2 && wrappedLines[1].endsWith("...")) {
        // Switch to 3 lines cleanly instead of truncating too aggressively
        titleFontSize = Math.round(cfg.title3 * scale);
        wrappedLines = wrapByWidth(cleanName, titleFontSize, 3);
    }

    // Shrink 1px per step if any single word slightly exceeded maxTextW
    while (titleFontSize > Math.round(cfg.titleMin * scale)) {
        ctx.font = `700 ${titleFontSize}px ${fontStack}`;
        if (wrappedLines.every(l => ctx.measureText(l).width <= maxTextW)) break;
        titleFontSize -= 1;
    }

    const lineStep = Math.round(titleFontSize + cfg.lineGap * scale);
    const titleStartY = Math.round((wrappedLines.length >= 3 ? cfg.topMargin3 : cfg.topMargin) * scale);

    ctx.font = `700 ${titleFontSize}px ${fontStack}`;
    let curY = titleStartY;
    for (const line of wrappedLines) {
        ctx.fillText(line, centerX, curY);
        curY += lineStep;
    }
    const titleEndY = curY;

    // 2. Price at bottom (crisp heavy bold, auto-fit to maxTextW)
    const priceVal = parseFloat(price) || 0;
    const priceText = `${formatCurrency(priceVal)} сум`;
    let priceFontSize = Math.round(cfg.pricePx * scale);
    while (priceFontSize > Math.round(cfg.priceMin * scale)) {
        ctx.font = `700 ${priceFontSize}px ${priceFontStack}`;
        if (ctx.measureText(priceText).width <= maxTextW) break;
        priceFontSize -= 1;
    }
    ctx.textBaseline = "bottom";
    const priceBottomY = h - Math.round(cfg.bottomPad * scale);
    ctx.font = `700 ${priceFontSize}px ${priceFontStack}`;
    ctx.fillText(priceText, centerX, priceBottomY);
    const priceTopY = priceBottomY - Math.round(priceFontSize * 0.92);

    // 3. Barcode + Bold Human-Readable Digits centered in middle area
    const bCode = String(barcode || "").trim();
    const digitsFontSize = Math.round(cfg.digitsPx * scale);
    const digitsBottomY = priceTopY - Math.round(cfg.priceDigitsGap * scale);
    const digitsTopY = digitsBottomY - Math.round(digitsFontSize * 0.9);

    if (bCode) {
        ctx.font = `700 ${digitsFontSize}px ${fontStack}`;
        const spacedDigits = bCode.length <= 7 ? bCode.split('').join(' ') : bCode;
        ctx.fillText(spacedDigits, centerX, digitsBottomY);

        const barAreaTop = titleEndY + Math.round(cfg.titleBarGap * scale);
        const barAreaBottom = digitsTopY - Math.round(cfg.barDigitsGap * scale);
        const availBarH = Math.max(Math.round(32 * scale), barAreaBottom - barAreaTop);
        const barH = Math.min(Math.round(cfg.barMaxH * scale), availBarH);
        const barTopOffset = Math.max(0, Math.round((availBarH - barH) / 2));

        const maxAllowedHalf = Math.min(centerX - Math.round(cfg.barSidePad * scale), w - Math.round(cfg.barSidePad * scale) - centerX);
        const baseTargetMin = Math.round((barcodeStretch ? 0.66 : 0.56) * cfg.dots_w);
        const baseTargetMax = Math.min(Math.floor((maxAllowedHalf * 2) / scale), Math.round((barcodeStretch ? 0.80 : 0.70) * cfg.dots_w));

        const bcBuilt = buildSharpBarcodeCanvas(bCode, baseTargetMin, baseTargetMax, Math.round(barH / scale));
        if (bcBuilt) {
            const drawW = Math.round(bcBuilt.drawW * scale);
            const drawH = Math.round(barH);
            const bcX = Math.round(centerX - drawW / 2);
            const bcY = barAreaTop + barTopOffset;

            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(bcBuilt.canvas, bcX, bcY, drawW, drawH);
        }
    }
}

function generateLabelPackage(barcode, name, price, labelSize, count = 1, barcodeStretch = true) {
    const configs = {
        '30x20': {
            dots_w: 240, dots_h: 160,
            offsetX: 6, sidePad: 10, barSidePad: 16,
            topMargin: 14, topMargin3: 12, bottomPad: 7,
            title1: 15, title2: 13, title3: 11, titleMin: 10, lineGap: 2,
            digitsPx: 15, pricePx: 24, priceMin: 17,
            titleBarGap: 3, barDigitsGap: 4, priceDigitsGap: 3, barMaxH: 64
        },
        '40x25': {
            dots_w: 320, dots_h: 200,
            offsetX: 4, sidePad: 12, barSidePad: 20,
            topMargin: 14, topMargin3: 12, bottomPad: 9,
            title1: 18, title2: 16, title3: 13, titleMin: 11, lineGap: 3,
            digitsPx: 17, pricePx: 29, priceMin: 20,
            titleBarGap: 5, barDigitsGap: 5, priceDigitsGap: 4, barMaxH: 80
        },
        '58x30': {
            dots_w: 464, dots_h: 240,
            offsetX: 0, sidePad: 16, barSidePad: 28,
            topMargin: 14, topMargin3: 12, bottomPad: 11,
            title1: 22, title2: 19, title3: 15, titleMin: 12, lineGap: 3,
            digitsPx: 20, pricePx: 36, priceMin: 24,
            titleBarGap: 6, barDigitsGap: 6, priceDigitsGap: 5, barMaxH: 96
        },
        '58x40': {
            dots_w: 464, dots_h: 320,
            offsetX: 0, sidePad: 16, barSidePad: 28,
            topMargin: 18, topMargin3: 16, bottomPad: 14,
            title1: 25, title2: 22, title3: 18, titleMin: 14, lineGap: 4,
            digitsPx: 22, pricePx: 42, priceMin: 28,
            titleBarGap: 10, barDigitsGap: 8, priceDigitsGap: 6, barMaxH: 130
        }
    };
    const szKey = (labelSize && configs[labelSize]) ? labelSize : '30x20';
    const cfg = configs[szKey];

    // 1. Native 1:1 203dpi canvas for zero-blur TSPL thermal printing
    const thermalCanvas = document.createElement("canvas");
    renderLabelLayout(thermalCanvas, cfg, 1, barcode, name, price, barcodeStretch);

    // 2. Crisp 2.5x canvas for preview modal & Windows PrintDocument fallback
    const previewCanvas = document.createElement("canvas");
    renderLabelLayout(previewCanvas, cfg, 2.5, barcode, name, price, barcodeStretch);

    const dataUrl = previewCanvas.toDataURL("image/png");
    let tsplRaw = "";
    try {
        tsplRaw = generateTsplFromCanvas(thermalCanvas, szKey, count);
    } catch (e) {
        console.warn("TSPL generation error:", e);
    }

    return { dataUrl, tsplRaw, canvas: previewCanvas, thermalCanvas };
}

function generateLabelDataUrl(barcode, name, price, labelSize, barcodeStretch = true) {
    return generateLabelPackage(barcode, name, price, labelSize, 1, barcodeStretch).dataUrl;
}

function testThermalPrinter() {
    const sel = document.getElementById("setting-printer-name");
    const sizeSel = document.getElementById("setting-printer-label-size");
    const stretchCheck = document.getElementById("setting-printer-barcode-stretch");

    const btn = document.getElementById("btn-printer-test-print");
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span>⏳</span><span>Печать...</span>';
    }

    const labelSize = sizeSel ? sizeSel.value : (currentPrinterSettings.label_size || '30x20');
    let pkg = null;
    try {
        pkg = generateLabelPackage("71803", "Чехол Samsung A27 книжка", 45000, labelSize, 1, stretchCheck ? stretchCheck.checked : true);
    } catch(e) {
        console.warn("Failed to generate test canvas:", e);
    }

    const targetPrinter = sel ? sel.value : (currentPrinterSettings.printer_name || '');
    const isNetwork = (targetPrinter === 'easy_crm_network');
    const senderLabel = currentPrinterSettings.host_name || (window.location.hostname && window.location.hostname !== '127.0.0.1' ? window.location.hostname : 'Сотрудник');
    fetch('/api/print/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            barcode: '71803',
            name: 'Чехол Samsung A27 книжка (Образец)',
            price: 45000,
            printer_name: targetPrinter,
            is_network: isNetwork,
            sender_name: senderLabel,
            label_size: labelSize,
            barcode_stretch: stretchCheck ? stretchCheck.checked : true,
            image_base64: pkg ? pkg.dataUrl : "",
            tspl_raw: pkg ? pkg.tsplRaw : ""
        })
    })
    .then(res => res.json())
    .then(data => {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<span>🖨️</span><span>Распечатать пробную этикетку</span>';
        }
        if (data.success) {
            if (data.queued) {
                showToastMessage(`📡 Пробная этикетка отправлена на кассу (задание #${data.job_id || ''})!`);
            } else {
                showToastMessage("Пробная этикетка отправлена на принтер!");
            }
            refreshNetworkPrintStatus();
        } else {
            alert(data.message || "Ошибка пробной печати");
        }
    })
    .catch(err => {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<span>🖨️</span><span>Распечатать пробную этикетку</span>';
        }
        alert("Ошибка соединения: " + err);
    });
}

function renderPrintModalLabel(product, labelSize = '30x20') {
    const wrapper = document.getElementById("label-to-print");
    if (!wrapper || !product) return;
    wrapper.innerHTML = "";

    try {
        const dataUrl = generateLabelDataUrl(product.barcode, product.name, product.price, labelSize, currentPrinterSettings.barcode_stretch !== false);
        const img = document.createElement("img");
        img.src = dataUrl;
        img.alt = product.name || "Этикетка";
        img.className = `thermal-label-preview size-${labelSize}`;
        img.style.width = (labelSize === '58x40' || labelSize === '58x30') ? "260px" : "220px";
        img.style.height = "auto";
        img.style.borderRadius = "6px";
        img.style.border = "1px solid #d1d5db";
        img.style.boxShadow = "0 4px 15px rgba(0,0,0,0.18)";
        img.style.display = "block";
        img.style.margin = "0 auto";
        img.style.backgroundColor = "#ffffff";
        wrapper.appendChild(img);
    } catch (e) {
        console.warn("Failed to render print modal preview:", e);
    }
}

function changePrintModalLabelSize(size) {
    if (currentPrintProduct) {
        renderPrintModalLabel(currentPrintProduct, size);
    }
}

function populatePrintModalPrinters() {
    const pSel = document.getElementById("print-modal-printer-select");
    if (!pSel) return;
    pSel.innerHTML = '';

    const netOpt = document.createElement("option");
    netOpt.value = "easy_crm_network";
    const primaryHost = (currentPrinterSettings.primary_print_host || '').trim();
    netOpt.textContent = primaryHost
        ? `🌐 На кассу: ${primaryHost} (по сети)`
        : "🌐 Кассовый принтер Easy CRM (по сети)";
    pSel.appendChild(netOpt);

    const hasThermal = hasLocalThermalPrinter(currentPrinterSettings.printers);
    currentPrinterSettings.printers.forEach(p => {
        const opt = document.createElement("option");
        opt.value = p;
        const isTherm = isThermalPrinterName(p);
        opt.textContent = (isTherm ? "🖨️ " : "📄 ") + p;
        pSel.appendChild(opt);
    });

    const chosen = currentPrinterSettings.printer_name;
    if (chosen === "easy_crm_network") {
        pSel.value = "easy_crm_network";
    } else if (chosen && currentPrinterSettings.printers.includes(chosen) && !isVirtualOrOfficePrinterName(chosen)) {
        pSel.value = chosen;
    } else if (hasThermal) {
        const therm = getVerifiedLocalThermalPrinter(currentPrinterSettings.printers, '');
        pSel.value = therm || "easy_crm_network";
    } else {
        pSel.value = "easy_crm_network";
    }
}

function openPrintModal(product, count = 1) {
    if (!product) return;
    const normalizedName = (product.name || "").trim() || [product.type, product.brand, product.model, product.unique_suffix, product.further_spec].filter(Boolean).join(" ").trim();
    const resolvedProduct = normalizedName ? { ...product, name: normalizedName } : product;

    populatePrintModalPrinters();
    refreshNetworkPrintStatus();
    currentPrintProduct = resolvedProduct;
    const sizeSelect = document.getElementById("print-label-size-select");
    const currentSize = (sizeSelect && sizeSelect.value) ? sizeSelect.value : (currentPrinterSettings.label_size || '30x20');
    if (sizeSelect) {
        sizeSelect.value = currentSize;
    }

    renderPrintModalLabel(resolvedProduct, currentSize);

    const countInput = document.getElementById("print-label-count");
    if (countInput) {
        countInput.value = Math.max(1, parseInt(count) || 1);
    }

    const instruction = document.querySelector(".print-instruction");
    if (instruction) {
        instruction.innerText = "Внешний вид этикетки перед отправкой на печать:";
    }

    document.getElementById("modal-print-label").classList.add("active");
}

function triggerManualPrint(product) {

    // Open the print modal directly with 1 copy by default

    openPrintModal(product, 1);

}



function closePrintModal() {

    document.getElementById("modal-print-label").classList.remove("active");

}



// --- Stats and Reports ---
let analyticsPeriod = 'today';
let customPeriodStart = null;
let customPeriodEnd = null;
let customPeriodLabel = 'Период';

function openPeriodPickerModal() {
    const modal = document.getElementById("modal-analytics-period");
    if (!modal) return;

    const startInput = document.getElementById("input-analytics-start-date");
    const endInput = document.getElementById("input-analytics-end-date");

    const now = new Date();
    const formatYMD = (d) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    };

    if (!customPeriodStart || !customPeriodEnd) {
        const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
        if (startInput) startInput.value = formatYMD(firstDay);
        if (endInput) endInput.value = formatYMD(now);
    } else {
        if (startInput) startInput.value = customPeriodStart;
        if (endInput) endInput.value = customPeriodEnd;
    }

    updatePeriodPickerHint();

    if (startInput && !startInput.dataset.bound) {
        startInput.addEventListener('change', updatePeriodPickerHint);
        startInput.dataset.bound = '1';
    }
    if (endInput && !endInput.dataset.bound) {
        endInput.addEventListener('change', updatePeriodPickerHint);
        endInput.dataset.bound = '1';
    }

    modal.style.display = "flex";
    modal.classList.add("active");
}
window.openPeriodPickerModal = openPeriodPickerModal;

function closePeriodPickerModal() {
    const modal = document.getElementById("modal-analytics-period");
    if (modal) {
        modal.classList.remove("active");
        modal.style.display = "none";
    }
}
window.closePeriodPickerModal = closePeriodPickerModal;

function updatePeriodPickerHint() {
    const startInput = document.getElementById("input-analytics-start-date");
    const endInput = document.getElementById("input-analytics-end-date");
    const hintEl = document.getElementById("period-picker-hint");
    const textEl = document.getElementById("period-picker-hint-text");

    if (!startInput || !endInput || !hintEl || !textEl) return;

    const start = startInput.value;
    const end = endInput.value;
    if (start && end) {
        const formatDisplay = (ymd) => {
            const p = ymd.split('-');
            return `${p[2]}.${p[1]}.${p[0]}`;
        };
        textEl.innerText = `${formatDisplay(start)} — ${formatDisplay(end)}`;
        hintEl.style.display = "flex";
    } else {
        hintEl.style.display = "none";
    }
}
window.updatePeriodPickerHint = updatePeriodPickerHint;

function selectPeriodPreset(preset) {
    const now = new Date();
    const formatYMD = (d) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    };

    let start = "";
    let end = formatYMD(now);
    let label = "Период";

    if (preset === 'yesterday') {
        const yest = new Date(now);
        yest.setDate(now.getDate() - 1);
        start = formatYMD(yest);
        end = formatYMD(yest);
        label = "Вчера";
    } else if (preset === 'last7') {
        const d7 = new Date(now);
        d7.setDate(now.getDate() - 6);
        start = formatYMD(d7);
        label = "7 дней";
    } else if (preset === 'last30') {
        const d30 = new Date(now);
        d30.setDate(now.getDate() - 29);
        start = formatYMD(d30);
        label = "30 дней";
    } else if (preset === 'thisMonth') {
        const dMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        start = formatYMD(dMonth);
        label = "Этот месяц";
    } else if (preset === 'prevMonth') {
        const firstPrev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const lastPrev = new Date(now.getFullYear(), now.getMonth(), 0);
        start = formatYMD(firstPrev);
        end = formatYMD(lastPrev);
        label = "Прошлый месяц";
    } else if (preset === 'thisYear') {
        const firstYear = new Date(now.getFullYear(), 0, 1);
        start = formatYMD(firstYear);
        label = "Этот год";
    }

    const startInput = document.getElementById("input-analytics-start-date");
    const endInput = document.getElementById("input-analytics-end-date");
    if (startInput) startInput.value = start;
    if (endInput) endInput.value = end;

    updatePeriodPickerHint();
    applyCustomPeriod(start, end, label);
}
window.selectPeriodPreset = selectPeriodPreset;

function applyCustomPeriodFromInputs() {
    const startInput = document.getElementById("input-analytics-start-date");
    const endInput = document.getElementById("input-analytics-end-date");
    const start = startInput ? startInput.value : "";
    const end = endInput ? endInput.value : "";
    if (!start || !end) {
        alert("Пожалуйста, укажите дату начала и окончания периода.");
        return;
    }
    applyCustomPeriod(start, end);
}
window.applyCustomPeriodFromInputs = applyCustomPeriodFromInputs;

function applyCustomPeriod(startDate, endDate, label) {
    if (!startDate || !endDate) {
        alert("Пожалуйста, выберите начальную и конечную дату периода.");
        return;
    }
    if (startDate > endDate) {
        alert("Начальная дата не может быть позже конечной даты!");
        return;
    }

    customPeriodStart = startDate;
    customPeriodEnd = endDate;

    if (label) {
        customPeriodLabel = label;
    } else {
        const sParts = startDate.split('-');
        const eParts = endDate.split('-');
        customPeriodLabel = `${sParts[2]}.${sParts[1]} — ${eParts[2]}.${eParts[1]}`;
    }

    const labelEl = document.getElementById("label-period-custom");
    if (labelEl) labelEl.innerText = customPeriodLabel;

    const badgeEl = document.getElementById("analytics-active-period-badge");
    const badgeText = document.getElementById("analytics-active-period-text");
    if (badgeEl && badgeText) {
        const sParts = startDate.split('-');
        const eParts = endDate.split('-');
        badgeText.innerText = `${sParts[2]}.${sParts[1]}.${sParts[0]} — ${eParts[2]}.${eParts[1]}.${eParts[0]}`;
        badgeEl.style.display = "inline-flex";
    }

    analyticsPeriod = 'custom';

    document.querySelectorAll(".btn-period").forEach(b => {
        b.classList.remove("active");
        b.style.background = "transparent";
        b.style.color = "var(--text-secondary)";
    });

    const calBtn = document.getElementById("btn-period-calendar");
    if (calBtn) {
        calBtn.classList.add("active");
        calBtn.style.background = "linear-gradient(135deg, #1a73e8, #7c4dff)";
        calBtn.style.color = "white";
    }

    closePeriodPickerModal();

    loadStats(customPeriodStart, customPeriodEnd);
}
window.applyCustomPeriod = applyCustomPeriod;

function loadStats(startDate, endDate) {
    let url = '/api/dashboard/stats';
    const sDate = startDate || (analyticsPeriod === 'custom' ? customPeriodStart : null);
    const eDate = endDate || (analyticsPeriod === 'custom' ? customPeriodEnd : null);
    if (sDate && eDate) {
        url += `?start_date=${encodeURIComponent(sDate)}&end_date=${encodeURIComponent(eDate)}`;
    }

    fetch(url)
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                currentStatsData = data.stats;
                renderStats();
                if (typeof renderCharts === 'function') {
                    renderCharts(currentStatsData);
                }
            }
        })
        .catch(err => console.error("Error loading stats:", err));
}

function renderStats() {
    if (!currentStatsData) return;
    
    const s = currentStatsData;
    const periodData = analyticsPeriod === 'today' ? s.today : 
                       (analyticsPeriod === 'custom' && s.custom ? s.custom : s.all_time);
    if (!periodData) return;

    

    // Render metrics

    document.getElementById("stat-revenue").innerText = `Выручка: ${formatCurrency(periodData.revenue)} сум`;

    document.getElementById("stat-profit").innerText = `Прибыль: ${formatCurrency(periodData.profit || 0.0)} сум`;

    document.getElementById("stat-items-sold").innerText = `${periodData.items_sold} шт.`;

    document.getElementById("stat-expenses").innerText = `Расходы: ${formatCurrency(periodData.expenses || 0.0)} сум`;

    document.getElementById("stat-net-profit").innerText = `Чистая: ${formatCurrency(periodData.net_profit || 0.0)} сум`;

    document.getElementById("stat-shift-earnings").innerHTML = `Прибыль: ${formatCurrency(s.today.profit)} сум<br><small style="color: rgba(255,255,255,0.65); font-weight:500;">Выручка: ${formatCurrency(s.today.revenue)} сум</small>`;

    document.getElementById("stat-out-of-stock").innerText = `${s.out_of_stock_count} поз.`;

    document.getElementById("stat-total-products").innerText = `${s.total_products} поз.`;



    // Render Stock Valuation metrics

    const stockCost = s.inventory_value ? s.inventory_value.cost : 0.0;

    const stockRetail = s.inventory_value ? s.inventory_value.selling : 0.0;

    const stockMargin = s.inventory_value ? s.inventory_value.expected_profit : 0.0;

    

    const statStockCostEl = document.getElementById("stat-stock-cost");

    const statStockRetailEl = document.getElementById("stat-stock-retail");

    const statStockMarginEl = document.getElementById("stat-stock-margin");

    

    if (statStockCostEl) statStockCostEl.innerText = `Себест.: ${formatCurrency(stockCost)} сум`;

    if (statStockRetailEl) statStockRetailEl.innerText = `В рознице: ${formatCurrency(stockRetail)} сум`;

    if (statStockMarginEl) statStockMarginEl.innerText = `Ожид. приб: ${formatCurrency(stockMargin)} сум`;



    // Load list of out-of-stock items dynamically for the card hover tooltip

    fetch('/api/products')

        .then(res => res.json())

        .then(products => {
            const list = Array.isArray(products) ? products : (products && Array.isArray(products.products) ? products.products : []);
            const outOfStock = list.filter(p => p.stock === 0);

            const tooltipEl = document.getElementById("tooltip-out-of-stock");

            if (tooltipEl) {

                if (outOfStock.length === 0) {

                    tooltipEl.innerText = "Все товары в наличии!";

                } else {

                    const namesList = outOfStock.map(p => `• ${p.name}`).slice(0, 5).join("\n");

                    const overflowCount = outOfStock.length - 5;

                    tooltipEl.innerText = "Нет на складе:\n" + namesList + (overflowCount > 0 ? `\n...и еще ${overflowCount} поз.` : "");

                }

            }

        })

        .catch(err => console.error("Error loading products for tooltip:", err));

    

    // History table

    const histBody = document.getElementById("sales-history-tbody");

    histBody.innerHTML = "";
    if (!window.analyticsSalesMap) {
        window.analyticsSalesMap = new Map();
    }
    window.analyticsSalesMap.clear();

    if (periodData.sales_list.length === 0) {
        histBody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: var(--text-secondary);">Продаж пока нет</td></tr>';
    } else {
        periodData.sales_list.forEach(sale => {
            window.analyticsSalesMap.set(Number(sale.id), sale);
            const tr = document.createElement("tr");

            const discountStr = sale.discount_percent > 0 ? `-${sale.discount_percent}%` : "—";

            

            let formattedTime = "—";

            if (sale.sold_at) {

                const rawDateStr = String(sale.sold_at).split('.')[0];

                const parts = rawDateStr.split(' ');

                if (parts.length === 2) {

                    const dParts = parts[0].split('-');

                    const tParts = parts[1].split(':');

                    formattedTime = `${dParts[2]}.${dParts[1]}, ${tParts[0]}:${tParts[1]}:${tParts[2] || '00'}`;

                } else {

                    formattedTime = rawDateStr;

                }

            }

            

            let payment = '<span style="color: #00e676; font-weight: 500;">💵 Наличные</span>';

            if (sale.payment_method === 'card') {

                payment = '<span style="color: #00e5ff; font-weight: 500;">💳 Карта</span>';

            } else if (sale.payment_method === 'transfer') {

                payment = '<span style="color: #ffeb3b; font-weight: 500;">📱 Перевод</span>';

            } else if (sale.payment_method === 'mix') {

                const mCash = parseFloat(sale.mix_cash) || 0;

                const mCard = parseFloat(sale.mix_card) || 0;

                payment = `<span style="background: rgba(186, 104, 200, 0.2); color: #ce93d8; font-size: 0.75rem; padding: 2px 6px; border-radius: 4px; font-weight: bold;">🔄 Mix</span><div style="font-size: 0.72rem; color: var(--text-secondary); margin-top: 2px;">${formatCurrency(mCash)} нал + ${formatCurrency(mCard)} карта</div>`;

            }



            tr.innerHTML = `

                <td style="color: var(--text-secondary); font-size: 0.85rem;">${formattedTime}</td>

                <td style="font-weight: 500; cursor: pointer; text-decoration: underline; color: #00b0ff;" onclick="openProductHistoryCard(${sale.product_id})">${escapeHtml(sale.product_name)}</td>

                <td class="table-barcode">${sale.barcode}</td>

                <td>${sale.quantity} шт.</td>

                <td><span class="session-sale-discount-badge" style="margin: 0; display: ${sale.discount_percent > 0 ? 'inline-block' : 'none'}">${discountStr}</span>${sale.discount_percent === 0 ? '—' : ''}</td>

                <td style="font-weight: 700; color: var(--color-success);">${formatCurrency(sale.price_final * sale.quantity)} сум</td>

                <td style="font-size: 0.85rem;">${payment}</td>

                <td style="text-align: center; display: flex; gap: 8px; justify-content: center; align-items: center;">

                    <button class="action-icon-btn btn-edit-prd" onclick="openEditSaleModal(${sale.id})" title="Редактировать продажу" style="background: rgba(0, 176, 255, 0.1); color: #00b0ff; border: 1px solid rgba(0, 176, 255, 0.3); padding: 4px 8px; font-size: 0.72rem; border-radius: 6px; cursor: pointer; height: fit-content; margin-top: 0;">

                        Изм.

                    </button>

                    <button class="action-icon-btn btn-delete-prd" onclick="refundSale(${sale.id})" title="Оформить возврат" style="background: rgba(255, 61, 0, 0.1); color: #ff3d00; border: 1px solid rgba(255, 61, 0, 0.3); padding: 4px 8px; font-size: 0.72rem; border-radius: 6px; cursor: pointer; height: fit-content; margin-top: 0;">

                        Возврат

                    </button>

                </td>

            `;

            histBody.appendChild(tr);

        });

    }

    

    // Top Products progress bars

    const topList = document.getElementById("top-products-list");

    topList.innerHTML = "";

    if (periodData.top_products.length === 0) {

        topList.innerHTML = '<div style="text-align: center; color: var(--text-secondary); padding: 20px 0;">Нет данных</div>';

    } else {

        periodData.top_products.forEach(p => {

            const div = document.createElement("div");

            div.className = "top-product-item";

            div.innerHTML = `

                <span class="top-product-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>

                <div class="top-product-qty-rev">

                    <span class="top-product-qty">${p.sold_qty} шт.</span>

                    <span class="top-product-rev"> на ${formatCurrency(p.revenue)} сум</span>

                </div>

            `;

            topList.appendChild(div);

        });

    }

    

    // Dynamic Right Panel Card (Categories for Today, Daily dynamics for All Time)

    const rightTitle = document.querySelector(".analytics-right .report-box:nth-child(2) h3");

    const rightList = document.getElementById("sales-by-day-list");

    rightList.innerHTML = "";

    

    if (analyticsPeriod === 'today') {

        if (rightTitle) rightTitle.innerText = "Продажи по типам товаров (сегодня)";

        if (!s.today.sales_by_type || s.today.sales_by_type.length === 0) {

            rightList.innerHTML = '<div style="text-align: center; color: var(--text-secondary); padding: 20px 0;">Нет продаж сегодня</div>';

        } else {

            s.today.sales_by_type.forEach(item => {

                const div = document.createElement("div");

                div.className = "sales-day-item";

                div.innerHTML = `

                    <span class="sales-day-date" style="font-weight: 500; color: var(--text-primary);">${escapeHtml(item.type_name)}</span>

                    <span class="sales-day-revenue">${formatCurrency(item.revenue)} сум <small style="color: var(--text-secondary)">(${item.sold_qty} шт)</small></span>

                `;

                rightList.appendChild(div);

            });

        }

    } else {

        if (rightTitle) rightTitle.innerText = "История выручки по дням";

        if (s.sales_by_day.length === 0) {

            rightList.innerHTML = '<div style="text-align: center; color: var(--text-secondary); padding: 20px 0;">Нет данных</div>';

        } else {

            s.sales_by_day.forEach(day => {

                const formattedDate = new Date(day.date).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });

                const div = document.createElement("div");

                div.className = "sales-day-item";

                div.innerHTML = `

                    <span class="sales-day-date">${formattedDate}</span>

                    <span class="sales-day-revenue">${formatCurrency(day.revenue)} сум <small style="color: var(--text-secondary)">(${day.items_count} шт)</small></span>

                `;

                rightList.appendChild(div);

            });

        }

    }



    // Render Analytics Services Table

    const srvBody = document.getElementById("analytics-services-tbody");

    const srvBadge = document.getElementById("analytics-services-total-badge");

    if (srvBody) {

        srvBody.innerHTML = "";

        const servicesList = periodData.services_list || [];

        const servicesTotal = periodData.services_total || 0;

        

        if (srvBadge) {

            srvBadge.innerText = `${formatCurrency(servicesTotal)} сум`;

        }

        

        if (servicesList.length === 0) {

            srvBody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-secondary); padding: 30px;">Услуг за выбранный период нет</td></tr>';

        } else {

            servicesList.forEach(srv => {

                const tr = document.createElement("tr");

                

                let formattedTime = "—";

                if (srv.created_at) {

                    const rawDateStr = String(srv.created_at).split('.')[0];

                    const parts = rawDateStr.split(' ');

                    if (parts.length === 2) {

                        const dParts = parts[0].split('-');

                        const tParts = parts[1].split(':');

                        formattedTime = `${dParts[2]}.${dParts[1]}, ${tParts[0]}:${tParts[1]}`;

                    } else {

                        formattedTime = rawDateStr;

                    }

                }

                

                let payment = '<span style="color: #00e676; font-weight: 500;">💵 Нал</span>';

                if (srv.payment_method === 'card') {

                    payment = '<span style="color: #00e5ff; font-weight: 500;">💳 Карта</span>';

                } else if (srv.payment_method === 'transfer') {

                    payment = '<span style="color: #ffeb3b; font-weight: 500;">📱 Перевод</span>';

                }

                

                const shiftInfo = srv.shift_id ? `Смена #${srv.shift_id}${srv.cashier_name ? ' (' + escapeHtml(srv.cashier_name) + ')' : ''}` : '—';

                const safeName = (srv.name || 'Услуга').replace(/'/g, "\\'");

                

                tr.innerHTML = `

                    <td style="color: var(--text-secondary); font-size: 0.85rem;">${formattedTime}</td>

                    <td style="font-weight: 600; color: #fff;">🛠️ ${escapeHtml(srv.name || 'Услуга')}</td>

                    <td style="font-weight: 700; color: #00e676;">+${formatCurrency(srv.amount)} сум</td>

                    <td style="font-size: 0.85rem;">${payment}</td>

                    <td style="color: var(--text-secondary); font-size: 0.82rem;">${shiftInfo}</td>

                    <td style="text-align: center;">

                        <button class="action-icon-btn btn-delete-prd" onclick="deleteServiceFromAnalytics(${srv.id}, '${safeName}', ${srv.amount})" title="Удалить услугу" style="background: rgba(255, 61, 0, 0.1); color: #ff3d00; border: 1px solid rgba(255, 61, 0, 0.3); padding: 5px 12px; font-size: 0.75rem; border-radius: 6px; cursor: pointer;">

                            🗑️ Удалить

                        </button>

                    </td>

                `;

                srvBody.appendChild(tr);

            });

        }

    }

}



async function deleteServiceFromAnalytics(serviceId, serviceName, amount) {

    if (!confirm(`Вы действительно хотите удалить услугу "${serviceName}" на сумму ${formatCurrency(amount)} сум из базы данных и аналитики?`)) {

        return;

    }

    

    try {

        const res = await fetch(`/api/shift/services/${serviceId}`, {

            method: 'DELETE',

            headers: { 'Content-Type': 'application/json' }

        });

        const data = await res.json();

        if (data.success) {

            showToastMessage("Услуга успешно удалена!");

            loadStats();

            if (typeof loadChartsData === 'function') loadChartsData();

            if (typeof checkActiveShiftStatus === 'function') checkActiveShiftStatus();

        } else {

            alert("Ошибка при удалении услуги: " + data.message);

        }

    } catch (err) {

        console.error("Error deleting service from analytics:", err);

        alert("Сетевая ошибка при удалении услуги.");

    }

}



// --- Utilities ---

function formatCurrency(num) {

    if (num === null || num === undefined) return "0";

    return Math.round(num).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

}



function escapeHtml(unsafe) {

    if (unsafe === null || unsafe === undefined) return "";

    return String(unsafe)

         .replace(/&/g, "&amp;")

         .replace(/</g, "&lt;")

         .replace(/>/g, "&gt;")

         .replace(/"/g, "&quot;")

         .replace(/'/g, "&#039;");

}



function showToastMessage(msg) {

    // Simple custom notification element

    const toast = document.createElement("div");

    toast.style.position = "fixed";

    toast.style.bottom = "20px";

    toast.style.left = "50%";

    toast.style.transform = "translateX(-50%) translateY(20px)";

    toast.style.backgroundColor = "rgba(0, 230, 118, 0.95)";

    toast.style.color = "#090a0f";

    toast.style.padding = "14px 28px";

    toast.style.borderRadius = "30px";

    toast.style.fontWeight = "bold";

    toast.style.fontSize = "1rem";

    toast.style.zIndex = "2000";

    toast.style.transition = "all 0.3s ease";

    toast.style.boxShadow = "0 8px 24px rgba(0, 230, 118, 0.4)";

    toast.innerText = msg;

    

    document.body.appendChild(toast);

    

    // Animate up

    setTimeout(() => {

        toast.style.transform = "translateX(-50%) translateY(0)";

    }, 10);

    

    // Remove after 2.5 seconds

    setTimeout(() => {

        toast.style.transform = "translateX(-50%) translateY(20px)";

        toast.style.opacity = "0";

        setTimeout(() => {

            document.body.removeChild(toast);

        }, 300);

    }, 2200);

}



// --- Analytics Details Modal popup populator ---

function openAnalyticsDetailModal(type) {

    if (!currentStatsData) return;

    

    const titleEl = document.getElementById("analytics-detail-title");

    const theadEl = document.getElementById("analytics-detail-thead");

    const tbodyEl = document.getElementById("analytics-detail-tbody");

    

    theadEl.innerHTML = "";

    tbodyEl.innerHTML = "";

    

    const s = currentStatsData;

    

    if (type === "revenue") {

        titleEl.innerText = "Детализация выручки по дням";

        theadEl.innerHTML = `

            <tr>

                <th>Дата</th>

                <th>Количество продаж</th>

                <th>Сумма выручки</th>

                <th>Чистая прибыль</th>

            </tr>

        `;

        if (s.sales_by_day.length === 0) {

            tbodyEl.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 15px;">Нет данных</td></tr>';

        } else {

            s.sales_by_day.forEach(day => {

                const formattedDate = new Date(day.date).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });

                const tr = document.createElement("tr");

                tr.innerHTML = `

                    <td>${formattedDate}</td>

                    <td>${day.items_count} шт.</td>

                    <td style="font-weight: 700; color: var(--color-success);">${formatCurrency(day.revenue)} сум</td>

                    <td style="font-weight: 700; color: #00e676;">${formatCurrency(day.profit || 0.0)} сум</td>

                `;

                tbodyEl.appendChild(tr);

            });

        }

    } 

    else if (type === "items-sold") {

        const salesSource = analyticsPeriod === 'today' ? s.today.sales_list : s.all_time.sales_list;

        titleEl.innerText = analyticsPeriod === 'today' ? "Продажи за сегодняшний день" : "История всех продаж за все время";

        theadEl.innerHTML = `

            <tr>

                <th>Время</th>

                <th>Товар</th>

                <th>Код</th>

                <th>Кол-во</th>

                <th>Итого</th>

            </tr>

        `;

        if (salesSource.length === 0) {

            tbodyEl.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 15px;">Продаж пока нет</td></tr>';

        } else {

            salesSource.forEach(sale => {

                const formattedTime = new Date(sale.sold_at).toLocaleString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit', day: '2-digit', month: '2-digit' });

                const tr = document.createElement("tr");

                tr.innerHTML = `

                    <td style="color: var(--text-secondary); font-size: 0.85rem;">${formattedTime}</td>

                    <td style="font-weight: 500; cursor: pointer; text-decoration: underline; color: #00b0ff;" onclick="openProductHistoryCard(${sale.product_id})">${escapeHtml(sale.product_name)}</td>

                    <td class="table-barcode">${sale.barcode}</td>

                    <td>${sale.quantity} шт.</td>

                    <td style="font-weight: 700; color: var(--color-success);">${formatCurrency(sale.price_final * sale.quantity)} сум</td>

                `;

                tbodyEl.appendChild(tr);

            });

        }

    } 

    else if (type === "out-of-stock") {

        titleEl.innerText = "Товары, которых нет на складе (остаток 0)";

        theadEl.innerHTML = `

            <tr>

                <th>Код</th>

                <th>Название товара</th>

                <th>Цена продажи</th>

                <th>Действия</th>

            </tr>

        `;

        tbodyEl.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 15px;">Загрузка списка отсутствующих товаров...</td></tr>';

        

        fetch('/api/products')

            .then(res => res.json())

            .then(products => {

                tbodyEl.innerHTML = "";
                const list = Array.isArray(products) ? products : (products && Array.isArray(products.products) ? products.products : []);
                const outOfStock = list.filter(p => p.stock === 0);

                if (outOfStock.length === 0) {

                    tbodyEl.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--color-success); font-weight: bold; padding: 25px 0;">Все товары в наличии на складе!</td></tr>';

                } else {

                    outOfStock.forEach(p => {
                        const dispName = getProductDisplayNameSafe(p);
                        const bcDisp = (p.barcode && String(p.barcode).trim()) ? p.barcode.split(',')[0].trim() : '—';
                        const safeJsName = dispName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

                        const tr = document.createElement("tr");

                        tr.innerHTML = `

                            <td class="table-barcode">${escapeHtml(bcDisp)}</td>

                            <td style="font-weight: 500;">${escapeHtml(dispName)}</td>

                            <td>${formatCurrency(p.price)} сум</td>

                            <td style="white-space: nowrap;">
                                <button type="button" onclick="restockProduct(${Number(p.id)}, '${safeJsName}')" style="padding: 3px 8px; border-radius: 5px; border: 1px solid rgba(0,230,118,0.4); background: rgba(0,230,118,0.12); color: #6ee7b7; font-size: 0.74rem; font-weight: 700; cursor: pointer; margin-right: 4px;">+ В склад</button>
                                <button type="button" onclick="deleteProduct(${Number(p.id)}, this.closest('tr'))" style="padding: 3px 8px; border-radius: 5px; border: 1px solid rgba(239,68,68,0.4); background: rgba(239,68,68,0.12); color: #fca5a5; font-size: 0.74rem; font-weight: 700; cursor: pointer;">Скрыть</button>
                            </td>

                        `;

                        tbodyEl.appendChild(tr);

                    });

                }

            })

            .catch(err => {

                console.error("Error loading products details:", err);

                tbodyEl.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--color-danger); padding: 15px;">Ошибка загрузки списка.</td></tr>';

            });

    } 

    else if (type === "total-products") {

        titleEl.innerText = "Полный каталог товаров на складе";

        theadEl.innerHTML = `

            <tr>

                <th>Код</th>

                <th>Название товара</th>

                <th>Цена</th>

                <th>Остаток</th>

            </tr>

        `;

        tbodyEl.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 15px;">Загрузка каталога склада...</td></tr>';

        

        fetch('/api/products')

            .then(res => res.json())

            .then(products => {

                tbodyEl.innerHTML = "";
                const list = Array.isArray(products) ? products : (products && Array.isArray(products.products) ? products.products : []);
                if (list.length === 0) {
                    tbodyEl.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 15px;">Склад пуст</td></tr>';
                } else {
                    list.forEach(p => {

                        const tr = document.createElement("tr");

                        const stockClass = p.stock === 0 ? 'table-stock out' : 'table-stock';

                        tr.innerHTML = `

                            <td class="table-barcode">${p.barcode}</td>

                            <td style="font-weight: 500;">${escapeHtml(p.name)}</td>

                            <td>${formatCurrency(p.price)} сум</td>

                            <td class="${stockClass}">${p.stock} шт.</td>

                        `;

                        tbodyEl.appendChild(tr);

                    });

                }

            })

            .catch(err => {

                console.error("Error loading products catalog details:", err);

                tbodyEl.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--color-danger); padding: 15px;">Ошибка загрузки каталога.</td></tr>';

            });

    }

    else if (type === "stock-valuation") {

        titleEl.innerText = "Оценка остатков склада по категориям";

        theadEl.innerHTML = `

            <tr>

                <th>Категория</th>

                <th style="text-align: center;">Позиций</th>

                <th style="text-align: center;">Остаток (шт)</th>

                <th style="text-align: right;">Себестоимость</th>

                <th style="text-align: right;">В рознице</th>

                <th style="text-align: right;">Ожид. прибыль</th>

            </tr>

        `;

        tbodyEl.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-secondary); padding: 15px;">Загрузка данных склада...</td></tr>';

        

        fetch('/api/products')

        .then(res => res.json())

        .then(products => {

            tbodyEl.innerHTML = "";
            const list = Array.isArray(products) ? products : (products && Array.isArray(products.products) ? products.products : []);
            const categoryStats = {};
            list.forEach(p => {

                const cat = p.type || "Без категории";

                if (!categoryStats[cat]) {

                    categoryStats[cat] = {

                        name: cat,

                        unique_positions: 0,

                        total_stock: 0,

                        total_cost: 0,

                        total_retail: 0

                    };

                }

                categoryStats[cat].unique_positions += 1;

                categoryStats[cat].total_stock += (p.stock || 0);

                categoryStats[cat].total_cost += (p.cost_price || 0.0) * (p.stock || 0);

                categoryStats[cat].total_retail += (p.price || 0.0) * (p.stock || 0);

            });

            

            let overallPositions = 0;

            let overallStock = 0;

            let overallCost = 0;

            let overallRetail = 0;

            

            Object.values(categoryStats).forEach(c => {

                const profit = c.total_retail - c.total_cost;

                overallPositions += c.unique_positions;

                overallStock += c.total_stock;

                overallCost += c.total_cost;

                overallRetail += c.total_retail;

                

                const tr = document.createElement("tr");

                tr.innerHTML = `

                    <td style="font-weight: 500;">${escapeHtml(c.name)}</td>

                    <td style="text-align: center;">${c.unique_positions}</td>

                    <td style="text-align: center;">${c.total_stock} шт.</td>

                    <td style="text-align: right; color: var(--text-secondary);">${formatCurrency(c.total_cost)} сум</td>

                    <td style="text-align: right; color: #fff; font-weight: 600;">${formatCurrency(c.total_retail)} сум</td>

                    <td style="text-align: right; color: var(--color-success); font-weight: 700;">${formatCurrency(profit)} сум</td>

                `;

                tbodyEl.appendChild(tr);

            });

            

            const trSummary = document.createElement("tr");

            trSummary.style.borderTop = "2px solid var(--border-color)";

            trSummary.style.fontWeight = "bold";

            trSummary.innerHTML = `

                <td>Итого по складу:</td>

                <td style="text-align: center;">${overallPositions}</td>

                <td style="text-align: center;">${overallStock} шт.</td>

                <td style="text-align: right; color: var(--text-secondary);">${formatCurrency(overallCost)} сум</td>

                <td style="text-align: right; color: #fff; font-size: 0.95rem;">${formatCurrency(overallRetail)} сум</td>

                <td style="text-align: right; color: var(--color-success); font-size: 1rem;">${formatCurrency(overallRetail - overallCost)} сум</td>

            `;

            tbodyEl.appendChild(trSummary);

        })

        .catch(err => {

            console.error("Error loading warehouse valuation details:", err);

            tbodyEl.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--color-danger); padding: 15px;">Ошибка загрузки.</td></tr>';

        });

    }

    else if (type === "net-profit") {

        titleEl.innerText = "Анализ чистой прибыли и оценка остатка склада";

        theadEl.innerHTML = `

            <tr>

                <th>Показатель склада / прибыли</th>

                <th style="text-align: right;">Сумма (сум)</th>

            </tr>

        `;

        const costValue = s.inventory_value ? s.inventory_value.cost : 0;

        const sellValue = s.inventory_value ? s.inventory_value.selling : 0;

        const expectedProfitVal = s.inventory_value ? s.inventory_value.expected_profit : 0;

        

        tbodyEl.innerHTML = `

            <tr>

                <td style="font-weight: 500;">Чистая прибыль от продаж за выбранный период</td>

                <td style="text-align: right; font-weight: 700; color: var(--color-success);">${formatCurrency(periodData.profit)} сум</td>

            </tr>

            <tr>

                <td style="font-weight: 500;">Общая выручка от продаж за выбранный период</td>

                <td style="text-align: right; font-weight: 500; color: #fff;">${formatCurrency(periodData.revenue)} сум</td>

            </tr>

            <tr>

                <td style="font-weight: 500;">Себестоимость проданных товаров за выбранный период</td>

                <td style="text-align: right; font-weight: 500; color: var(--text-secondary);">${formatCurrency(periodData.revenue - periodData.profit)} сум</td>

            </tr>

            <tr style="border-top: 2px solid var(--border-color);">

                <td style="font-weight: bold; color: var(--color-primary);">Оценка остатка склада по себестоимости</td>

                <td style="text-align: right; font-weight: bold; color: var(--color-primary);">${formatCurrency(costValue)} сум</td>

            </tr>

            <tr>

                <td style="font-weight: 500;">Оценка остатка склада по ценам продажи (ожидаемая выручка)</td>

                <td style="text-align: right; font-weight: 500; color: #fff;">${formatCurrency(sellValue)} сум</td>

            </tr>

            <tr>

                <td style="font-weight: bold; color: #00e676;">Ожидаемая чистая прибыль от остатка склада</td>

                <td style="text-align: right; font-weight: bold; color: #00e676;">${formatCurrency(expectedProfitVal)} сум</td>

            </tr>

        `;

    } 

    else if (type === "shift-earnings") {

        titleEl.innerText = "Детальный отчет по продажам за сегодня";

        theadEl.innerHTML = `

            <tr>

                <th>Время</th>

                <th>Товар</th>

                <th>Кол-во</th>

                <th>Выручка</th>

                <th>Себест.</th>

                <th>Прибыль</th>

            </tr>

        `;

        if (s.today.sales_list.length === 0) {

            tbodyEl.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-secondary); padding: 15px;">За сегодня продаж еще не было</td></tr>';

        } else {

            let totalRev = 0;

            let totalCost = 0;

            let totalProfitVal = 0;

            let cashSales = 0;

            let cardSales = 0;

            let transferSales = 0;

            

            s.today.sales_list.forEach(sale => {

                const formattedTime = new Date(sale.sold_at).toLocaleString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

                const cost = (sale.cost_price || 0) * sale.quantity;

                const rev = sale.price_final * sale.quantity;

                const profit = rev - cost;

                

                totalRev += rev;

                totalCost += cost;

                totalProfitVal += profit;

                

                if (sale.payment_method === 'cash') cashSales += rev;

                else if (sale.payment_method === 'card') cardSales += rev;

                else if (sale.payment_method === 'transfer') transferSales += rev;

                

                const tr = document.createElement("tr");

                tr.innerHTML = `

                    <td style="color: var(--text-secondary); font-size: 0.85rem;">${formattedTime}</td>

                    <td style="font-weight: 500; cursor: pointer; text-decoration: underline; color: #00b0ff;" onclick="openProductHistoryCard(${sale.product_id})">${escapeHtml(sale.product_name)}</td>

                    <td>${sale.quantity} шт.</td>

                    <td style="font-weight: 600; color: #fff;">${formatCurrency(rev)} сум</td>

                    <td style="color: var(--text-secondary);">${formatCurrency(cost)} сум</td>

                    <td style="font-weight: 700; color: var(--color-success);">${formatCurrency(profit)} сум</td>

                `;

                tbodyEl.appendChild(tr);

            });

            

            // Add summary row

            const trSummary = document.createElement("tr");

            trSummary.style.borderTop = "2px solid var(--border-color)";

            trSummary.style.fontWeight = "bold";

            trSummary.innerHTML = `

                <td colspan="2">Итого за смену:</td>

                <td>—</td>

                <td style="color: #00e676; font-weight: 800;">${formatCurrency(totalRev)} сум</td>

                <td style="color: var(--text-secondary);">${formatCurrency(totalCost)} сум</td>

                <td style="color: var(--color-success); font-size: 1.1rem;">${formatCurrency(totalProfitVal)} сум</td>

            `;

            tbodyEl.appendChild(trSummary);



            // Add payment method breakdown row under total sum

            const trBreakdown = document.createElement("tr");

            trBreakdown.style.background = "rgba(255, 255, 255, 0.02)";

            trBreakdown.style.fontSize = "0.85rem";

            trBreakdown.innerHTML = `

                <td colspan="6" style="padding: 10px 15px; color: #fff;">

                    <div style="display: flex; gap: 20px; flex-wrap: wrap; align-items: center;">

                        <span>💵 Оплачено наличными: <strong style="color: #ffeb3b;">${formatCurrency(cashSales)} сум</strong></span>

                        <span>💳 Оплачено безналичными: <strong style="color: #00e5ff;">${formatCurrency(cardSales + transferSales)} сум</strong> (Карта: ${formatCurrency(cardSales)}, Перевод: ${formatCurrency(transferSales)})</span>

                    </div>

                </td>

            `;

            tbodyEl.appendChild(trBreakdown);

        }

    }

    

    document.getElementById("modal-analytics-detail").classList.add("active");

}



// --- Graphical Charts Renderer (Chart.js) ---

let topProductsChart = null;

let salesDynamicsChart = null;

let abcCategoriesChart = null;

let phoneModelsChart = null;

let detailedTopProductsChart = null;



function computeABC(salesByType) {

    if (!salesByType || salesByType.length === 0) {

        return { totalRev: 0, items: [], groupA: [], groupB: [], groupC: [] };

    }

    const totalRev = salesByType.reduce((sum, item) => sum + (item.revenue || 0), 0);

    if (totalRev === 0) {

        return { totalRev: 0, items: [], groupA: [], groupB: [], groupC: [] };

    }



    const sorted = [...salesByType].sort((a, b) => (b.revenue || 0) - (a.revenue || 0));



    let cumRev = 0;

    const groupA = [];

    const groupB = [];

    const groupC = [];



    const items = sorted.map(item => {

        const rev = item.revenue || 0;

        const prevCumPct = (cumRev / totalRev) * 100;

        cumRev += rev;

        const cumPct = (cumRev / totalRev) * 100;

        const sharePct = (rev / totalRev) * 100;



        let group = 'C';

        let color = '#ff3d00';

        let bg = 'rgba(255, 61, 0, 0.65)';



        if (prevCumPct < 80) {

            group = 'A';

            color = '#00e676';

            bg = 'rgba(0, 230, 118, 0.65)';

            groupA.push(item.type_name);

        } else if (prevCumPct < 95) {

            group = 'B';

            color = '#ffb300';

            bg = 'rgba(255, 179, 0, 0.65)';

            groupB.push(item.type_name);

        } else {

            group = 'C';

            color = '#ff3d00';

            bg = 'rgba(255, 61, 0, 0.65)';

            groupC.push(item.type_name);

        }



        return {

            name: item.type_name,

            revenue: rev,

            qty: item.sold_qty,

            sharePct: sharePct.toFixed(1),

            cumPct: cumPct.toFixed(1),

            group,

            color,

            bg

        };

    });



    return { totalRev, items, groupA, groupB, groupC };

}



function loadChartsData() {

    fetch('/api/dashboard/stats')

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                renderCharts(data.stats);

            }

        })

        .catch(err => console.error("Error loading stats for charts:", err));

}



function renderCharts(s) {

    if (!s) return;

    const periodData = analyticsPeriod === 'today' ? s.today : (analyticsPeriod === 'custom' && s.custom ? s.custom : s.all_time);



    // --- 0. Populate KPI Cards Immediately ---

    try {

        const curMargin = periodData && periodData.revenue > 0 ? Math.round((periodData.profit / periodData.revenue) * 100) : 0;

        const marginEl = document.getElementById('kpi-margin-val');

        if (marginEl) marginEl.innerText = curMargin + '%';



        const days = (periodData && periodData.sales_by_day) ? [...periodData.sales_by_day].reverse() : (s.sales_by_day ? [...s.sales_by_day].reverse() : []);

        let growthVal = 0;

        if (days.length >= 2) {

            const lastRev = days[days.length - 1].revenue || 0;

            const prevRev = days[days.length - 2].revenue || 0;

            if (prevRev > 0) {

                growthVal = Math.round(((lastRev - prevRev) / prevRev) * 100);

            }

        }

        const growthEl = document.getElementById('kpi-growth-val');

        if (growthEl) {

            if (growthVal >= 0) {

                growthEl.innerText = `▲ ${growthVal}%`;

                growthEl.style.color = '#00e676';

            } else {

                growthEl.innerText = `▼ ${Math.abs(growthVal)}%`;

                growthEl.style.color = '#ff3d00';

            }

        }

    } catch (kpiErr) {

        console.error("Error updating KPI cards:", kpiErr);

    }



    const hasApex = typeof ApexCharts !== 'undefined';

    if (!hasApex) {

        console.warn("ApexCharts library not loaded yet. Retrying in 200ms...");

        setTimeout(() => {

            if (typeof ApexCharts !== 'undefined') renderCharts(s);

        }, 200);

    }



    // --- 1. Top Products Chart ---

    if (hasApex) {

        try {

            const topProdEl = document.getElementById('chart-top-products');

            if (topProdEl) {

                if (topProductsChart) {

                    try { topProductsChart.destroy(); } catch(e) {}

                }

                const topProducts = (periodData && periodData.top_products) ? periodData.top_products : [];

                const topProdLabels = topProducts.map(p => p.name);

                const topProdQtys = topProducts.map(p => p.sold_qty);



                topProductsChart = new ApexCharts(topProdEl, {

                    chart: {

                        type: 'bar',

                        height: 240,

                        foreColor: '#8f9bb3',

                        toolbar: { show: false }

                    },

                    plotOptions: {

                        bar: {

                            borderRadius: 4,

                            columnWidth: '45%',

                            distributed: true

                        }

                    },

                    colors: ['#00e676', '#00b0ff', '#7c4dff', '#ffb300', '#ff3d00'],

                    dataLabels: {

                        enabled: false

                    },

                    legend: {

                        show: false

                    },

                    series: [{

                        name: 'Продано штук',

                        data: topProdQtys.length > 0 ? topProdQtys : [0]

                    }],

                    xaxis: {

                        categories: topProdLabels.length > 0 ? topProdLabels : ['Нет данных'],

                        axisBorder: { show: false },

                        axisTicks: { show: false }

                    },

                    grid: {

                        borderColor: 'rgba(255, 255, 255, 0.08)',

                        strokeDashArray: 4

                    },

                    tooltip: {

                        theme: 'dark'

                    }

                });

                topProductsChart.render();

            }

        } catch (e1) {

            console.error("Error rendering topProductsChart:", e1);

        }

    }



    // --- 2. Sales Dynamics Chart ---

    if (hasApex) {

        try {

            const dynamicsEl = document.getElementById('chart-sales-dynamics');

            if (dynamicsEl) {

                if (salesDynamicsChart) {

                    try { salesDynamicsChart.destroy(); } catch(e) {}

                }

                const days = (periodData && periodData.sales_by_day) ? [...periodData.sales_by_day].reverse() : (s.sales_by_day ? [...s.sales_by_day].reverse() : []);

                const salesLabels = days.map(d => d.date.replace(/-/g, ' '));

                const marginPctData = days.map(d => d.revenue > 0 ? Math.round((d.profit / d.revenue) * 100) : 0);

                const targetLineData = days.map(() => 35);



                salesDynamicsChart = new ApexCharts(dynamicsEl, {

                    chart: {

                        type: 'area',

                        height: 250,

                        foreColor: '#8f9bb3',

                        toolbar: { show: false }

                    },

                    dataLabels: {

                        enabled: false

                    },

                    stroke: {

                        curve: 'smooth',

                        width: 3

                    },

                    colors: ['#00b0ff', '#e53935'],

                    fill: {

                        type: 'gradient',

                        gradient: {

                            shadeIntensity: 1,

                            opacityFrom: 0.35,

                            opacityTo: 0.05,

                            stops: [0, 90, 100]

                        }

                    },

                    series: [

                        {

                            name: 'Маржинальность (%)',

                            data: marginPctData.length > 0 ? marginPctData : [0]

                        },

                        {

                            name: 'Целевая маржа (35%)',

                            data: targetLineData.length > 0 ? targetLineData : [35]

                        }

                    ],

                    xaxis: {

                        categories: salesLabels.length > 0 ? salesLabels : ['Нет данных'],

                        axisBorder: { show: false },

                        axisTicks: { show: false }

                    },

                    yaxis: {

                        min: 0,

                        max: 100,

                        labels: {

                            formatter: function (val) { return val + "%" }

                        }

                    },

                    grid: {

                        borderColor: 'rgba(255, 255, 255, 0.08)',

                        strokeDashArray: 4

                    },

                    tooltip: {

                        theme: 'dark'

                    }

                });

                salesDynamicsChart.render();

            }

        } catch (e2) {

            console.error("Error rendering salesDynamicsChart:", e2);

        }

    }



    // --- 3. ABC Category Analysis Chart ---

    try {

        const categorySales = (periodData && periodData.sales_by_type) ? periodData.sales_by_type : [];

        const abcResult = computeABC(categorySales);



        if (hasApex) {

            const abcEl = document.getElementById('chart-abc-categories');

            if (abcEl) {

                if (abcCategoriesChart) {

                    try { abcCategoriesChart.destroy(); } catch(e) {}

                }

                const abcLabels = abcResult.items.map(i => `${i.name} [${i.group}]`);

                const abcRevenues = abcResult.items.map(i => i.revenue);

                const abcColors = abcResult.items.map(i => i.color);



                abcCategoriesChart = new ApexCharts(abcEl, {

                    chart: {

                        type: 'donut',

                        height: 230,

                        foreColor: '#8f9bb3'

                    },

                    labels: abcLabels.length > 0 ? abcLabels : ['Нет данных'],

                    series: abcRevenues.length > 0 ? abcRevenues : [0],

                    colors: abcColors.length > 0 ? abcColors : ['#8f9bb3'],

                    stroke: { show: false },

                    legend: {

                        position: 'bottom',

                        labels: { colors: '#8f9bb3' }

                    },

                    plotOptions: {

                        pie: {

                            donut: {

                                size: '70%',

                                labels: {

                                    show: true,

                                    name: { show: true },

                                    value: {

                                        show: true,

                                        formatter: function (val) {

                                            return formatCurrency(val) + ' сум';

                                        }

                                    },

                                    total: {

                                        show: true,

                                        label: 'Всего выручки',

                                        formatter: function (w) {

                                            const sum = w.globals.seriesTotals.reduce((a, b) => a + b, 0);

                                            return formatCurrency(sum) + ' сум';

                                        }

                                    }

                                }

                            }

                        }

                    },

                    tooltip: {

                        theme: 'dark'

                    }

                });

                abcCategoriesChart.render();

            }

        }



        // Render Legend

        const legendEl = document.getElementById('abc-categories-legend');

        if (legendEl) {

            if (abcResult.items.length === 0) {

                legendEl.innerHTML = '<span style="color: var(--text-secondary);">Нет данных по категориям за выбранный период</span>';

            } else {

                const textA = abcResult.groupA.length > 0 ? `<b style="color:#00e676;">A (до 80% выручки):</b> ${abcResult.groupA.join(', ')}` : '<b style="color:#00e676;">A:</b> —';

                const textB = abcResult.groupB.length > 0 ? `<b style="color:#ffb300;">B (80-95% выручки):</b> ${abcResult.groupB.join(', ')}` : '<b style="color:#ffb300;">B:</b> —';

                const textC = abcResult.groupC.length > 0 ? `<b style="color:#ff3d00;">C (95-100% выручки):</b> ${abcResult.groupC.join(', ')}` : '<b style="color:#ff3d00;">C:</b> —';

                

                legendEl.innerHTML = `

                    <div style="flex: 1; min-width: 180px;">${textA}</div>

                    <div style="flex: 1; min-width: 180px;">${textB}</div>

                    <div style="flex: 1; min-width: 180px;">${textC}</div>

                `;

            }

        }

    } catch (e3) {

        console.error("Error rendering ABC categories:", e3);

    }



    // --- 4. Stagnant Products list ---

    try {

        const stagnantBody = document.getElementById("table-stagnant-tbody");

        if (stagnantBody) {

            stagnantBody.innerHTML = "";

            if (!s.stagnant_products || s.stagnant_products.length === 0) {

                stagnantBody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 20px;">Нет залежавшихся товаров</td></tr>';

            } else {

                s.stagnant_products.forEach(p => {

                    const tr = document.createElement("tr");

                    let lastSaleStr = "Никогда";

                    if (p.last_sale) {

                        lastSaleStr = new Date(p.last_sale).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });

                    }

                    const stockClass = p.stock === 0 ? 'table-stock out' : 'table-stock';

                    

                    tr.innerHTML = `

                        <td style="font-weight: 500;">${escapeHtml(p.name)}</td>

                        <td class="table-barcode">${p.barcode}</td>

                        <td class="${stockClass}">${p.stock} шт.</td>

                        <td style="color: var(--text-secondary);">${lastSaleStr}</td>

                    `;

                    stagnantBody.appendChild(tr);

                });

            }

        }

    } catch (e4) {

        console.error("Error rendering stagnant products:", e4);

    }



    // --- 5. Phone Models Visual Chart & Table ---

    try {

        const modelSales = (periodData && periodData.sales_by_model) ? periodData.sales_by_model : [];

        if (hasApex) {

            const modelCtx = document.getElementById('chart-phone-models');

            if (modelCtx) {

                if (phoneModelsChart) {

                    try { phoneModelsChart.destroy(); } catch(e) {}

                }

                const topModelSales = modelSales.slice(0, 7);

                const modelLabels = topModelSales.map(m => m.phone_model);

                const modelRevenues = topModelSales.map(m => m.revenue);



                phoneModelsChart = new ApexCharts(modelCtx, {

                    chart: {

                        type: 'bar',

                        height: 180,

                        foreColor: '#8f9bb3',

                        toolbar: { show: false }

                    },

                    plotOptions: {

                        bar: {

                            borderRadius: 4,

                            horizontal: true,

                            barHeight: '60%'

                        }

                    },

                    colors: ['#7c4dff'],

                    dataLabels: {

                        enabled: false

                    },

                    series: [{

                        name: 'Выручка (сум)',

                        data: modelRevenues.length > 0 ? modelRevenues : [0]

                    }],

                    xaxis: {

                        categories: modelLabels.length > 0 ? modelLabels : ['Нет данных'],

                        labels: {

                            formatter: function (val) { return formatCurrency(val) }

                        }

                    },

                    grid: {

                        borderColor: 'rgba(255, 255, 255, 0.08)',

                        strokeDashArray: 4

                    },

                    tooltip: {

                        theme: 'dark'

                    }

                });

                phoneModelsChart.render();

            }

        }

        

        // Render Phone Model Table

        const modelBody = document.getElementById("table-sales-by-model-tbody");

        if (modelBody) {

            modelBody.innerHTML = "";

            const totalRev = periodData ? (periodData.revenue || 1) : 1;

            if (modelSales.length === 0) {

                modelBody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 20px;">Нет данных по моделям за выбранный период</td></tr>';

            } else {

                modelSales.forEach(m => {

                    const tr = document.createElement("tr");

                    const share = totalRev > 0 ? ((m.revenue / totalRev) * 100).toFixed(1) : '0.0';

                    tr.innerHTML = `

                        <td style="font-weight: 600; color: var(--text-primary);">${escapeHtml(m.phone_model)}</td>

                        <td style="font-weight: 500;">${m.sold_qty} шт.</td>

                        <td style="font-weight: 700; color: var(--color-success);">${formatCurrency(m.revenue)} сум</td>

                        <td><span style="background: rgba(124, 77, 255, 0.15); color: #7c4dff; padding: 2px 6px; border-radius: 4px; font-weight: 600; font-size: 0.75rem;">${share}%</span></td>

                    `;

                    modelBody.appendChild(tr);

                });

            }

        }

    } catch (e5) {

        console.error("Error rendering phone models:", e5);

    }



    // --- 6. Detailed Top Products Visual Chart & Table ---

    try {

        const topProds = (periodData && periodData.top_products_detailed) ? periodData.top_products_detailed : [];

        if (hasApex) {

            const detailedTopEl = document.getElementById('chart-detailed-top-products');

            if (detailedTopEl) {

                if (detailedTopProductsChart) {

                    try { detailedTopProductsChart.destroy(); } catch(e) {}

                }

                const top7Prods = topProds.slice(0, 7);

                const prodLabels = top7Prods.map(p => p.name);

                const prodRevenues = top7Prods.map(p => p.revenue);



                detailedTopProductsChart = new ApexCharts(detailedTopEl, {

                    chart: {

                        type: 'bar',

                        height: 180,

                        foreColor: '#8f9bb3',

                        toolbar: { show: false }

                    },

                    plotOptions: {

                        bar: {

                            borderRadius: 4,

                            columnWidth: '50%'

                        }

                    },

                    colors: ['#00e5ff'],

                    dataLabels: {

                        enabled: false

                    },

                    series: [{

                        name: 'Выручка (сум)',

                        data: prodRevenues.length > 0 ? prodRevenues : [0]

                    }],

                    xaxis: {

                        categories: prodLabels.length > 0 ? prodLabels : ['Нет данных'],

                        axisBorder: { show: false },

                        axisTicks: { show: false }

                    },

                    yaxis: {

                        labels: {

                            formatter: function (val) { return formatCurrency(val) }

                        }

                    },

                    grid: {

                        borderColor: 'rgba(255, 255, 255, 0.08)',

                        strokeDashArray: 4

                    },

                    tooltip: {

                        theme: 'dark'

                    }

                });

                detailedTopProductsChart.render();

            }

        }

        

        // Render Top Sold Products Detailed Table

        const prodBody = document.getElementById("table-top-products-tbody");

        if (prodBody) {

            prodBody.innerHTML = "";

            if (topProds.length === 0) {

                prodBody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 20px;">Нет данных по товарам за выбранный период</td></tr>';

            } else {

                topProds.forEach(p => {

                    const tr = document.createElement("tr");

                    tr.innerHTML = `

                        <td style="font-weight: 500;">${escapeHtml(p.name)}</td>

                        <td class="table-barcode">${p.barcode}</td>

                        <td>${p.sold_qty} шт.</td>

                        <td style="font-weight: 700; color: var(--color-success);">${formatCurrency(p.revenue)} сум</td>

                        <td style="font-weight: 600; color: #00b0ff;">${formatCurrency(p.profit)} сум</td>

                    `;

                    prodBody.appendChild(tr);

                });

            }

        }

    } catch (e6) {

        console.error("Error rendering detailed top products:", e6);

    }

}



// --- Web Audio API Google Assistant double-beep (High Volume) ---
function playAssistantWakeBeep() {
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const vol = (typeof getAppSoundVolume === 'function') ? getAppSoundVolume() : 1.0;
        const now = ctx.currentTime;

        const osc1 = ctx.createOscillator();
        const gain1 = ctx.createGain();
        osc1.type = "triangle";
        osc1.connect(gain1);
        gain1.connect(ctx.destination);

        osc1.frequency.setValueAtTime(587.33, now); // D5
        gain1.gain.setValueAtTime(0.001, now);
        gain1.gain.linearRampToValueAtTime(0.75 * vol, now + 0.008);
        gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.10);
        osc1.start(now);
        osc1.stop(now + 0.10);

        setTimeout(() => {
            const osc2 = ctx.createOscillator();
            const gain2 = ctx.createGain();
            osc2.type = "triangle";
            osc2.connect(gain2);
            gain2.connect(ctx.destination);

            const t2 = ctx.currentTime;
            osc2.frequency.setValueAtTime(880.0, t2); // A5
            gain2.gain.setValueAtTime(0.001, t2);
            gain2.gain.linearRampToValueAtTime(0.80 * vol, t2 + 0.008);
            gain2.gain.exponentialRampToValueAtTime(0.001, t2 + 0.12);
            osc2.start(t2);
            osc2.stop(t2 + 0.12);
        }, 110);
    } catch(e) {}
}

// --- Speech Back Assistant speaker ---

function speakBack(phrase) {

    if (!window.speechSynthesis) return;

    window.speechSynthesis.cancel(); // cancel any active speaking jobs

    

    const utterance = new SpeechSynthesisUtterance(phrase);

    utterance.lang = "ru-RU";

    utterance.rate = 1.0;

    utterance.pitch = 1.05; // Friendly high pitch

    

    const btn = document.getElementById("btn-owner-voice");

    utterance.onstart = () => {

        if (btn) btn.classList.add("speaking");

    };

    utterance.onend = () => {

        if (btn) btn.classList.remove("speaking");

    };

    window.speechSynthesis.speak(utterance);

}



// --- Voice Recognition Setup ---

function setupVoiceRecognition() {

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {

        const btn = document.getElementById("btn-owner-voice");

        if (btn) btn.style.display = "none";

        return;

    }

    

    recognition = new SpeechRecognition();

    recognition.lang = "ru-RU";

    recognition.continuous = false;

    recognition.interimResults = false;

    

    recognition.onstart = () => {

        isListening = true;

        playAssistantWakeBeep();

        const btn = document.getElementById("btn-owner-voice");

        const txt = document.getElementById("voice-btn-text");

        if (btn) btn.classList.add("listening");

        if (txt) txt.innerText = "Слушаю...";

    };

    

    recognition.onend = () => {

        isListening = false;

        const btn = document.getElementById("btn-owner-voice");

        const txt = document.getElementById("voice-btn-text");

        if (btn) btn.classList.remove("listening");

        if (txt) txt.innerText = "Голос Gemini";

    };

    

    recognition.onerror = (e) => {

        console.error("Speech recognition error:", e.error);

        if (e.error === "not-allowed") {

            speakBack("Пожалуйста, разрешите доступ к микрофону в браузере.");

        }

        isListening = false;

    };

    

    recognition.onresult = (e) => {

        const resultText = e.results[0][0].transcript;

        processVoiceCommand(resultText);

    };

}



function toggleListening() {

    if (!recognition) setupVoiceRecognition();

    if (!recognition) return;

    

    if (isListening) {

        recognition.stop();

    } else {

        recognition.start();

    }

}



// --- Voice Command processing ---

function processVoiceCommand(text) {

    const raw = text.toLowerCase().trim();

    showToastMessage(`Голосовой ввод: "${text}"`);

    

    // Command 1: Switch navigation tabs

    if (raw.includes("открой склад") || raw.includes("перейди на склад") || raw.includes("покажи склад")) {

        showTab('tab-warehouse');

        speakBack("Открываю склад");

        return;

    }

    if (raw.includes("открой аналитику") || raw.includes("покажи аналитику") || raw.includes("открой отчеты") || raw.includes("покажи отчеты")) {

        showTab('tab-analytics');

        speakBack("Открываю аналитику");

        return;

    }

    if (raw.includes("открой графики") || raw.includes("покажи графики") || raw.includes("перейди на графики")) {

        showTab('tab-charts');

        speakBack("Открываю графики");

        return;

    }

    

    // Command 2: Speak total revenue

    if (raw.includes("какая выручка") || raw.includes("сколько заработали") || raw.includes("покажи выручку") || raw.includes("выручка за всё время")) {

        if (currentStatsData) {

            const rev = currentStatsData.total_revenue;

            speakBack(`Общая выручка за всё время составляет ${Math.round(rev)} рублей.`);

        } else {

            speakBack("Статистика выручки ещё не загружена.");

        }

        return;

    }



    // Command 3: Add product

    // "добавить товар яблоки цена пятьдесят рублей себестоимость тридцать поставщик фрукт тип фрукты остаток десять"

    if (raw.startsWith("добавить товар") || raw.startsWith("добавь товар") || raw.startsWith("создай товар")) {

        const namePart = raw.replace(/^(добавить товар|добавь товар|создай товар)\s+/i, "");

        let price = 0;

        let stock = 1;

        let cost_price = 0.0;

        let supplier = "";

        let type = "";

        let prdName = namePart;

        

        const priceMatch = namePart.match(/(?:цена|за)\s+(\d+)/i);

        if (priceMatch) {

            price = parseFloat(priceMatch[1]);

            prdName = prdName.split(/(?:цена|за)/i)[0].trim();

        }

        

        const costMatch = namePart.match(/(?:себестоимость|себестоимости|закупка|закупочная)\s+(\d+)/i);

        if (costMatch) {

            cost_price = parseFloat(costMatch[1]);

            prdName = prdName.split(/(?:себестоимость|себестоимости|закупка|закупочная)/i)[0].trim();

        }

        

        const supplierMatch = namePart.match(/(?:поставщик|поставщика|поставщиком)\s+([а-яА-Яa-zA-Z0-9\s"'\-]+)/i);

        if (supplierMatch) {

            let supp = supplierMatch[1].trim();

            supp = supp.split(/(?:цена|за|остаток|количество|кол-во|себестоимость|закупка|тип|категория)/i)[0].trim();

            supplier = supp;

            prdName = prdName.split(/(?:поставщик|поставщика|поставщиком)/i)[0].trim();

        }



        const typeMatch = namePart.match(/(?:тип|тип товара|категория|категории)\s+([а-яА-Яa-zA-Z0-9\s"'\-]+)/i);

        if (typeMatch) {

            let tp = typeMatch[1].trim();

            tp = tp.split(/(?:цена|за|остаток|количество|кол-во|себестоимость|закупка|поставщик)/i)[0].trim();

            type = tp;

            prdName = prdName.split(/(?:тип|тип товара|категория|категории)/i)[0].trim();

        }

        

        const stockMatch = namePart.match(/(?:остаток|количество|кол-во|остатка|остатке)\s+(\d+)/i);

        if (stockMatch) {

            stock = parseInt(stockMatch[1]);

            prdName = prdName.split(/(?:остаток|количество|кол-во|остатка|остатке)/i)[0].trim();

        }

        

        // Clean trailing units

        prdName = prdName.replace(/\s+(рублей|рубля|рубль|штук|штуки|штука)$/gi, "").trim();

        

        if (!prdName) {

            speakBack("Я не смогла разобрать название товара. Повторите, пожалуйста.");

            return;

        }

        if (price <= 0) {

            speakBack(`Назовите цену для товара ${prdName}. Например: цена пятьдесят.`);

            return;

        }

        

        fetch('/api/products', {

            method: 'POST',

            headers: { 'Content-Type': 'application/json' },

            body: JSON.stringify({ name: prdName, price, stock, cost_price, supplier, type })

        })

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                loadProducts();

                let confirmText = `Товар ${prdName} добавлен.`;

                if (cost_price > 0) confirmText += ` Себестоимость ${cost_price} рублей.`;

                if (supplier) confirmText += ` Поставщик ${supplier}.`;

                speakBack(confirmText);

                openPrintModal(data.product, stock);

            } else {

                speakBack(`Не удалось добавить товар: ${data.message}`);

            }

        });

        return;

    }



    // Command 4: Print labels

    // "распечатай 5 этикеток для яблоки"

    if (raw.includes("распечатай") || raw.includes("печать")) {

        const countMatch = raw.match(/(\d+)\s*(?:этикеток|штук|штуки|этикетки)?/i);

        let count = countMatch ? parseInt(countMatch[1]) : 1;

        

        let cleanName = raw.replace(/^(распечатай|печать)\s+/gi, "")

                           .replace(/\d+\s*(этикеток|штук|штуки|этикетки)?/gi, "")

                           .replace(/\s+для\s+/gi, "")

                           .trim();

        

        if (!cleanName) {

            speakBack("Назовите товар для печати этикеток.");

            return;

        }

        

        const found = productsCache.find(p => p.name.toLowerCase().includes(cleanName));

        if (found) {

            speakBack(`Печатаю ${count} этикеток для товара ${found.name}.`);

            let vPkg = null;
            try {
                const sz = (typeof currentPrinterSettings !== 'undefined' && currentPrinterSettings.label_size) || '30x20';
                vPkg = generateLabelPackage(found.barcode, found.name, found.price, sz, count, currentPrinterSettings.barcode_stretch !== false);
            } catch (e) {
                console.warn("Voice print package generation error:", e);
            }

            fetch('/api/print', {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({

                    barcode: found.barcode,

                    name: found.name,

                    price: found.price,

                    count: count,

                    image_base64: vPkg ? vPkg.dataUrl : "",

                    tspl_raw: vPkg ? vPkg.tsplRaw : ""

                })

            });

        } else {

            speakBack(`Товар ${cleanName} не найден на складе.`);

        }

        return;

    }



    // Command 5: Check stock

    // "остаток бананы"

    if (raw.includes("сколько осталось") || raw.includes("остаток")) {

        let cleanName = raw.replace(/^(сколько осталось|остаток)\s+/gi, "")

                           .replace(/\s+товара\s+/gi, "")

                           .trim();

        if (!cleanName) {

            speakBack("Назовите товар, чтобы узнать остаток.");

            return;

        }

        

        const found = productsCache.find(p => p.name.toLowerCase().includes(cleanName));

        if (found) {

            speakBack(`Остаток товара ${found.name} составляет ${found.stock} штук.`);

        } else {

            speakBack(`Товар ${cleanName} не найден на складе.`);

        }

        return;

    }



    // Fallback response simulating Gemini

    speakBack(`Я услышала: ${text}. К сожалению, я не знаю такой команды. Вы можете добавлять товары, печатать этикетки или переключать вкладки.`);

}



// --- Settings & Google Drive Sync / Backup Operations ---

function loadGDriveSettings() {

    const redirectDisplay = document.getElementById("redirect-uri-display");

    if (redirectDisplay) {

        redirectDisplay.innerText = window.location.origin + "/api/gdrive/oauth-callback";

    }

    fetch('/api/gdrive/settings')

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                document.getElementById("gdrive-client-id").value = data.client_id || "";

                document.getElementById("gdrive-client-secret").value = data.client_secret || "";

                document.getElementById("gdrive-sync-interval").value = data.sync_interval || "Off";

                document.getElementById("gdrive-recovery-password").value = data.recovery_password || "RESTORE-CRM";

            }

        })

        .catch(err => console.error("Error loading GDrive settings:", err));

}



function loadGDriveStatus() {

    fetch('/api/gdrive/status')

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                const statusEl = document.getElementById("gdrive-connection-status");

                const emailRow = document.getElementById("gdrive-email-row");

                const emailEl = document.getElementById("gdrive-account-email");

                const lastSyncEl = document.getElementById("gdrive-last-sync-time");

                const lastBackupEl = document.getElementById("gdrive-last-backup-time");

                const syncBtn = document.getElementById("btn-gdrive-sync-now");

                const backupBtn = document.getElementById("btn-gdrive-backup-now");

                const restoreCard = document.getElementById("restore-card");

                const linkContainer = document.getElementById("gdrive-report-link-container");

                const linkEl = document.getElementById("gdrive-report-link");



                lastSyncEl.innerText = data.last_sync || "Никогда";

                if (lastBackupEl) lastBackupEl.innerText = data.last_backup || "Никогда";



                if (data.connected) {

                    statusEl.innerText = "Подключено";

                    statusEl.style.color = "var(--color-success)";

                    statusEl.style.background = "rgba(0, 230, 118, 0.15)";

                    statusEl.style.borderColor = "rgba(0, 230, 118, 0.25)";



                    emailRow.style.display = "flex";

                    emailEl.innerText = data.email || "";



                    syncBtn.style.display = "block";

                    if (backupBtn) backupBtn.style.display = "block";

                    if (restoreCard) restoreCard.style.display = "block";



                    if (data.link) {

                        linkContainer.style.display = "block";

                        linkEl.href = data.link;

                    } else {

                        linkContainer.style.display = "none";

                    }

                } else {

                    statusEl.innerText = "Не подключено";

                    statusEl.style.color = "var(--color-danger)";

                    statusEl.style.background = "rgba(255, 61, 0, 0.15)";

                    statusEl.style.borderColor = "rgba(255, 61, 0, 0.25)";



                    emailRow.style.display = "none";

                    syncBtn.style.display = "none";

                    if (backupBtn) backupBtn.style.display = "none";

                    if (restoreCard) restoreCard.style.display = "none";

                    linkContainer.style.display = "none";

                }

            }

        })

        .catch(err => console.error("Error loading GDrive status:", err));

}



function saveGDriveSettings(e) {

    e.preventDefault();

    const client_id = document.getElementById("gdrive-client-id").value;

    const client_secret = document.getElementById("gdrive-client-secret").value;

    const sync_interval = document.getElementById("gdrive-sync-interval").value;

    const recovery_password = document.getElementById("gdrive-recovery-password").value;



    fetch('/api/gdrive/settings', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ client_id, client_secret, sync_interval, recovery_password })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            showToastMessage("Настройки системы сохранены!");

            loadGDriveStatus();

            loadGDriveBackups();

        } else {

            alert(data.message);

        }

    })

    .catch(err => {

        console.error("Error saving GDrive settings:", err);

        alert("Ошибка сети при сохранении настроек.");

    });

}



function authorizeGDrive() {

    fetch('/api/gdrive/auth-url')

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                window.open(data.url, '_blank');

            } else {

                alert(data.message);

            }

        })

        .catch(err => {

            console.error("Error obtaining auth URL:", err);

            alert("Пожалуйста, сначала введите Google Client ID и нажмите кнопку 'Сохранить настройки'.");

        });

}



function syncGDriveNow() {

    const syncBtn = document.getElementById("btn-gdrive-sync-now");

    syncBtn.disabled = true;

    syncBtn.innerText = "Синхронизация...";



    fetch('/api/gdrive/sync', { method: 'POST' })

        .then(res => res.json())

        .then(data => {

            syncBtn.disabled = false;

            syncBtn.innerText = "🔄 Синхронизировать отчет сейчас";

            if (data.success) {

                showToastMessage("Синхронизация с Google Диском завершена!");

                loadGDriveStatus();

            } else {

                alert(data.message);

            }

        })

        .catch(err => {

            syncBtn.disabled = false;

            syncBtn.innerText = "🔄 Синхронизировать отчет сейчас";

            console.error("Manual sync error:", err);

            alert("Ошибка сети при ручной синхронизации.");

        });

}



function backupGDriveNow() {

    const backupBtn = document.getElementById("btn-gdrive-backup-now");

    backupBtn.disabled = true;

    backupBtn.innerText = "Создание бэкапа...";



    fetch('/api/gdrive/backup_now', { method: 'POST' })

        .then(res => res.json())

        .then(data => {

            backupBtn.disabled = false;

            backupBtn.innerText = "💾 Создать бэкап базы сейчас";

            if (data.success) {

                showToastMessage("Резервная копия базы данных сохранена на Google Диск!");

                loadGDriveStatus();

                loadGDriveBackups();

            } else {

                alert(data.message);

            }

        })

        .catch(err => {

            backupBtn.disabled = false;

            backupBtn.innerText = "💾 Создать бэкап базы сейчас";

            console.error("Manual backup error:", err);

            alert("Ошибка сети при создании резервной копии.");

        });

}



function loadGDriveBackups() {

    const select = document.getElementById("restore-backup-select");

    if (!select) return;

    

    select.innerHTML = '<option value="">Загрузка списка копий...</option>';



    fetch('/api/gdrive/backups')

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                if (!data.configured) {

                    select.innerHTML = '<option value="">Google Диск не авторизован</option>';

                    return;

                }

                

                const backups = data.backups || [];

                if (backups.length === 0) {

                    select.innerHTML = '<option value="">Нет сохраненных резервных копий</option>';

                    return;

                }

                

                let html = '<option value="">-- Выберите резервную копию --</option>';

                backups.forEach(b => {

                    const dateObj = new Date(b.createdTime);

                    const formattedDate = dateObj.toLocaleString('ru-RU');

                    html += `<option value="${b.id}">${b.name} (${formattedDate})</option>`;

                });

                select.innerHTML = html;

            } else {

                select.innerHTML = `<option value="">Ошибка: ${data.message}</option>`;

            }

        })

        .catch(err => {

            console.error("Error loading backups:", err);

            select.innerHTML = '<option value="">Ошибка сети при загрузке списка</option>';

        });

}



function restoreGDriveBackup() {

    const select = document.getElementById("restore-backup-select");

    const passwordInput = document.getElementById("restore-password-input");

    

    if (!select || !passwordInput) return;

    

    const file_id = select.value;

    const password = passwordInput.value.trim();

    

    if (!file_id) {

        alert("Пожалуйста, выберите файл резервной копии из списка!");

        return;

    }

    

    if (!password) {

        alert("Пожалуйста, введите пароль экстренного восстановления!");

        return;

    }

    

    if (!confirm("ВНИМАНИЕ! Восстановление полностью заменит вашу базу данных! Все текущие товары и продажи будут заменены бэкапом. Вы уверены?")) {

        return;

    }



    const restoreBtn = document.getElementById("btn-gdrive-restore");

    restoreBtn.disabled = true;

    restoreBtn.innerText = "Восстановление...";



    fetch('/api/gdrive/restore', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ file_id, password })

    })

    .then(res => res.json())

    .then(data => {

        restoreBtn.disabled = false;

        restoreBtn.innerText = "🔥 Выполнить экстренное восстановление";

        if (data.success) {

            window.appAlert("База данных успешно восстановлена! Страница будет перезапущена.").then(() => {
                window.location.reload();
            });

        } else {

            alert(data.message);

        }

    })

    .catch(err => {

        restoreBtn.disabled = false;

        restoreBtn.innerText = "🔥 Выполнить экстренное восстановление";

        console.error("Restore error:", err);

        alert("Ошибка сети во время восстановления.");

    });

}



// --- Cashier Shift Management Operations ---

function updateShiftUI(shift) {

    const badge = document.getElementById("shift-status-badge");

    const btn = document.getElementById("btn-shift-action");

    

    activeShift = shift;

    

    if (activeShift) {

        // Shift is open

        if (badge) {

            badge.innerText = `Открыта (ID: ${activeShift.id})`;

            badge.style.color = "var(--color-success)";

            badge.style.background = "rgba(0, 230, 118, 0.12)";

            badge.style.borderColor = "rgba(0, 230, 118, 0.2)";

        }

        if (btn) {

            btn.innerText = "Закрыть смену";

            btn.style.background = "linear-gradient(135deg, #ff1744, #d500f9)";

            btn.style.borderColor = "rgba(255, 23, 68, 0.25)";

        }

        

        // Load shift sales, services, and expenses list

        fetch('/api/shift/sales')

            .then(r => r.json())

            .then(sData => {

                if (sData.success) {

                    sessionSales = sData.sales || [];

                    sessionServices = sData.services || [];

                    sessionExpenses = sData.expenses || [];

                    if (sData.shift) activeShift = sData.shift;

                    renderSessionSales();

                }

            })

            .catch(err => console.error("Error loading shift sales:", err));

    } else {

        // Shift is closed

        if (badge) {

            badge.innerText = "Закрыта";

            badge.style.color = "#ff3d00";

            badge.style.background = "rgba(255, 61, 0, 0.12)";

            badge.style.borderColor = "rgba(255, 61, 0, 0.2)";

        }

        if (btn) {

            btn.innerText = "Открыть смену";

            btn.style.background = "linear-gradient(135deg, #1a73e8, #7c4dff)";

            btn.style.borderColor = "rgba(124, 77, 255, 0.25)";

        }

        

        sessionSales = [];

        sessionServices = [];

        sessionExpenses = [];

        renderSessionSales();

    }

}



function checkActiveShiftStatus() {

    fetch('/api/shift/active')

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                preloadedActiveShift = data.shift;

                preloadedActiveShiftLoaded = true;

                updateShiftUI(data.shift);

            }

        })

        .catch(err => console.error("Error checking active shift status:", err));

}



function handleShiftActionClick() {

    if (!activeShift) {

        // Open Shift modal

        document.getElementById("shift-cash-start").value = "0";

        document.getElementById("modal-shift-open").classList.add("active");

    } else {

        // Close Shift: first fetch shift preview stats

        fetch('/api/shift/preview')

            .then(res => res.json())

            .then(data => {

                if (data.success) {

                    const startCashEl = document.getElementById("close-shift-start-cash");

                    const salesCashEl = document.getElementById("close-shift-sales-cash");

                    const srvCashEl = document.getElementById("close-shift-services-cash");

                    const expTotalEl = document.getElementById("close-shift-expenses-total");

                    const noncashEl = document.getElementById("close-shift-noncash-total");

                    const expectedCashEl = document.getElementById("close-shift-expected-cash");

                    

                    const cashActual = (data.cash_actual !== undefined) ? data.cash_actual : (data.cash_sales || 0);
                    const srvCash = (data.services_cash !== undefined) ? data.services_cash : (data.services_sum || 0);
                    const expTotal = (data.expenses_total !== undefined) ? data.expenses_total : (data.expenses_sum || 0);
                    const cardActual = (data.card_actual !== undefined) ? data.card_actual : (data.card_sales || 0);
                    const transferActual = (data.transfer_actual !== undefined) ? data.transfer_actual : (data.transfer_sales || 0);

                    if (startCashEl) startCashEl.innerText = `${formatCurrency(data.cash_start || 0)} сум`;
                    if (salesCashEl) salesCashEl.innerText = `${formatCurrency(cashActual)} сум`;
                    if (srvCashEl) srvCashEl.innerText = `+${formatCurrency(srvCash)} сум`;
                    if (expTotalEl) expTotalEl.innerText = `-${formatCurrency(expTotal)} сум`;
                    const noncashSum = (cardActual || 0) + (transferActual || 0) + (data.services_card || 0) + (data.services_transfer || 0);
                    if (noncashEl) noncashEl.innerText = `${formatCurrency(noncashSum)} сум`;

                    const grossRev = (cashActual || 0) + (srvCash || 0) + noncashSum;
                    const grossRevEl = document.getElementById("close-shift-gross-revenue");
                    if (grossRevEl) grossRevEl.innerText = `${formatCurrency(grossRev)} сум`;

                    const totalRev = grossRev - (expTotal || 0);
                    const totalRevEl = document.getElementById("close-shift-total-revenue");
                    if (totalRevEl) totalRevEl.innerText = totalRev >= 0 ? `${formatCurrency(totalRev)} сум` : `-${formatCurrency(Math.abs(totalRev))} сум`;

                    const formulaEl = document.getElementById("close-shift-formula-strip");
                    if (formulaEl) {
                        formulaEl.innerHTML = `Выручка <strong>${formatCurrency(grossRev)}</strong> − Расходы <strong style="color:#f87171;">${formatCurrency(expTotal)}</strong> − Безнал <strong style="color:#38bdf8;">${formatCurrency(noncashSum)}</strong>${(data.cash_start || 0) > 0 ? ` + Старт <strong>${formatCurrency(data.cash_start)}</strong>` : ''} = <strong style="color:#00e676;">${formatCurrency(data.expected_cash)} сум</strong> в ящике`;
                    }



                    if (expectedCashEl) expectedCashEl.innerText = `${formatCurrency(data.expected_cash)} сум`;

                    

                    document.getElementById("shift-cash-end").value = "";

                    document.getElementById("modal-shift-close").classList.add("active");

                } else {

                    alert(data.message || "Не удалось загрузить сводку для закрытия смены.");

                }

            })

            .catch(err => {

                console.error("Shift close preview error:", err);

                alert("Ошибка сети при подготовке закрытия смены.");

            });

    }

}



function submitShiftOpen(e) {

    e.preventDefault();

    const cash_start = parseFloat(document.getElementById("shift-cash-start").value) || 0.0;

    

    fetch('/api/shift/open', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ cash_start: cash_start })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            document.getElementById("modal-shift-open").classList.remove("active");

            showToastMessage("Кассовая смена успешно открыта!");

            checkActiveShiftStatus();

        } else {

            alert(data.message);

        }

    })

    .catch(err => {

        console.error("Open shift error:", err);

        alert("Ошибка сети при открытии смены.");

    });

}



function submitShiftClose(e) {

    e.preventDefault();

    const cash_end = parseFloat(document.getElementById("shift-cash-end").value) || 0.0;

    

    fetch('/api/shift/close', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ cash_end: cash_end })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            document.getElementById("modal-shift-close").classList.remove("active");

            checkActiveShiftStatus();

            

            const r = data.report || data || {};

            const shiftNum = r.shift_id || data.shift_id || "";

            alert(

                `Смена №${shiftNum} успешно закрыта!\n\n` +

                `Начальная касса: ${formatCurrency(r.cash_start || 0)} сум\n` +

                `Продажи товаров (Нал): ${formatCurrency(r.cash_actual || 0)} сум\n` +

                `Услуги (Нал): +${formatCurrency(r.services_cash || 0)} сум\n` +

                `Расходы из кассы: -${formatCurrency(r.expenses_total || 0)} сум\n` +

                `Безналичные оплаты: ${formatCurrency((r.card_actual || 0) + (r.transfer_actual || 0) + (r.services_card || 0) + (r.services_transfer || 0))} сум\n` +

                `Ожидалось наличных в кассе: ${formatCurrency(r.expected_cash || 0)} сум\n` +

                `Фактически сдано наличных: ${formatCurrency(r.cash_end || 0)} сум\n` +

                `Разница (излишек/недостача): ${formatCurrency(r.discrepancy || 0)} сум`

            );

            

            showToastMessage("Кассовая смена успешно закрыта!");

            if (typeof loadStats === 'function') loadStats();

        } else {

            alert(data.message || "Ошибка при закрытии смены");

            if (data.message && (data.message.includes("Нет активной") || data.message.includes("закрыта"))) {

                document.getElementById("modal-shift-close").classList.remove("active");

                checkActiveShiftStatus();

            }

        }

    })

    .catch(err => {

        console.error("Close shift error:", err);

        alert("Ошибка сети при закрытии смены.");

    });

}



function loadShiftsHistory() {
    fetch('/api/shifts')
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                const tbody = document.getElementById("table-shifts-history-tbody");
                tbody.innerHTML = "";
                
                let sumRevenue = 0;
                let sumCash = 0;
                let sumCard = 0;
                let sumTransfer = 0;
                let sumNoncash = 0;
                let sumServices = 0;
                let sumServicesCash = 0;
                let sumServicesNoncash = 0;
                let sumExpenses = 0;
                
                if (data.shifts.length === 0) {
                    tbody.innerHTML = '<tr><td colspan="13" style="text-align: center; color: var(--text-secondary); padding: 30px;">Кассовых смен еще не зарегистрировано.</td></tr>';
                    
                    if (document.getElementById("shifts-total-revenue")) document.getElementById("shifts-total-revenue").innerText = "0 сум";
                    if (document.getElementById("shifts-total-cash")) document.getElementById("shifts-total-cash").innerText = "0 сум";
                    if (document.getElementById("shifts-total-noncash")) document.getElementById("shifts-total-noncash").innerText = "0 сум";
                    if (document.getElementById("shifts-total-card")) document.getElementById("shifts-total-card").innerText = "0 сум";
                    if (document.getElementById("shifts-total-transfer")) document.getElementById("shifts-total-transfer").innerText = "0 сум";
                    if (document.getElementById("shifts-total-services")) document.getElementById("shifts-total-services").innerText = "0 сум";
                    if (document.getElementById("shifts-total-services-cash")) document.getElementById("shifts-total-services-cash").innerText = "0 сум";
                    if (document.getElementById("shifts-total-services-noncash")) document.getElementById("shifts-total-services-noncash").innerText = "0 сум";
                    if (document.getElementById("shifts-total-expenses")) document.getElementById("shifts-total-expenses").innerText = "0 сум";
                    return;
                }
                
                const fragment = document.createDocumentFragment();
                data.shifts.forEach(s => {
                    const tr = document.createElement("tr");
                    tr.style.cursor = "pointer";
                    tr.title = "Нажмите, чтобы посмотреть детали и проданные товары";
                    tr.addEventListener("click", () => viewShiftSalesDetails(s.id));
                    
                    const opened = s.opened_at ? s.opened_at.split('.')[0] : "—";
                    const closed = s.closed_at ? s.closed_at.split('.')[0] : "—";
                    
                    const srvCash = s.services_cash || 0;
                    const srvCard = s.services_card || 0;
                    const srvTransfer = s.services_transfer || 0;
                    const srvNoncash = srvCard + srvTransfer;
                    const srvTotal = srvCash + srvNoncash;
                    const expTotal = s.expenses_total || 0;
                    
                    const cashVal = (s.cash_actual || 0) + srvCash;
                    const cardVal = (s.card_actual || 0) + srvCard;
                    const transferVal = (s.transfer_actual || 0) + srvTransfer;
                    const noncashVal = cardVal + transferVal;
                    const revenueVal = cashVal + noncashVal;
                    
                    sumRevenue += revenueVal;
                    sumCash += cashVal;
                    sumCard += cardVal;
                    sumTransfer += transferVal;
                    sumNoncash += noncashVal;
                    sumServices += srvTotal;
                    sumServicesCash += srvCash;
                    sumServicesNoncash += srvNoncash;
                    sumExpenses += expTotal;
                    
                    const expected = s.cash_start + cashVal - expTotal;
                    const diff = (s.cash_end || 0) - expected;
                    
                    let diffStyle = "color: var(--text-secondary);";
                    let diffText = "0 сум";
                    if (s.status === 'closed') {
                        if (diff > 0) {
                            diffStyle = "color: var(--color-success); font-weight: bold;";
                            diffText = `+${formatCurrency(diff)} сум`;
                        } else if (diff < 0) {
                            diffStyle = "color: #ff3d00; font-weight: bold;";
                            diffText = `${formatCurrency(diff)} сум`;
                        }
                    } else {
                        diffText = "—";
                    }
                    
                    let statusBadge = "";
                    if (s.status === 'open') {
                        statusBadge = `<span style="background: rgba(0, 230, 118, 0.15); color: var(--color-success); padding: 3px 8px; border-radius: 6px; font-weight:bold; font-size:0.75rem; border: 1px solid rgba(0, 230, 118, 0.3);">Открыта</span>`;
                    } else {
                        statusBadge = `<span style="background: rgba(255,255,255,0.05); color: var(--text-secondary); padding: 3px 8px; border-radius: 6px; font-size:0.75rem; border: 1px solid var(--border-color);">Закрыта</span>`;
                    }
                    
                    tr.innerHTML = `
                        <td style="font-weight: 700; color: #00b0ff;">#${s.id}</td>
                        <td style="color: var(--text-secondary); font-size: 0.8rem;">${opened}</td>
                        <td style="color: var(--text-secondary); font-size: 0.8rem;">${closed}</td>
                        <td style="font-weight: 500;">${escapeHtml(s.opened_by || "—")}</td>
                        <td style="text-align: right; font-weight: 500;">${formatCurrency(s.cash_start)} сум</td>
                        <td style="text-align: right; color: #ffeb3b; font-weight: 600;">${formatCurrency(cashVal)} сум</td>
                        <td style="text-align: right; color: #00b0ff;">${formatCurrency(cardVal)} сум</td>
                        <td style="text-align: right; color: #b388ff;">${formatCurrency(transferVal)} сум</td>
                        <td style="text-align: right; color: #00e5ff; font-weight: 700;">${formatCurrency(noncashVal)} сум</td>
                        <td style="text-align: right; font-weight: 800; color: #00e676; font-size: 0.92rem;">${formatCurrency(revenueVal)} сум</td>
                        <td style="text-align: right; font-weight: 600; color: #fff;">${s.status === 'closed' ? formatCurrency(s.cash_end) + ' сум' : '—'}</td>
                        <td style="text-align: right; ${diffStyle}">${diffText}</td>
                        <td style="text-align: center;">${statusBadge}</td>
                    `;
                    fragment.appendChild(tr);
                });
                
                // Add summary footer row to the table
                const trSummary = document.createElement("tr");
                trSummary.style.borderTop = "2px solid var(--border-color)";
                trSummary.style.background = "rgba(255, 255, 255, 0.03)";
                trSummary.style.fontWeight = "bold";
                trSummary.innerHTML = `
                    <td colspan="5" style="font-weight: 800; color: #fff;">ИТОГО ПО ВСЕМ СМЕНАМ:</td>
                    <td style="text-align: right; color: #ffeb3b; font-weight: 800;">${formatCurrency(sumCash)} сум</td>
                    <td style="text-align: right; color: #00b0ff; font-weight: 800;">${formatCurrency(sumCard)} сум</td>
                    <td style="text-align: right; color: #b388ff; font-weight: 800;">${formatCurrency(sumTransfer)} сум</td>
                    <td style="text-align: right; color: #00e5ff; font-weight: 800;">${formatCurrency(sumNoncash)} сум</td>
                    <td style="text-align: right; color: #00e676; font-weight: 800; font-size: 1rem;">${formatCurrency(sumRevenue)} сум</td>
                    <td colspan="3" style="text-align: center; color: var(--text-secondary); font-size: 0.8rem;">(Услуги: ${formatCurrency(sumServices)} • Расходы: ${formatCurrency(sumExpenses)})</td>
                `;
                fragment.appendChild(trSummary);
                tbody.appendChild(fragment);
                
                // Update top summary cards
                if (document.getElementById("shifts-total-revenue")) document.getElementById("shifts-total-revenue").innerText = `${formatCurrency(sumRevenue)} сум`;
                if (document.getElementById("shifts-total-cash")) document.getElementById("shifts-total-cash").innerText = `${formatCurrency(sumCash)} сум`;
                if (document.getElementById("shifts-total-noncash")) document.getElementById("shifts-total-noncash").innerText = `${formatCurrency(sumNoncash)} сум`;
                if (document.getElementById("shifts-total-card")) document.getElementById("shifts-total-card").innerText = `${formatCurrency(sumCard)} сум`;
                if (document.getElementById("shifts-total-transfer")) document.getElementById("shifts-total-transfer").innerText = `${formatCurrency(sumTransfer)} сум`;
                if (document.getElementById("shifts-total-services")) document.getElementById("shifts-total-services").innerText = `${formatCurrency(sumServices)} сум`;
                if (document.getElementById("shifts-total-services-cash")) document.getElementById("shifts-total-services-cash").innerText = `${formatCurrency(sumServicesCash)} сум`;
                if (document.getElementById("shifts-total-services-noncash")) document.getElementById("shifts-total-services-noncash").innerText = `${formatCurrency(sumServicesNoncash)} сум`;
                if (document.getElementById("shifts-total-expenses")) document.getElementById("shifts-total-expenses").innerText = sumExpenses > 0 ? `-${formatCurrency(sumExpenses)} сум` : '0 сум';
            }
        })
        .catch(err => console.error("Error loading shifts history:", err));
}

function loadCashiersList() {

    const listBody = document.getElementById("cashiers-list-body");

    if (!listBody) return;

    

    listBody.innerHTML = '<tr><td colspan="3" style="text-align:center;">Загрузка списка...</td></tr>';

    

    fetch('/api/cashiers')

        .then(res => res.json())

        .then(cashiers => {
            const list = Array.isArray(cashiers) ? cashiers : (cashiers && Array.isArray(cashiers.cashiers) ? cashiers.cashiers : []);
            if (list.length === 0) {
                listBody.innerHTML = '<tr><td colspan="3" style="text-align:center;">Нет зарегистрированных кассиров</td></tr>';
                return;
            }
            
            let html = '';
            list.forEach(c => {

                const escapedName = c.name.replace(/</g, "&lt;").replace(/>/g, "&gt;");

                const escapedEmail = c.email.replace(/</g, "&lt;").replace(/>/g, "&gt;");

                html += `

                    <tr>

                        <td>${escapedName}</td>

                        <td>${escapedEmail}</td>

                        <td style="text-align: center;">

                            <button class="btn btn-secondary" onclick="deleteCashier(${c.id})" style="padding: 4px 8px; font-size: 0.75rem; background: var(--color-danger); border: none; color: white;">&times;</button>

                        </td>

                    </tr>

                `;

            });

            listBody.innerHTML = html;

        })

        .catch(err => {

            console.error("Error loading cashiers:", err);

            listBody.innerHTML = '<tr><td colspan="3" style="text-align:center; color: var(--color-danger);">Ошибка загрузки</td></tr>';

        });

}



function deleteCashier(id) {

    if (!confirm("Вы уверены, что хотите удалить этого кассира?")) return;

    

    fetch(`/api/cashiers/${id}`, { method: 'DELETE' })

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                showToastMessage("Кассир успешно удален!");

                loadCashiersList();

            } else {

                alert(data.message);

            }

        })

        .catch(err => {

            console.error("Error deleting cashier:", err);

            alert("Ошибка сети при удалении кассира.");

        });

}



function loadExpenses() {

    const listBody = document.getElementById("expenses-list-body");

    if (!listBody) return;

    

    listBody.innerHTML = '<tr><td colspan="5" style="text-align:center;">Загрузка расходов...</td></tr>';

    

    fetch('/api/expenses')
        .then(res => res.json())
        .then(expenses => {
            const list = Array.isArray(expenses) ? expenses : (expenses && Array.isArray(expenses.expenses) ? expenses.expenses : []);
            if (list.length === 0) {
                listBody.innerHTML = '<tr><td colspan="5" style="text-align:center;">Нет записанных расходов</td></tr>';
                return;
            }

            let html = '';
            list.forEach(e => {

                const dateStr = e.expense_date ? e.expense_date.split('.')[0] : '—';

                const escapedCategory = e.category.replace(/</g, "&lt;").replace(/>/g, "&gt;");

                const escapedDesc = e.description ? e.description.replace(/</g, "&lt;").replace(/>/g, "&gt;") : '';

                html += `

                    <tr>

                        <td style="color: var(--text-secondary); font-size: 0.78rem;">${dateStr}</td>

                        <td style="font-weight: 600; color: #ff3d00;">${escapedCategory}</td>

                        <td style="text-align: right; font-weight: bold; color: #fff;">${formatCurrency(e.amount)} сум</td>

                        <td style="color: var(--text-secondary); font-size: 0.78rem;">${escapedDesc}</td>

                        <td style="text-align: center;">

                            <button class="btn btn-secondary" onclick="deleteExpense(${e.id})" style="padding: 4px 8px; font-size: 0.75rem; background: var(--color-danger); border: none; color: white;">&times;</button>

                        </td>

                    </tr>

                `;

            });

            listBody.innerHTML = html;

        })

        .catch(err => {

            console.error("Error loading expenses:", err);

            listBody.innerHTML = '<tr><td colspan="5" style="text-align:center; color: var(--color-danger);">Ошибка загрузки расходов</td></tr>';

        });

}



function deleteExpense(id) {

    if (!confirm("Вы уверены, что хотите удалить этот расход?")) return;

    

    fetch(`/api/expenses/${id}`, { method: 'DELETE' })

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                showToastMessage("Расход успешно удален!");

                loadExpenses();

                loadStats();

            } else {

                alert(data.message);

            }

        })

        .catch(err => {

            console.error("Error deleting expense:", err);

            alert("Ошибка сети при удалении расхода.");

        });

}



function loadPurchases() {

    const listBody = document.getElementById("purchases-list-body");

    const debtsBody = document.getElementById("supplier-debts-body");

    if (!listBody || !debtsBody) return;

    

    listBody.innerHTML = '<tr><td colspan="8" style="text-align:center;">Загрузка закупок...</td></tr>';

    debtsBody.innerHTML = '<tr><td colspan="2" style="text-align:center;">Загрузка долгов...</td></tr>';

    

    fetch('/api/purchases')

        .then(res => res.json())

        .then(purchases => {

            // Group debts by supplier

            const supplierDebts = {};

            

            if (purchases.length === 0) {

                listBody.innerHTML = '<tr><td colspan="8" style="text-align:center;">История закупок пуста</td></tr>';

                debtsBody.innerHTML = '<tr><td colspan="2" style="text-align:center;">Нет долгов перед поставщиками</td></tr>';

                return;

            }

            

            let html = '';

            purchases.forEach(p => {

                const dateStr = p.purchase_date ? p.purchase_date.split('.')[0] : '—';

                const total = p.quantity * p.purchase_price;

                const escapedPrdName = p.product_name.replace(/</g, "&lt;").replace(/>/g, "&gt;");

                const escapedSupplier = p.supplier.replace(/</g, "&lt;").replace(/>/g, "&gt;");

                

                let statusBadge = '';

                let actionBtn = '';

                

                if (p.status === 'debt') {

                    statusBadge = '<span style="background: rgba(255, 61, 0, 0.15); color: #ff3d00; padding: 2px 6px; border-radius: 4px; font-weight:bold; font-size:0.7rem;">Долг</span>';

                    actionBtn = `<button class="btn btn-primary" onclick="payPurchaseDebt(${p.id})" style="padding: 4px 8px; font-size: 0.72rem; background: linear-gradient(135deg, #00c853, #64dd17); border: none; color: white;">Оплатить</button>`;

                    

                    // Accumulate supplier debt

                    supplierDebts[p.supplier] = (supplierDebts[p.supplier] || 0) + total;

                } else {

                    statusBadge = '<span style="background: rgba(0, 230, 118, 0.15); color: var(--color-success); padding: 2px 6px; border-radius: 4px; font-weight:bold; font-size:0.7rem;">Оплачено</span>';

                    actionBtn = '<span style="color: var(--text-secondary); font-size:0.75rem;">—</span>';

                }

                

                html += `

                    <tr>

                        <td style="color: var(--text-secondary); font-size: 0.78rem;">${dateStr}</td>

                        <td style="font-weight: 500; color: #fff;">${escapedPrdName}</td>

                        <td style="text-align: right;">${p.quantity} шт.</td>

                        <td style="text-align: right;">${formatCurrency(p.purchase_price)} сум</td>

                        <td style="text-align: right; font-weight: bold; color: #fff;">${formatCurrency(total)} сум</td>

                        <td>${escapedSupplier}</td>

                        <td style="text-align: center;">${statusBadge}</td>

                        <td style="text-align: center;">${actionBtn}</td>

                    </tr>

                `;

            });

            listBody.innerHTML = html;

            

            // Render supplier debts

            const debtKeys = Object.keys(supplierDebts);

            if (debtKeys.length === 0) {

                debtsBody.innerHTML = '<tr><td colspan="2" style="text-align:center; color: var(--color-success); font-weight: bold;">Нет активных долгов! 🎉</td></tr>';

            } else {

                let debtHtml = '';

                debtKeys.forEach(supplier => {

                    const escapedS = supplier.replace(/</g, "&lt;").replace(/>/g, "&gt;");

                    debtHtml += `

                        <tr>

                            <td style="font-weight: 600; color: #fff;">${escapedS}</td>

                            <td style="text-align: right; font-weight: bold; color: #ff3d00;">${formatCurrency(supplierDebts[supplier])} сум</td>

                        </tr>

                    `;

                });

                debtsBody.innerHTML = debtHtml;

            }

        })

        .catch(err => {

            console.error("Error loading purchases:", err);

            listBody.innerHTML = '<tr><td colspan="8" style="text-align:center; color: var(--color-danger);">Ошибка загрузки закупок</td></tr>';

            debtsBody.innerHTML = '<tr><td colspan="2" style="text-align:center; color: var(--color-danger);">Ошибка загрузки долгов</td></tr>';

        });

}



function payPurchaseDebt(id) {

    if (!confirm("Вы уверены, что хотите отметить этот долг как оплаченный?")) return;

    

    fetch(`/api/purchases/${id}/pay`, { method: 'POST' })

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                showToastMessage("Долг перед поставщиком закрыт!");

                loadPurchases();

                loadStats();

            } else {

                alert(data.message);

            }

        })

        .catch(err => {

            console.error("Error paying purchase debt:", err);

            alert("Ошибка сети при оплате долга.");

        });

}





function requestOwnerPassword(title, description) {

    return new Promise((resolve) => {

        const modal = document.getElementById("modal-owner-password-prompt");

        if (!modal) {

            const fallback = prompt((title ? title + "\n\n" : "") + (description || "Введите пароль владельца:"));

            resolve(fallback);

            return;

        }



        const titleEl = document.getElementById("owner-pwd-modal-title");

        const descEl = document.getElementById("owner-pwd-modal-desc");

        const inputEl = document.getElementById("owner-pwd-modal-input");

        const errorEl = document.getElementById("owner-pwd-modal-error");

        const btnSubmit = document.getElementById("btn-owner-pwd-modal-submit");

        const btnCancel = document.getElementById("btn-owner-pwd-modal-cancel");

        const btnClose = document.getElementById("btn-owner-pwd-modal-close");

        const btnToggle = document.getElementById("btn-toggle-owner-pwd-visibility");



        if (title && titleEl) titleEl.innerHTML = `<span>🔒 ${escapeHtml(title)}</span>`;

        if (description && descEl) descEl.innerHTML = escapeHtml(description).replace(/\n/g, '<br>');

        if (errorEl) { errorEl.style.display = 'none'; errorEl.innerText = ''; }

        if (inputEl) {

            inputEl.value = '';

            inputEl.type = 'password';

        }



        modal.classList.add("active");

        setTimeout(() => { if (inputEl) inputEl.focus(); }, 100);



        function cleanup() {

            modal.classList.remove("active");

            if (btnSubmit) btnSubmit.onclick = null;

            if (btnCancel) btnCancel.onclick = null;

            if (btnClose) btnClose.onclick = null;

            if (inputEl) inputEl.onkeydown = null;

            if (btnToggle) btnToggle.onclick = null;

        }



        if (btnToggle) {

            btnToggle.onclick = () => {

                inputEl.type = inputEl.type === 'password' ? 'text' : 'password';

            };

        }



        if (btnSubmit) {

            btnSubmit.onclick = () => {

                const pwd = inputEl.value;

                if (!pwd || pwd.trim() === '') {

                    if (errorEl) {

                        errorEl.innerText = 'Введите пароль владельца!';

                        errorEl.style.display = 'block';

                    }

                    inputEl.focus();

                    return;

                }

                cleanup();

                resolve(pwd);

            };

        }



        if (btnCancel) btnCancel.onclick = () => { cleanup(); resolve(null); };

        if (btnClose) btnClose.onclick = () => { cleanup(); resolve(null); };



        if (inputEl) {

            inputEl.onkeydown = (e) => {

                if (e.key === 'Enter') {

                    if (btnSubmit) btnSubmit.click();

                } else if (e.key === 'Escape') {

                    if (btnCancel) btnCancel.click();

                }

            };

        }

    });

}



async function refundSale(id) {
    let saleName = "товара";
    const s = (window.analyticsSalesMap && window.analyticsSalesMap.get(Number(id))) || 
              (typeof periodData !== 'undefined' && periodData && (periodData.sales_list || periodData.sales)?.find(item => item.id === Number(id)));
    if (s && s.product_name) {
        saleName = `"${s.product_name}" (${s.quantity} шт.)`;
    }

    

    let pwd = "";

    if (!isLoggedIn) {

        pwd = await requestOwnerPassword("Оформление возврата товара", `Оформление возврата ${saleName} требует пароля владельца.\nВведите пароль для подтверждения:`);

        if (pwd === null) return;

        if (pwd.trim() === "") {

            alert("Пароль владельца обязателен для оформления возврата!");

            return;

        }

    } else {

        if (!confirm(`Вы действительно хотите оформить возврат ${saleName}?\n\nТовар будет возвращен на склад, а запись о продаже удалена.`)) {

            return;

        }

    }

    

    fetch(`/api/sales/${id}/refund`, {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ password: pwd })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            showToastMessage(data.message);

            loadStats();

            loadProducts();

            loadShiftStatus();

        } else {

            alert("Ошибка: " + data.message);

        }

    })

    .catch(err => {

        console.error("Refund error:", err);

        alert("Ошибка сети при оформлении возврата.");

    });

}



async function refundSaleFromSession(id) {

    const sale = typeof sessionSales !== 'undefined' && sessionSales ? sessionSales.find(s => s.id === id) : null;

    const name = sale ? sale.product_name : "Товар";

    const qty = sale ? ` (${sale.quantity} шт.)` : "";

    

    let pwd = "";

    if (!isLoggedIn) {

        pwd = await requestOwnerPassword("Возврат товара за смену", `Вы действительно хотите оформить возврат товара "${name}"${qty}?\nЭто действие вернет товар на склад и спишет сумму с кассы смены.\n\nВведите пароль владельца:`);

        if (pwd === null) return;

        if (pwd.trim() === "") {

            alert("Пароль владельца обязателен для оформления возврата!");

            return;

        }

    } else {

        if (!confirm(`Вы действительно хотите оформить возврат товара "${name}"${qty}?\n\nЭто действие вернет товар на склад и спишет сумму с кассы смены.`)) {

            return;

        }

    }

    

    fetch(`/api/sales/${id}/refund`, {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ password: pwd })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            showToastMessage(data.message);

            loadShiftStatus();

            loadProducts();

            loadStats();

        } else {

            alert("Ошибка: " + data.message);

        }

    })

    .catch(err => {

        console.error("Refund error:", err);

        alert("Ошибка сети при оформлении возврата.");

    });

}





let currentViewShiftId = null;
let currentShiftUnifiedItems = [];
let currentShiftFilter = 'all';

function filterShiftDetailItems(filterKind) {
    currentShiftFilter = filterKind || 'all';

    const allTab = document.getElementById('tab-btn-shift-all');
    const goodsTab = document.getElementById('tab-btn-shift-goods');
    const srvTab = document.getElementById('tab-btn-shift-services');
    const expTab = document.getElementById('tab-btn-shift-expenses');

    const resetTab = (btn) => {
        if (!btn) return;
        btn.style.background = 'rgba(255, 255, 255, 0.05)';
        btn.style.borderColor = 'rgba(255, 255, 255, 0.1)';
        btn.style.color = 'var(--text-secondary)';
    };

    resetTab(allTab);
    resetTab(goodsTab);
    resetTab(srvTab);
    resetTab(expTab);

    if (currentShiftFilter === 'goods') {
        if (goodsTab) {
            goodsTab.style.background = 'rgba(0, 176, 255, 0.18)';
            goodsTab.style.borderColor = 'rgba(0, 176, 255, 0.5)';
            goodsTab.style.color = '#00b0ff';
        }
    } else if (currentShiftFilter === 'services') {
        if (srvTab) {
            srvTab.style.background = 'rgba(0, 230, 118, 0.18)';
            srvTab.style.borderColor = 'rgba(0, 230, 118, 0.5)';
            srvTab.style.color = '#00e676';
        }
    } else if (currentShiftFilter === 'expenses') {
        if (expTab) {
            expTab.style.background = 'rgba(255, 61, 0, 0.18)';
            expTab.style.borderColor = 'rgba(255, 61, 0, 0.5)';
            expTab.style.color = '#ff5252';
        }
    } else {
        // 'all'
        if (allTab) {
            allTab.style.background = 'rgba(255, 255, 255, 0.18)';
            allTab.style.borderColor = 'rgba(255, 255, 255, 0.4)';
            allTab.style.color = '#fff';
        }
    }

    renderShiftUnifiedTable();
}
window.filterShiftDetailItems = filterShiftDetailItems;
window.switchShiftDetailView = filterShiftDetailItems; // alias for compatibility

function renderShiftUnifiedTable() {
    const tbody = document.getElementById("shift-sales-detail-tbody");
    if (!tbody) return;

    tbody.innerHTML = "";

    const filtered = currentShiftUnifiedItems.filter(item => {
        if (currentShiftFilter === 'goods') return item.kind === 'sale';
        if (currentShiftFilter === 'services') return item.kind === 'service';
        if (currentShiftFilter === 'expenses') return item.kind === 'expense';
        return true; // 'all'
    });

    if (filtered.length === 0) {
        let emptyMsg = "В этой смене пока нет операций.";
        if (currentShiftFilter === 'goods') emptyMsg = "В этой смене товаров не продавалось.";
        else if (currentShiftFilter === 'services') emptyMsg = "В этой смене услуги не оказывались.";
        else if (currentShiftFilter === 'expenses') emptyMsg = "В этой смене расходов из кассы не было.";
        tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; color: var(--text-secondary); padding: 35px 20px;">${emptyMsg}</td></tr>`;
        return;
    }

    // Pre-calculate receipt groups for multi-item checkouts (2, 3, 4+ items)
    const saleGroups = {};
    filtered.forEach(it => {
        if (it.kind === 'sale') {
            const k = it.receipt_id || (it.time && it.time !== '—' ? 'T_' + it.time : 'ID_' + it.id);
            if (!saleGroups[k]) saleGroups[k] = [];
            saleGroups[k].push(it);
        }
    });

    const fragment = document.createDocumentFragment();
    filtered.forEach(item => {
        const tr = document.createElement("tr");

        if (item.kind === 'sale') {
            const discount = item.discount_percent > 0 ? `${item.discount_percent}%` : "—";
            let paymentBadge = "";
            if (item.payment_method === 'cash') {
                paymentBadge = '<span style="color: #ffeb3b; font-weight: 600;">💵 Нал</span>';
            } else if (item.payment_method === 'card') {
                paymentBadge = '<span style="color: #00b0ff; font-weight: 600;">💳 Карта</span>';
            } else if (item.payment_method === 'transfer') {
                paymentBadge = '<span style="color: #b388ff; font-weight: 600;">📱 Перевод</span>';
            } else if (item.payment_method === 'mix') {
                paymentBadge = '<span style="color: #ff9800; font-weight: 600;">🔀 Mix</span>';
            } else {
                paymentBadge = `<span style="color: var(--text-secondary);">${escapeHtml(item.payment_method || '—')}</span>`;
            }

            const k = item.receipt_id || (item.time && item.time !== '—' ? 'T_' + item.time : 'ID_' + item.id);
            const group = saleGroups[k] || [item];
            const isMulti = group.length >= 2;
            const idxInGroup = group.indexOf(item) + 1;
            const isFirstInGroup = idxInGroup === 1;
            const isLastInGroup = idxInGroup === group.length;

            if (isMulti) {
                tr.style.background = "rgba(99, 102, 241, 0.05)";
                tr.style.borderLeft = "4px solid #818cf8";
                if (isLastInGroup) {
                    tr.style.borderBottom = "2px solid rgba(99, 102, 241, 0.35)";
                }

                // If first item in multi-item receipt, insert a distinct group banner
                if (isFirstInGroup) {
                    const groupTotal = group.reduce((sum, x) => sum + (x.subtotal || 0), 0);
                    const headerTr = document.createElement("tr");
                    headerTr.style.background = "linear-gradient(90deg, rgba(99, 102, 241, 0.18) 0%, rgba(99, 102, 241, 0.04) 100%)";
                    headerTr.style.borderTop = "1px solid rgba(99, 102, 241, 0.4)";
                    headerTr.style.borderLeft = "4px solid #818cf8";
                    headerTr.innerHTML = `
                        <td colspan="8" style="padding: 6px 12px; font-size: 0.78rem; font-weight: 700; color: #c7d2fe;">
                            <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px;">
                                <div style="display: inline-flex; align-items: center; gap: 6px;">
                                    <span style="background: rgba(99, 102, 241, 0.4); color: #fff; padding: 2px 7px; border-radius: 4px; font-size: 0.72rem; letter-spacing: 0.5px; border: 1px solid rgba(165, 180, 252, 0.35);">🧾 ЕДИНЫЙ ЧЕК</span>
                                    <span>Позиций в чеке: <strong style="color: #fff;">${group.length}</strong></span>
                                    <span style="color: rgba(255, 255, 255, 0.3);">&bull;</span>
                                    <span>Итого по чеку: <strong style="color: #6ee7b7;">${formatCurrency(groupTotal)} сум</strong></span>
                                </div>
                                <div style="font-size: 0.74rem; color: #94a3b8; font-weight: 500;">
                                    <span>${paymentBadge}</span>
                                    <span style="margin-left: 8px;">🕒 ${escapeHtml(item.time)}</span>
                                </div>
                            </div>
                        </td>
                    `;
                    fragment.appendChild(headerTr);
                }
            }

            const multiBadge = isMulti
                ? `<span style="background: rgba(129, 140, 248, 0.25); color: #c7d2fe; padding: 2px 6px; border-radius: 4px; font-size: 0.7rem; font-weight: 800; border: 1px solid rgba(129, 140, 248, 0.4); flex-shrink: 0;" title="Позиция ${idxInGroup} из ${group.length} в данном чеке">[${idxInGroup}/${group.length}]</span>`
                : '';

            tr.innerHTML = `
                <td>
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <span style="background: rgba(0, 176, 255, 0.15); color: #00b0ff; padding: 2px 6px; border-radius: 4px; font-size: 0.7rem; font-weight: 700; border: 1px solid rgba(0,176,255,0.3); flex-shrink: 0;">ТОВАР</span>
                        ${multiBadge}
                        <span style="font-weight: 500; color: #00b0ff; cursor: pointer; text-decoration: underline;" onclick="openProductHistoryCard(${item.product_id})">${escapeHtml(item.product_name)}</span>
                    </div>
                </td>
                <td style="text-align: right; color: var(--text-secondary);">${formatCurrency(item.price_original)} сум</td>
                <td style="text-align: center; color: var(--text-secondary);">${discount}</td>
                <td style="text-align: right; font-weight: 500;">${formatCurrency(item.price_final)} сум</td>
                <td style="text-align: center;">${item.quantity} шт.</td>
                <td style="text-align: right; font-weight: 600; color: #fff;">${formatCurrency(item.subtotal)} сум</td>
                <td style="text-align: center; font-size: 0.85rem;">${paymentBadge}</td>
                <td style="color: var(--text-secondary); font-size: 0.85rem;">${escapeHtml(item.time)}</td>
            `;
        } else if (item.kind === 'service') {
            let srvPay = "";
            if (item.payment_method === 'cash') {
                srvPay = '<span style="color: #ffeb3b; font-weight: 600;">💵 Нал</span>';
            } else if (item.payment_method === 'card') {
                srvPay = '<span style="color: #00b0ff; font-weight: 600;">💳 Карта</span>';
            } else if (item.payment_method === 'transfer') {
                srvPay = '<span style="color: #b388ff; font-weight: 600;">📱 Перевод</span>';
            } else {
                srvPay = `<span style="color: var(--text-secondary);">${escapeHtml(item.payment_method || '—')}</span>`;
            }

            const cashier = item.cashier_name ? `<span style="color: var(--text-secondary); font-size: 0.75rem; margin-left: 4px;">(${escapeHtml(item.cashier_name)})</span>` : '';

            tr.style.background = "rgba(0, 230, 118, 0.04)";
            tr.innerHTML = `
                <td>
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <span style="background: rgba(0, 230, 118, 0.15); color: #00e676; padding: 2px 6px; border-radius: 4px; font-size: 0.7rem; font-weight: 700; border: 1px solid rgba(0,230,118,0.3); flex-shrink: 0;">УСЛУГА</span>
                        <span style="font-weight: 600; color: #00e676;">🛠️ ${escapeHtml(item.name || 'Услуга')}</span>
                        ${cashier}
                    </div>
                </td>
                <td style="text-align: right; color: var(--text-secondary);">—</td>
                <td style="text-align: center; color: var(--text-secondary);">—</td>
                <td style="text-align: right; color: #fff; font-weight: 500;">${formatCurrency(item.amount)} сум</td>
                <td style="text-align: center; color: var(--text-secondary);">1 усл.</td>
                <td style="text-align: right; font-weight: 700; color: #00e676;">+${formatCurrency(item.amount)} сум</td>
                <td style="text-align: center; font-size: 0.85rem;">${srvPay}</td>
                <td style="color: var(--text-secondary); font-size: 0.85rem;">${escapeHtml(item.time)}</td>
            `;
        } else if (item.kind === 'expense') {
            const desc = item.description ? `<span style="color: var(--text-secondary); font-size: 0.78rem; margin-left: 4px;">— ${escapeHtml(item.description)}</span>` : '';
            const cashier = item.cashier_name ? `<span style="color: var(--text-secondary); font-size: 0.75rem; margin-left: 4px;">(${escapeHtml(item.cashier_name)})</span>` : '';

            tr.style.background = "rgba(255, 61, 0, 0.04)";
            tr.innerHTML = `
                <td>
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <span style="background: rgba(255, 61, 0, 0.15); color: #ff5252; padding: 2px 6px; border-radius: 4px; font-size: 0.7rem; font-weight: 700; border: 1px solid rgba(255,61,0,0.3); flex-shrink: 0;">РАСХОД</span>
                        <span style="font-weight: 600; color: #ff5252;">💸 ${escapeHtml(item.category || 'Расход')}</span>
                        ${desc}
                        ${cashier}
                    </div>
                </td>
                <td style="text-align: right; color: var(--text-secondary);">—</td>
                <td style="text-align: center; color: var(--text-secondary);">—</td>
                <td style="text-align: right; color: var(--text-secondary);">—</td>
                <td style="text-align: center; color: var(--text-secondary);">1 оп.</td>
                <td style="text-align: right; font-weight: 700; color: #ff5252;">-${formatCurrency(item.amount)} сум</td>
                <td style="text-align: center; font-size: 0.85rem; color: #ff5252; font-weight: 600;">💵 Из кассы</td>
                <td style="color: var(--text-secondary); font-size: 0.85rem;">${escapeHtml(item.time)}</td>
            `;
        }

        fragment.appendChild(tr);
    });

    tbody.appendChild(fragment);
}

function viewShiftSalesDetails(shiftId) {
    currentViewShiftId = shiftId;
    currentShiftUnifiedItems = [];
    currentShiftFilter = 'all';

    const titleEl = document.getElementById("shift-sales-detail-title");
    if (titleEl) titleEl.innerText = `Детали смены №${shiftId}: Продажи и Услуги`;

    const goodsTbody = document.getElementById("shift-sales-detail-tbody");
    if (goodsTbody) goodsTbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: var(--text-secondary); padding: 30px;">Загрузка списка операций смены...</td></tr>';

    const modal = document.getElementById("modal-shift-sales-detail");
    if (modal) modal.classList.add("active");

    fetch(`/api/shifts/${shiftId}/sales`)
        .then(res => res.json())
        .then(data => {
            if (!data.success) {
                alert("Ошибка при загрузке данных смены: " + data.message);
                if (modal) modal.classList.remove("active");
                return;
            }

            let totalQty = 0;
            let goodsTotal = 0;
            let goodsCash = 0;
            let goodsCard = 0;
            let goodsTransfer = 0;

            const unifiedList = [];

            // 1. Process Goods (Sales)
            if (data.sales && data.sales.length > 0) {
                data.sales.forEach(sale => {
                    const subtotal = (parseFloat(sale.price_final) || 0) * (sale.quantity || 1);
                    totalQty += (sale.quantity || 1);
                    goodsTotal += subtotal;

                    if (sale.payment_method === 'cash') {
                        goodsCash += subtotal;
                    } else if (sale.payment_method === 'card') {
                        goodsCard += subtotal;
                    } else if (sale.payment_method === 'transfer') {
                        goodsTransfer += subtotal;
                    } else if (sale.payment_method === 'mix') {
                        goodsCash += parseFloat(sale.mix_cash || 0);
                        goodsCard += parseFloat(sale.mix_card || 0);
                    }

                    unifiedList.push({
                        kind: 'sale',
                        id: sale.id,
                        product_id: sale.product_id,
                        product_name: sale.product_name,
                        price_original: sale.price_original,
                        discount_percent: sale.discount_percent,
                        price_final: sale.price_final,
                        quantity: sale.quantity || 1,
                        subtotal: subtotal,
                        payment_method: sale.payment_method,
                        receipt_id: sale.receipt_id || '',
                        time: sale.sold_at || '—',
                        rawTime: sale.sold_at || ''
                    });
                });
            }

            // 2. Process Services
            let srvTotal = 0;
            let srvCash = 0;
            let srvCard = 0;
            let srvTransfer = 0;

            if (data.services && data.services.length > 0) {
                data.services.forEach(srv => {
                    const amt = parseFloat(srv.amount) || 0;
                    srvTotal += amt;
                    if (srv.payment_method === 'cash') srvCash += amt;
                    else if (srv.payment_method === 'card') srvCard += amt;
                    else if (srv.payment_method === 'transfer') srvTransfer += amt;

                    unifiedList.push({
                        kind: 'service',
                        id: srv.id,
                        name: srv.name || 'Услуга',
                        amount: amt,
                        payment_method: srv.payment_method,
                        cashier_name: srv.cashier_name,
                        time: srv.created_at || srv.date || '—',
                        rawTime: srv.created_at || srv.date || ''
                    });
                });
            }

            // 3. Process Expenses
            let expTotal = 0;
            if (data.expenses && data.expenses.length > 0) {
                data.expenses.forEach(exp => {
                    const amt = parseFloat(exp.amount) || 0;
                    expTotal += amt;

                    unifiedList.push({
                        kind: 'expense',
                        id: exp.id,
                        category: exp.category || 'Расход',
                        description: exp.description || '',
                        amount: amt,
                        cashier_name: exp.cashier_name,
                        time: exp.created_at || exp.expense_date || '—',
                        rawTime: exp.created_at || exp.expense_date || ''
                    });
                });
            }

            // Sort by time descending (or id if same time)
            unifiedList.sort((a, b) => {
                const timeA = (a.rawTime || '').trim();
                const timeB = (b.rawTime || '').trim();
                if (timeA && timeB) {
                    if (timeB !== timeA) return timeB.localeCompare(timeA);
                }
                return (b.id || 0) - (a.id || 0);
            });

            currentShiftUnifiedItems = unifiedList;

            // Summary Totals
            const srvCount = (data.services ? data.services.length : 0);
            const expCount = (data.expenses ? data.expenses.length : 0);
            const goodsCount = (data.sales ? data.sales.length : 0);
            const allCount = goodsCount + srvCount + expCount;

            const totalShiftRevenue = goodsTotal + srvTotal;
            const totalCash = goodsCash + srvCash;
            const totalCard = goodsCard + srvCard;
            const totalTransfer = goodsTransfer + srvTransfer;
            const totalNoncash = totalCard + totalTransfer;
            const srvNoncash = srvCard + srvTransfer;

            // Update badge counters on filter tabs
            if (document.getElementById("shift-sales-tab-all-count")) {
                document.getElementById("shift-sales-tab-all-count").innerText = String(allCount);
            }
            if (document.getElementById("shift-sales-tab-goods-count")) {
                document.getElementById("shift-sales-tab-goods-count").innerText = String(goodsCount);
            }
            if (document.getElementById("shift-sales-tab-services-count")) {
                document.getElementById("shift-sales-tab-services-count").innerText = String(srvCount);
            }
            if (document.getElementById("shift-sales-tab-expenses-count")) {
                document.getElementById("shift-sales-tab-expenses-count").innerText = String(expCount);
            }

            // Update badge counters on cards
            if (document.getElementById("shift-sales-services-card-badge")) {
                document.getElementById("shift-sales-services-card-badge").innerText = `${srvCount} шт`;
            }
            if (document.getElementById("shift-sales-expenses-card-badge")) {
                document.getElementById("shift-sales-expenses-card-badge").innerText = `${expCount} шт`;
            }

            // Summary header line
            if (document.getElementById("shift-sales-summary-qty")) {
                document.getElementById("shift-sales-summary-qty").innerText = `${totalQty} шт.`;
            }
            if (document.getElementById("shift-sales-summary-srv-count")) {
                document.getElementById("shift-sales-summary-srv-count").innerText = `${srvCount} шт.`;
            }
            if (document.getElementById("shift-sales-summary-total")) {
                document.getElementById("shift-sales-summary-total").innerText = `${formatCurrency(totalShiftRevenue)} сум`;
            }
            const shiftFormulaEl = document.getElementById("shift-sales-formula-strip");
            if (shiftFormulaEl) {
                const startVal = parseFloat(data.shift?.cash_start) || 0;
                const expCashDrawer = startVal + totalCash - expTotal;
                const netDay = totalShiftRevenue - expTotal;
                shiftFormulaEl.innerHTML = `
                    <span>Выручка <strong>${formatCurrency(totalShiftRevenue)}</strong></span>
                    <span style="opacity:0.5;">→</span>
                    <span>− Расходы <strong style="color:#f87171;">${formatCurrency(expTotal)}</strong></span>
                    <span style="opacity:0.5;">=</span>
                    <span>Итог дня <strong style="color:#d8b4fe;">${formatCurrency(netDay)}</strong></span>
                    <span style="opacity:0.35;">|</span>
                    <span>− Безнал <strong style="color:#38bdf8;">${formatCurrency(totalNoncash)}</strong></span>
                    <span style="opacity:0.5;">=</span>
                    <span>В ящике (нал) <strong style="color:#00e676;">${formatCurrency(expCashDrawer)} сум</strong></span>
                `;
            }

            // Card 1: Наличные
            if (document.getElementById("shift-sales-summary-cash")) {
                document.getElementById("shift-sales-summary-cash").innerText = `${formatCurrency(totalCash)} сум`;
            }
            if (document.getElementById("shift-sales-summary-cash-goods")) {
                document.getElementById("shift-sales-summary-cash-goods").innerText = `${formatCurrency(goodsCash)} сум`;
            }
            if (document.getElementById("shift-sales-summary-cash-services")) {
                document.getElementById("shift-sales-summary-cash-services").innerText = `${formatCurrency(srvCash)} сум`;
            }

            // Card 2: Безналичные
            if (document.getElementById("shift-sales-summary-noncash")) {
                document.getElementById("shift-sales-summary-noncash").innerText = `${formatCurrency(totalNoncash)} сум`;
            }
            if (document.getElementById("shift-sales-summary-card")) {
                document.getElementById("shift-sales-summary-card").innerText = `${formatCurrency(totalCard)} сум`;
            }
            if (document.getElementById("shift-sales-summary-transfer")) {
                document.getElementById("shift-sales-summary-transfer").innerText = `${formatCurrency(totalTransfer)} сум`;
            }

            // Card 3: УСЛУГИ (ТАКАЯ ЖЕ КАРТОЧКА)
            if (document.getElementById("shift-sales-summary-services")) {
                document.getElementById("shift-sales-summary-services").innerText = `${formatCurrency(srvTotal)} сум`;
            }
            if (document.getElementById("shift-sales-summary-services-cash")) {
                document.getElementById("shift-sales-summary-services-cash").innerText = `${formatCurrency(srvCash)} сум`;
            }
            if (document.getElementById("shift-sales-summary-services-noncash")) {
                document.getElementById("shift-sales-summary-services-noncash").innerText = `${formatCurrency(srvNoncash)} сум`;
            }

            // Card 4: РАСХОДЫ ИЗ КАССЫ (ТАКАЯ ЖЕ КАРТОЧКА)
            if (document.getElementById("shift-sales-summary-expenses")) {
                document.getElementById("shift-sales-summary-expenses").innerText = expTotal > 0 ? `-${formatCurrency(expTotal)} сум` : '0 сум';
            }

            // Render table with default 'all' filter
            filterShiftDetailItems('all');
        })
        .catch(err => {
            console.error("Error loading shift sales:", err);
            alert("Ошибка сети при загрузке данных за смену.");
            if (modal) modal.classList.remove("active");
        });
}

let currentEditSaleData = null;

function toggleEditSaleMixInputs() {
    const payment = document.getElementById("edit-sale-payment")?.value;
    const mixContainer = document.getElementById("edit-sale-mix-container");
    if (mixContainer) {
        mixContainer.style.display = payment === "mix" ? "block" : "none";
    }
}

function updateEditSalePreview() {
    if (!currentEditSaleData) return;
    const qty = Math.max(1, parseInt(document.getElementById("edit-sale-qty")?.value, 10) || 1);
    const discount = Math.min(100, Math.max(0, parseFloat(document.getElementById("edit-sale-discount")?.value) || 0));
    const priceOrig = parseFloat(currentEditSaleData.price_original) || parseFloat(currentEditSaleData.price_final) || 0;
    const finalUnit = Math.round(priceOrig * (1 - discount / 100));
    const total = finalUnit * qty;
    
    const preview = document.getElementById("edit-sale-total-preview");
    if (preview) {
        preview.innerText = `${formatCurrency(total)} сум`;
    }

    const payment = document.getElementById("edit-sale-payment")?.value;
    if (payment === "mix") {
        const mixCashEl = document.getElementById("edit-sale-mix-cash");
        const mixCardEl = document.getElementById("edit-sale-mix-card");
        if (mixCashEl && mixCardEl) {
            const mc = parseFloat(mixCashEl.value) || 0;
            if (mc > 0 && (!mixCardEl.value || parseFloat(mixCardEl.value) === 0)) {
                mixCardEl.value = Math.max(0, total - mc);
            }
        }
    }
}

function openEditSaleModal(id, prodName, qty, discount, paymentMethod) {
    const saleId = Number(id);
    let s = (window.analyticsSalesMap && window.analyticsSalesMap.get(saleId)) || null;

    if (!s && typeof periodData !== 'undefined' && periodData) {
        const list = periodData.sales_list || periodData.sales || [];
        s = list.find(item => Number(item.id) === saleId);
    }

    if (s) {
        prodName = s.product_name || prodName;
        qty = s.quantity !== undefined ? s.quantity : qty;
        discount = s.discount_percent !== undefined ? s.discount_percent : discount;
        paymentMethod = s.payment_method || paymentMethod;
        currentEditSaleData = s;
    } else {
        currentEditSaleData = {
            id: saleId,
            name: prodName,
            quantity: qty,
            discount_percent: discount,
            price_original: 0,
            price_final: 0
        };
    }

    document.getElementById("edit-sale-id").value = saleId;
    document.getElementById("edit-sale-prod-name").innerText = prodName || (s ? s.product_name : `Чек #${saleId}`);
    
    const qtyInput = document.getElementById("edit-sale-qty");
    if (qtyInput) {
        qtyInput.value = qty !== undefined ? qty : 1;
        qtyInput.oninput = updateEditSalePreview;
    }

    const discountInput = document.getElementById("edit-sale-discount");
    if (discountInput) {
        discountInput.value = discount !== undefined ? discount : 0;
        discountInput.oninput = updateEditSalePreview;
    }

    const paySel = document.getElementById("edit-sale-payment");
    if (paySel) {
        paySel.value = paymentMethod || "cash";
    }

    const mixCashInput = document.getElementById("edit-sale-mix-cash");
    const mixCardInput = document.getElementById("edit-sale-mix-card");
    if (mixCashInput) {
        mixCashInput.value = (s && s.mix_cash !== null && s.mix_cash !== undefined) ? s.mix_cash : 0;
    }
    if (mixCardInput) {
        mixCardInput.value = (s && s.mix_card !== null && s.mix_card !== undefined) ? s.mix_card : 0;
    }

    toggleEditSaleMixInputs();
    updateEditSalePreview();

    document.getElementById("modal-edit-sale").classList.add("active");
}

function submitEditSale(event) {
    event.preventDefault();

    const id = parseInt(document.getElementById("edit-sale-id").value, 10);
    const qty = parseInt(document.getElementById("edit-sale-qty").value, 10) || 1;
    const discount = parseFloat(document.getElementById("edit-sale-discount").value) || 0;
    const payment = document.getElementById("edit-sale-payment").value || "cash";
    const mixCash = parseFloat(document.getElementById("edit-sale-mix-cash")?.value) || 0;
    const mixCard = parseFloat(document.getElementById("edit-sale-mix-card")?.value) || 0;

    const submitBtn = document.getElementById("btn-edit-sale-submit");
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerText = "Сохранение...";
    }

    fetch(`/api/sales/${id}/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            quantity: qty,
            discount_percent: discount,
            payment_method: payment,
            mix_cash: mixCash,
            mix_card: mixCard
        })
    })
    .then(async res => {
        const text = await res.text();
        try {
            return JSON.parse(text);
        } catch (e) {
            return { success: res.ok, message: text || `HTTP ${res.status}` };
        }
    })
    .then(data => {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerText = "Сохранить изменения";
        }

        if (data.success) {
            showToastMessage(data.message || "Способ оплаты и продажа успешно обновлены");
            document.getElementById("modal-edit-sale").classList.remove("active");
            loadStats();
            loadProducts();
            loadShiftStatus();
        } else {
            alert("Ошибка: " + (data.message || "Не удалось обновить продажу"));
        }
    })
    .catch(err => {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerText = "Сохранить изменения";
        }
        console.error("Error editing sale:", err);
        alert("Ошибка сети при изменении параметров продажи.");
    });
}





let cashierSearchTimeout = null;

function searchStockForCashier() {
    const input = document.getElementById("cashier-stock-search-input");
    if (!input) return;
    const query = input.value.toLowerCase().trim();
    const resultsContainer = document.getElementById("cashier-stock-search-results");
    if (!resultsContainer) return;

    if (query === "") {
        if (cashierSearchTimeout) clearTimeout(cashierSearchTimeout);
        resultsContainer.innerHTML = `
            <div style="text-align: center; padding: 25px; color: var(--text-secondary); font-size: 0.85rem;">
                Введите запрос для поиска остатков...
            </div>
        `;
        return;
    }

    if (cashierSearchTimeout) clearTimeout(cashierSearchTimeout);
    cashierSearchTimeout = setTimeout(() => {
        executeCashierStockSearch(query, resultsContainer);
    }, 180);
}

function executeCashierStockSearch(query, resultsContainer) {
    if (!resultsContainer) return;

    // High performance search utilizing precomputed _searchStr
    const results = (productsCache || []).filter(p => {
        const s = p._searchStr || `${p.name || ''} ${p.barcode || ''} ${p.type || ''} ${p.brand || ''} ${p.model || ''} ${p.unique_suffix || ''} ${p.further_spec || ''} ${p.note || ''}`.toLowerCase();
        return s.includes(query);
    });

    resultsContainer.innerHTML = "";

    if (results.length === 0) {
        resultsContainer.innerHTML = `
            <div style="text-align: center; padding: 25px; color: var(--text-secondary); font-size: 0.85rem;">
                Ничего не найдено
            </div>
        `;
        return;
    }

    // Display top 30 matching rows with document fragment for instant layout
    const limit = results.slice(0, 30);
    const fragment = document.createDocumentFragment();

    limit.forEach(p => {
        const item = document.createElement("div");
        item.className = "cashier-stock-search-item";
        item.style.padding = "7px 10px";
        item.style.marginBottom = "5px";
        item.style.borderRadius = "8px";
        item.style.background = "rgba(255, 255, 255, 0.03)";
        item.style.border = "1px solid rgba(255, 255, 255, 0.06)";
        item.style.display = "flex";
        item.style.flexDirection = "column";
        item.style.gap = "3px";
        item.style.cursor = "pointer";
        item.style.transition = "all 0.15s ease";

        item.onmouseenter = () => {
            item.style.background = "rgba(0, 176, 255, 0.08)";
            item.style.borderColor = "rgba(0, 176, 255, 0.3)";
        };
        item.onmouseleave = () => {
            item.style.background = "rgba(255, 255, 255, 0.03)";
            item.style.borderColor = "rgba(255, 255, 255, 0.06)";
        };

        const titleParts = [p.type, p.brand, p.model].filter(x => x && x.trim() !== "");
        const title = titleParts.join(" ") || p.name || "Без названия";

        const details = [];
        if (p.unique_suffix && p.unique_suffix.trim() !== "") {
            details.push(`<b>Доп:</b> ${escapeHtml(p.unique_suffix)}`);
        }
        if (p.further_spec && p.further_spec.trim() !== "") {
            details.push(`<b>Характ:</b> ${escapeHtml(p.further_spec)}`);
        }
        if (p.note && p.note.trim() !== "") {
            details.push(`<b>Прим:</b> ${escapeHtml(p.note)}`);
        }

        let detailsHtml = "";
        if (details.length > 0) {
            detailsHtml = `<div style="font-size: 0.72rem; color: var(--text-secondary); line-height: 1.25;">${details.join(" | ")}</div>`;
        }

        const stockColor = p.stock > 0 ? "#00e676" : "#ff3d00";
        const stockBackground = p.stock > 0 ? "rgba(0, 230, 118, 0.14)" : "rgba(255, 61, 0, 0.14)";
        const priceVal = parseFloat(p.price) || 0;
        const priceText = priceVal > 0 ? `${formatCurrency(priceVal)} сум` : "—";

        item.innerHTML = `
            <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;">
                <span style="font-weight: 600; color: #fff; font-size: 0.86rem; line-height: 1.25; flex: 1;">${escapeHtml(title)}</span>
                <span style="background: ${stockBackground}; color: ${stockColor}; padding: 2px 7px; border-radius: 5px; font-weight: bold; font-size: 0.78rem; white-space: nowrap; flex-shrink: 0;">
                    ${p.stock} шт.
                </span>
            </div>
            ${detailsHtml}
            <div style="font-size: 0.74rem; color: var(--text-secondary); display: flex; justify-content: space-between; align-items: center; margin-top: 3px;">
                <span>Штрихкод: <span style="font-family: monospace; color: #00b0ff; font-weight: 500;">${escapeHtml(p.barcode || '—')}</span></span>
                <div style="display: flex; align-items: center; gap: 6px;">
                    <span style="font-weight: 700; color: var(--color-success); font-size: 0.85rem;">${priceText}</span>
                    <button type="button" class="btn-item-info-pop" title="Подробнее о характеристиках" style="background: none; border: 1px solid rgba(255,255,255,0.18); color: #94a3b8; border-radius: 4px; padding: 1px 5px; font-size: 0.7rem; cursor: pointer;">ℹ️</button>
                    <span style="background: rgba(0, 230, 118, 0.15); color: #00e676; border: 1px solid rgba(0, 230, 118, 0.3); border-radius: 4px; padding: 1px 6px; font-size: 0.72rem; font-weight: bold;">+ В чек</span>
                </div>
            </div>
        `;

        item.onclick = (e) => {
            if (e.target && e.target.closest && e.target.closest(".btn-item-info-pop")) {
                e.stopPropagation();
                if (p.id && typeof openProductHistoryCard === 'function') {
                    openProductHistoryCard(p.id);
                }
                return;
            }
            if (typeof addProductToCart === 'function') {
                if (p.stock <= 0) {
                    showToastMessage(`Внимание: остаток "${p.name || title}" — 0 шт.!`, true);
                }
                addProductToCart(p);
                showToastMessage(`✓ Добавлено в чек: ${p.name || title}`);
            }
        };

        fragment.appendChild(item);
    });

    resultsContainer.appendChild(fragment);
}

function runAiWarehouseAudit() {

    const btn = document.querySelector('button[onclick="runAiWarehouseAudit()"]');

    let originalText = "Запустить AI-Анализ";

    if (btn) {

        btn.disabled = true;

        btn.innerText = "Анализирую...";

    }

    

    fetch('/api/ai/analyze')

        .then(res => res.json())

        .then(data => {

            if (btn) {

                btn.disabled = false;

                btn.innerText = originalText;

            }

            

            if (!data.success) {

                alert("Ошибка анализа: " + data.message);

                return;

            }

            

            // Populate metrics

            document.getElementById("ai-val-cost").innerText = `${formatCurrency(data.val_cost)} сум`;

            document.getElementById("ai-val-retail").innerText = `${formatCurrency(data.val_retail)} сум`;

            document.getElementById("ai-shortage-count").innerText = `${data.shortage_count} шт.`;

            document.getElementById("ai-dead-valuation").innerText = `${formatCurrency(data.dead_valuation)} сум`;

            

            // Populate procurement

            const procContainer = document.getElementById("ai-procurement-list");

            procContainer.innerHTML = "";

            if (data.procurement.length === 0) {

                procContainer.innerHTML = '<div style="color: var(--text-secondary); text-align: center; padding: 15px;">Закупки не требуются</div>';

            } else {

                data.procurement.forEach(item => {

                    const row = document.createElement("div");

                    row.style.padding = "8px 0";

                    row.style.borderBottom = "1px solid rgba(255,255,255,0.05)";

                    row.style.display = "flex";

                    row.style.justifyContent = "space-between";

                    row.innerHTML = `

                        <span style="color: #fff; font-weight: 500;">${escapeHtml(item.name)}</span>

                        <span style="color: #ff1744; font-weight: 600;">остаток ${item.stock} шт. (реком. +${item.recommend} шт.)</span>

                    `;

                    procContainer.appendChild(row);

                });

            }

            

            // Populate dead stock

            const deadContainer = document.getElementById("ai-dead-list");

            deadContainer.innerHTML = "";

            if (data.dead_stock.length === 0) {

                deadContainer.innerHTML = '<div style="color: var(--text-secondary); text-align: center; padding: 15px;">Неликвидных товаров не обнаружено</div>';

            } else {

                data.dead_stock.forEach(item => {

                    const row = document.createElement("div");

                    row.style.padding = "8px 0";

                    row.style.borderBottom = "1px solid rgba(255,255,255,0.05)";

                    row.style.display = "flex";

                    row.style.justifyContent = "space-between";

                    row.innerHTML = `

                        <span style="color: #fff; font-weight: 500;">${escapeHtml(item.name)}</span>

                        <span style="color: #ffc107; font-weight: 600;">в наличии ${item.stock} шт. (заморожено ${formatCurrency(item.cost_price * item.stock)} сум)</span>

                    `;

                    deadContainer.appendChild(row);

                });

            }

            

            // Load insights comments

            document.getElementById("ai-insights-text").innerHTML = data.insights.replace(/\n/g, "<br>");

            

            // Open results section

            document.getElementById("ai-audit-results").style.display = "block";

            showToastMessage("AI-Анализ склада завершен успешно!");

        })

        .catch(err => {

            console.error("AI analysis error:", err);

            alert("Ошибка сети при проведении AI-анализа.");

            if (btn) {

                btn.disabled = false;

                btn.innerText = originalText;

            }

        });

}



function submitAiChat(event) {

    event.preventDefault();

    const input = document.getElementById("ai-chat-input");

    const queryText = input.value.trim();

    if (queryText === "") return;

    

    const responseBox = document.getElementById("ai-chat-response");

    responseBox.style.display = "block";

    responseBox.innerText = "ИИ думает...";

    

    fetch('/api/ai/query', {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ text: queryText })

    })

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                responseBox.innerText = data.speech;

                input.value = "";

            } else {

                responseBox.innerText = "Ошибка: " + data.message;

            }

        })

        .catch(err => {

            console.error("AI chat error:", err);

            responseBox.innerText = "Ошибка соединения при запросе к ИИ.";

        });

}





function addCustomerWish() {

    const input = document.getElementById("cashier-wish-input");

    if (!input) return;

    

    const name = input.value.trim();

    if (!name) {

        alert("Введите название отсутствующего аксессуара!");

        return;

    }

    

    fetch('/api/wishes', {

        method: 'POST',

        headers: {

            'Content-Type': 'application/json'

        },

        body: JSON.stringify({ item_name: name })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            showToastMessage("Пожелание клиента успешно записано!");

            input.value = "";

        } else {

            alert("Ошибка при сохранении: " + data.message);

        }

    })

    .catch(err => {

        console.error("Error saving wish:", err);

        alert("Ошибка сети при отправке пожелания.");

    });

}



function loadWishes() {

    const tbody = document.getElementById("wishes-table-tbody");

    if (!tbody) return;

    

    fetch('/api/wishes')

        .then(res => res.json())

        .then(data => {

            if (data.success) {

                tbody.innerHTML = "";

                

                if (data.wishes.length === 0) {

                    tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 20px;">Пожеланий еще не зарегистрировано.</td></tr>';

                    return;

                }

                

                data.wishes.forEach(w => {

                    const tr = document.createElement("tr");

                    

                    const timeStr = w.requested_at ? w.requested_at.split('.')[0] : "—";

                    

                    tr.innerHTML = `

                        <td style="font-weight: 500; color: #fff;">${escapeHtml(w.item_name)}</td>

                        <td>${escapeHtml(w.cashier_name)}</td>

                        <td style="color: var(--text-secondary); font-size: 0.85rem;">${timeStr}</td>

                        <td style="text-align: center;">

                            <button class="action-icon-btn btn-delete-prd" onclick="deleteWish(${w.id})" title="Удалить пожелание" style="background: rgba(255, 61, 0, 0.1); color: #ff3d00; border: 1px solid rgba(255, 61, 0, 0.3); padding: 6px 10px; font-size: 0.75rem; border-radius: 8px; cursor: pointer; height: fit-content; margin-top: 0;">

                                Удалить

                            </button>

                        </td>

                    `;

                    tbody.appendChild(tr);

                });

            }

        })

        .catch(err => console.error("Error loading wishes:", err));

}



function deleteWish(wishId) {

    if (!confirm("Вы уверены, что хотите удалить это пожелание?")) {

        return;

    }

    

    fetch(`/api/wishes/${wishId}`, {

        method: 'DELETE'

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            loadWishes();

        } else {

            alert("Ошибка при удалении: " + data.message);

        }

    })

    .catch(err => {

        console.error("Error deleting wish:", err);

        alert("Ошибка сети при удалении пожелания.");

    });

}





function handleProductFormResetAndPreserve() {

    // 1. Capture check states

    const keepType = document.getElementById("keep-prd-type")?.checked;

    const keepBrand = document.getElementById("keep-prd-brand")?.checked;

    const keepSuffix = document.getElementById("keep-prd-suffix")?.checked;

    const keepPrice = document.getElementById("keep-prd-price")?.checked;

    const keepCost = document.getElementById("keep-prd-cost")?.checked;

    

    // 2. Capture values

    const savedType = document.getElementById("new-prd-type")?.value || "";

    const savedBrand = document.getElementById("new-prd-brand")?.value || "";

    const savedSuffix = document.getElementById("new-prd-suffix")?.value || "";

    const savedPrice = document.getElementById("new-prd-price")?.value || "";

    const savedCost = document.getElementById("new-prd-cost")?.value || "";

    

    // 3. Reset form

    document.getElementById("form-add-product").reset();

    

    // 4. Restore values

    if (keepType) {

        document.getElementById("new-prd-type").value = savedType;

        document.getElementById("keep-prd-type").checked = true;

    }

    if (keepBrand) {

        document.getElementById("new-prd-brand").value = savedBrand;

        document.getElementById("keep-prd-brand").checked = true;

    }

    if (keepSuffix) {

        document.getElementById("new-prd-suffix").value = savedSuffix;

        document.getElementById("keep-prd-suffix").checked = true;

    }

    if (keepPrice) {

        document.getElementById("new-prd-price").value = savedPrice;

        document.getElementById("keep-prd-price").checked = true;

    }

    if (keepCost) {

        document.getElementById("new-prd-cost").value = savedCost;

        document.getElementById("keep-prd-cost").checked = true;

    }

}





function updateSelectionUI() {

    // 1. Highlight rows based on selectedProductIds

    document.querySelectorAll(".product-row").forEach(row => {

        const prdId = parseInt(row.dataset.productId);

        const chk = row.querySelector(".product-select-checkbox");

        if (selectedProductIds.has(prdId)) {

            row.classList.add("selected-row");

            if (chk) chk.checked = true;

        } else {

            row.classList.remove("selected-row");

            if (chk) chk.checked = false;

        }

    });



    // 2. Update group checkboxes state

    document.querySelectorAll(".group-header-row").forEach(header => {

        const groupKey = header.dataset.groupKey;

        const groupItems = groupsCache[groupKey]?.items || [];

        const chk = header.querySelector(".group-select-checkbox");

        if (chk && groupItems.length > 0) {

            const allSelected = groupItems.every(p => selectedProductIds.has(p.id));

            const someSelected = groupItems.some(p => selectedProductIds.has(p.id));

            chk.checked = allSelected;

            chk.indeterminate = someSelected && !allSelected;

        }

    });



    // 3. Update global select all checkbox state

    const bulkSelectAll = document.getElementById("bulk-select-all");

    if (bulkSelectAll && visibleProductsCache.length > 0) {

        const allSelected = visibleProductsCache.every(p => selectedProductIds.has(p.id));

        const someSelected = visibleProductsCache.some(p => selectedProductIds.has(p.id));

        bulkSelectAll.checked = allSelected;

        bulkSelectAll.indeterminate = someSelected && !allSelected;

    }



    // 4. Show/hide bulk actions toolbar

    const toolbar = document.getElementById("bulk-actions-toolbar");

    const countText = document.getElementById("bulk-selected-count");

    if (toolbar && countText) {

        if (selectedProductIds.size > 0) {

            toolbar.style.display = "flex";

            countText.innerText = `Выбрано: ${selectedProductIds.size} товаров`;

        } else {

            toolbar.style.display = "none";

        }

    }

}



function clearBulkSelection() {

    selectedProductIds.clear();

    updateSelectionUI();

}



async function triggerBulkPrint() {

    if (selectedProductIds.size === 0) return;

    const copiesStr = prompt("Введите количество копий этикеток для каждого выбранного товара:", "1");

    if (copiesStr === null) return;

    const copies = Math.max(1, parseInt(copiesStr) || 1);

    

    const ids = Array.from(selectedProductIds);

    let successCount = 0;

    

    showToastMessage("Отправка групповой печати...");

    

    for (const id of ids) {

        const prod = productsCache.find(p => p.id === id);

        if (!prod) continue;

        

        try {
            const bulkSize = currentPrinterSettings.label_size || '30x20';
            let bulkImgBase64 = "";
            let bulkTsplRaw = "";
            try {
                const pkg = generateLabelPackage(prod.barcode, prod.name, prod.price, bulkSize, copies, currentPrinterSettings.barcode_stretch !== false);
                bulkImgBase64 = pkg.dataUrl;
                bulkTsplRaw = pkg.tsplRaw;
            } catch (e) {
                console.warn("Failed to generate bulk package:", e);
                try {
                    bulkImgBase64 = generateLabelDataUrl(prod.barcode, prod.name, prod.price, bulkSize, currentPrinterSettings.barcode_stretch !== false);
                } catch (e2) {}
            }

            const res = await fetch('/api/print', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    barcode: prod.barcode,
                    name: prod.name,
                    price: prod.price,
                    count: copies,
                    label_size: bulkSize,
                    printer_name: currentPrinterSettings.printer_name || '',
                    barcode_stretch: currentPrinterSettings.barcode_stretch !== false,
                    image_base64: bulkImgBase64,
                    tspl_raw: bulkTsplRaw
                })
            });

            const data = await res.json();

            if (data.success) {

                successCount++;

            }

        } catch (err) {

            console.error("Bulk print error for product ID " + id, err);

        }

    }

    

    showToastMessage(`Печать отправлена: успешно ${successCount} из ${ids.length} товаров!`);

    selectedProductIds.clear();

    updateSelectionUI();

}



async function triggerBulkRestock() {

    if (selectedProductIds.size === 0) return;

    const qtyStr = prompt(`Введите количество для прихода к выбранным ${selectedProductIds.size} товарам:`);

    if (qtyStr === null) return;

    const qty = parseInt(qtyStr);

    if (isNaN(qty) || qty <= 0) {

        alert("Некорректное количество!");

        return;

    }

    

    const costStr = prompt("Введите себестоимость (оставьте пустым или 0, чтобы использовать текущую себестоимость каждого товара):");

    if (costStr === null) return;

    const cost = parseFloat(costStr) || 0.0;

    

    const supplier = prompt("Введите имя поставщика (необязательно):") || "";

    

    const ids = Array.from(selectedProductIds);

    let successCount = 0;

    

    showToastMessage("Пополнение выбранных товаров...");

    

    for (const id of ids) {

        const prod = productsCache.find(p => p.id === id);

        if (!prod) continue;

        

        const finalCost = cost > 0 ? cost : (prod.cost_price || 0.0);

        

        try {

            const res = await fetch(`/api/products/${id}/restock`, {

                method: 'POST',

                headers: { 'Content-Type': 'application/json' },

                body: JSON.stringify({

                    quantity: qty,

                    purchase_price: finalCost,

                    supplier: supplier,

                    status: 'paid'

                })

            });

            const data = await res.json();

            if (data.success) {

                successCount++;

            }

        } catch (err) {

            console.error("Bulk restock error for product ID " + id, err);

        }

    }

    

    showToastMessage(`Приход оформлен: успешно ${successCount} из ${ids.length} товаров!`);

    selectedProductIds.clear();

    loadProducts();

}



async function triggerBulkDelete() {

    if (selectedProductIds.size === 0) return;

    if (!confirm(`Вы действительно хотите удалить выбранные ${selectedProductIds.size} товаров? Это действие полностью сотрет их со склада!`)) {

        return;

    }

    

    const ids = Array.from(selectedProductIds);

    let successCount = 0;

    

    showToastMessage("Удаление выбранных товаров...");

    

    for (const id of ids) {

        try {

            const res = await fetch(`/api/products/${id}`, {

                method: 'DELETE'

            });

            const data = await res.json();

            if (data.success) {

                successCount++;

            }

        } catch (err) {

            console.error("Bulk delete error for product ID " + id, err);

        }

    }

    

    showToastMessage(`Удалено: успешно ${successCount} из ${ids.length} товаров!`);

    selectedProductIds.clear();

    loadProducts();

}





// Alias to map missing loadShiftStatus calls to checkActiveShiftStatus

function loadShiftStatus() {

    if (typeof checkActiveShiftStatus === 'function') {

        checkActiveShiftStatus();

    }

}





// --- Inventory Reconciliation (Audit) Functions ---



function populateAuditFilters() {

    const filterIds = [

        "audit-filter-type", "audit-filter-brand", "audit-filter-model", 

        "audit-filter-suffix", "audit-filter-further-spec", "audit-filter-note", 

        "audit-filter-price", "audit-filter-supplier"

    ];

    filterIds.forEach(id => {

        const el = document.getElementById(id);

        if (el) el.value = "";

    });

    

    // Update datalists specifically for filters context

    updateDynamicDatalistsForAudit();

    setupAuditFilterListeners();

}



function updateDynamicDatalistsForAudit() {
    const dlTypes = document.getElementById("datalist-filter-types");
    const dlBrands = document.getElementById("datalist-filter-brands");
    const dlModels = document.getElementById("datalist-filter-models");
    const dlSuffixes = document.getElementById("datalist-filter-suffixes");
    const dlFurtherSpecs = document.getElementById("datalist-filter-further-specs");
    const dlNotes = document.getElementById("datalist-filter-notes");
    const dlPrices = document.getElementById("datalist-filter-prices");
    const dlSuppliers = document.getElementById("datalist-filter-suppliers");

    const valType = (document.getElementById("audit-filter-type")?.value || "").trim().toLowerCase();
    const valBrand = (document.getElementById("audit-filter-brand")?.value || "").trim().toLowerCase();
    const valModel = (document.getElementById("audit-filter-model")?.value || "").trim().toLowerCase();

    const types = new Set();
    const brands = new Set();
    const models = new Set();
    const suffixes = new Set();
    const furtherSpecs = new Set();
    const notes = new Set();
    const prices = new Set();
    const suppliers = new Set();

    const sourceProducts = (productsCache && productsCache.length > 0) ? productsCache : (auditProducts || []);

    sourceProducts.forEach(p => {
        const pType = (p.type || "").trim();
        const pBrand = (p.brand || "").trim();
        const pModel = (p.model || "").trim();
        const pSuffix = (p.unique_suffix || p.suffix || "").trim();
        const pFurther = (p.further_spec || "").trim();
        const pNote = (p.note || "").trim();
        const pPrice = p.price !== undefined && p.price !== null ? String(p.price).trim() : "";
        const pSupplier = (p.supplier || "").trim();

        if (pType) types.add(pType);

        if (!valType || pType.toLowerCase() === valType) {
            if (pBrand) brands.add(pBrand);
        }
        if ((!valType || pType.toLowerCase() === valType) &&
            (!valBrand || pBrand.toLowerCase() === valBrand)) {
            if (pModel) models.add(pModel);
        }
        if ((!valType || pType.toLowerCase() === valType) &&
            (!valBrand || pBrand.toLowerCase() === valBrand) &&
            (!valModel || pModel.toLowerCase() === valModel)) {
            if (pSuffix) suffixes.add(pSuffix);
        }
        if (pFurther) furtherSpecs.add(pFurther);
        if (pNote) notes.add(pNote);
        if (pPrice) prices.add(pPrice);
        if (pSupplier) suppliers.add(pSupplier);
    });

    const activeEl = document.activeElement;
    const fillDl = (dl, set, linkedInputId) => {
        if (!dl) return;
        // Do NOT destroy options if input is actively focused and already has options (native Chromium dropdown handles filtering)
        if (activeEl && linkedInputId && activeEl.id === linkedInputId && dl.children.length > 0) {
            return;
        }

        const newVals = Array.from(set).filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        const currentOptions = Array.from(dl.options || []).map(o => o.value);
        if (newVals.length === currentOptions.length && newVals.every((v, i) => v === currentOptions[i])) {
            return;
        }

        dl.innerHTML = "";
        const frag = document.createDocumentFragment();
        newVals.forEach(val => {
            const opt = document.createElement("option");
            opt.value = val;
            frag.appendChild(opt);
        });
        dl.appendChild(frag);
    };

    fillDl(dlTypes, types, "audit-filter-type");
    fillDl(dlBrands, brands, "audit-filter-brand");
    fillDl(dlModels, models, "audit-filter-model");
    fillDl(dlSuffixes, suffixes, "audit-filter-suffix");
    fillDl(dlFurtherSpecs, furtherSpecs, "audit-filter-further-spec");
    fillDl(dlNotes, notes, "audit-filter-note");
    fillDl(dlPrices, prices, "audit-filter-price");
    fillDl(dlSuppliers, suppliers, "audit-filter-supplier");
}

let _auditFilterListenersInitialized = false;
function setupAuditFilterListeners() {
    if (_auditFilterListenersInitialized) return;
    _auditFilterListenersInitialized = true;

    const filterInputIds = [
        "audit-filter-type", "audit-filter-brand", "audit-filter-model",
        "audit-filter-suffix", "audit-filter-further-spec", "audit-filter-note",
        "audit-filter-price", "audit-filter-supplier"
    ];

    filterInputIds.forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;

        el.addEventListener("input", () => {
            updateDynamicDatalistsForAudit();
        });

        el.addEventListener("change", () => {
            updateDynamicDatalistsForAudit();
        });

        el.addEventListener("focus", function() {
            updateDynamicDatalistsForAudit();
            this.select();
        });

        el.addEventListener("click", function() {
            updateDynamicDatalistsForAudit();
        });
    });
}

function matchesAuditBarcode(prodBarcode, queryRaw, queryCleanDigits) {

    if (prodBarcode === null || prodBarcode === undefined) return false;

    const bStr = String(prodBarcode).trim().toLowerCase();

    if (!bStr) return false;

    const qRaw = String(queryRaw || '').trim().toLowerCase();

    if (!qRaw) return false;



    // 1. Direct raw string match (case-insensitive)

    if (bStr === qRaw) return true;



    // 2. Pure digits match

    const bClean = bStr.replace(/\D/g, '');

    if (queryCleanDigits && bClean && bClean === queryCleanDigits) return true;



    // 3. Comma-separated barcodes (e.g. "1383, 2580")

    if (bStr.includes(',')) {

        const parts = bStr.split(',');

        for (let i = 0; i < parts.length; i++) {

            const partTrim = parts[i].trim().toLowerCase();

            if (partTrim === qRaw) return true;

            const partClean = partTrim.replace(/\D/g, '');

            if (queryCleanDigits && partClean && partClean === queryCleanDigits) return true;

        }

    }

    return false;

}



// --- PROFESSIONAL INVENTORY RECONCILIATION ---
// Easy CRM Manual Discrepancy Reconciliation & Act System v2.39

let currentActItems = [];
let currentActSelectedProduct = null;
let currentActName = 'Ручная сверка расхождений';
let currentActNumber = '';
let currentActFilterOnlyDiff = false;
const ACT_STORAGE_KEY = 'easycrm_act_draft_v1';

function playReconBeep(type) {
    if (typeof isAppSoundEnabled === 'function' && !isAppSoundEnabled()) return;
    try {
        if (typeof initAudio === 'function') initAudio();
        const now = audioCtx ? audioCtx.currentTime : 0;
        const vol = (typeof getAppSoundVolume === 'function') ? getAppSoundVolume() : 1.0;
        if (vol <= 0.01) return;

        if (type === 'alien' || type === 'error') {
            // Loud unmistakable multi-tone warning buzzer for revision
            if (typeof playErrorBuzz === 'function') {
                playErrorBuzz(true);
            }
            return;
        }

        if (type === 'warning') {
            // Loud distinct warning tone for revision: harsh descending buzz
            if (!audioCtx) return;
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.type = 'sawtooth';
            osc.frequency.setValueAtTime(380, now);
            osc.frequency.exponentialRampToValueAtTime(220, now + 0.18);
            gain.gain.setValueAtTime(0.75 * vol, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.20);
            osc.start(now);
            osc.stop(now + 0.20);
            return;
        }

        if (type === 'chord') {
            // Loud tri-tone rising major chord for revision completion / match
            if (typeof playSuccessBeep === 'function') {
                playSuccessBeep(true);
            }
            return;
        }

        // LOUD REVISION SCANNER BEEP (Piercing high-volume 2093Hz + 1046Hz dual-oscillator warehouse beep):
        if (typeof playScanBeep === 'function') {
            playScanBeep(true);
        } else if (audioCtx) {
            const osc1 = audioCtx.createOscillator();
            const gain1 = audioCtx.createGain();
            osc1.connect(gain1);
            gain1.connect(audioCtx.destination);
            osc1.type = 'triangle';
            osc1.frequency.setValueAtTime(2093, now);
            osc1.frequency.exponentialRampToValueAtTime(2349, now + 0.04);
            const targetGain1 = 0.85 * vol;
            gain1.gain.setValueAtTime(0.001, now);
            gain1.gain.linearRampToValueAtTime(targetGain1, now + 0.006);
            gain1.gain.setValueAtTime(targetGain1, now + 0.06);
            gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.10);
            osc1.start(now);
            osc1.stop(now + 0.10);
        }
    } catch (e) {
        console.error("playReconBeep error:", e);
    }
}

function getTodayActDateStr() {
    const d = new Date();
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    return `${day}.${month}.${year}`;
}

function generateActNumberPreview() {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const rnd = Math.floor(100 + Math.random() * 900);
    return `АКТ-${year}${month}${day}-${rnd}`;
}

function saveActDraftToStorage() {
    try {
        const nameInput = document.getElementById('act-name-input');
        if (nameInput) currentActName = nameInput.value.trim() || 'Ручная сверка расхождений';

        const data = {
            actNumber: currentActNumber,
            actName: currentActName,
            items: currentActItems,
            selectedBrands: window.selectedActBrands || [],
            timestamp: Date.now()
        };
        localStorage.setItem(ACT_STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
        console.warn('Failed to save act draft to storage:', e);
    }
}

function loadActDraftFromStorage() {
    try {
        const raw = localStorage.getItem(ACT_STORAGE_KEY);
        if (!raw) return false;
        const data = JSON.parse(raw);
        if (data && Array.isArray(data.items)) {
            currentActItems = data.items;
            if (data.actNumber) currentActNumber = data.actNumber;
            if (data.actName) currentActName = data.actName;
            if (Array.isArray(data.selectedBrands)) {
                window.selectedActBrands = data.selectedBrands;
            }
            return true;
        }
    } catch (e) {}
    return false;
}

function clearActDraftStorage() {
    try {
        localStorage.removeItem(ACT_STORAGE_KEY);
    } catch (e) {}
}

function initAuditSession() {
    const dateEl = document.getElementById('act-current-date');
    if (dateEl) dateEl.textContent = getTodayActDateStr();

    const restored = loadActDraftFromStorage();
    if (!restored || !currentActNumber) {
        currentActNumber = generateActNumberPreview();
    }

    const numEl = document.getElementById('act-current-number');
    if (numEl) numEl.textContent = currentActNumber;

    const nameInput = document.getElementById('act-name-input');
    if (nameInput && currentActName) nameInput.value = currentActName;

    populateActCategoryDropdowns();
    renderActItemsTable();
    updateActKPIs();

    setTimeout(() => {
        const searchInp = document.getElementById('act-quick-search-input');
        if (searchInp) searchInp.focus();
    }, 100);
}

function getProductsCatalog() {
    if (typeof productsCache !== 'undefined' && Array.isArray(productsCache) && productsCache.length > 0) {
        return productsCache;
    }
    if (Array.isArray(window.products) && window.products.length > 0) {
        return window.products;
    }
    return [];
}

function onActProductSearchInput(rawQuery) {
    const dropdown = document.getElementById('act-search-dropdown');
    if (!dropdown) return;

    const query = (rawQuery || '').trim().toLowerCase();
    if (!query) {
        dropdown.style.display = 'none';
        dropdown.innerHTML = '';
        return;
    }

    const catalog = getProductsCatalog();
    const cleanDigits = query.replace(/\D/g, '');

    const rawMatches = catalog.filter(p => {
        const b = (p.barcode || '').toLowerCase();
        const n = (p.name || p.title || '').toLowerCase();
        if (b && b === query) return true;
        if (cleanDigits && b.replace(/\D/g, '') === cleanDigits) return true;
        if (n.includes(query)) return true;
        return false;
    });

    rawMatches.sort((a, b) => {
        const aBarcode = (a.barcode || '').trim().toLowerCase();
        const bBarcode = (b.barcode || '').trim().toLowerCase();
        const aIsBarcode = Boolean(aBarcode === query || (cleanDigits && aBarcode.replace(/\D/g, '') === cleanDigits));
        const bIsBarcode = Boolean(bBarcode === query || (cleanDigits && bBarcode.replace(/\D/g, '') === cleanDigits));
        if (aIsBarcode && !bIsBarcode) return -1;
        if (!aIsBarcode && bIsBarcode) return 1;
        return 0;
    });

    const matches = rawMatches.slice(0, 12);

    if (matches.length === 0) {
        dropdown.innerHTML = `
            <div style="padding: 12px 16px; color: #94a3b8; font-size: 0.85rem; text-align: center;">
                Товар не найден в каталоге
            </div>
        `;
        dropdown.style.display = 'block';
        return;
    }

    let html = '';
    matches.forEach(p => {
        const stock = parseInt(p.quantity !== undefined ? p.quantity : (p.stock !== undefined ? p.stock : 0), 10) || 0;
        const price = parseFloat(p.price || p.retail_price || 0) || 0;
        const stockColor = stock <= 0 ? '#ef4444' : (stock <= 3 ? '#fbbf24' : '#38bdf8');

        html += `
            <div class="act-search-item" onclick="selectProductForActById(${p.id})" style="padding: 10px 14px; border-bottom: 1px solid rgba(255,255,255,0.06); cursor: pointer; display: flex; justify-content: space-between; align-items: center; transition: background 0.15s;" onmouseover="this.style.background='rgba(56, 189, 248, 0.12)'" onmouseout="this.style.background='transparent'">
                <div>
                    <div style="font-weight: 700; color: #fff; font-size: 0.9rem;">${escapeHtml(p.name || p.title || '')}</div>
                    <div style="font-size: 0.75rem; color: #94a3b8; margin-top: 2px;">
                        <span>Код: <strong style="font-family: monospace; color: #cbd5e1;">${escapeHtml(p.barcode || '—')}</strong></span>
                        ${p.type ? `<span> • Тип: ${escapeHtml(p.type)}</span>` : ''}
                        ${p.brand ? `<span> • Бренд: ${escapeHtml(p.brand)}</span>` : ''}
                        ${p.model ? `<span> • Модель: ${escapeHtml(p.model)}</span>` : ''}
                    </div>
                </div>
                <div style="text-align: right; flex-shrink: 0; margin-left: 12px;">
                    <div style="color: #38bdf8; font-weight: 700; font-size: 0.88rem;">${formatCurrency(price)} сум</div>
                    <div style="font-size: 0.75rem; color: ${stockColor}; font-weight: 700;">Учёт: ${stock} шт.</div>
                </div>
            </div>
        `;
    });

    dropdown.innerHTML = html;
    dropdown.style.display = 'block';
}

function onActQuickSearchKeydown(e) {
    if (e.key === 'Enter') {
        e.preventDefault();
        const inp = document.getElementById('act-quick-search-input');
        const query = (inp ? inp.value : '').trim().toLowerCase();
        if (!query) {
            if (currentActSelectedProduct) {
                confirmAddSelectedProductToAct();
            }
            return;
        }

        const catalog = getProductsCatalog();
        const cleanDigits = query.replace(/\D/g, '');

        let exactMatch = (typeof productsBarcodeMap !== 'undefined' && (productsBarcodeMap.get(query) || (cleanDigits && productsBarcodeMap.get(cleanDigits))))
            || catalog.find(p => {
                const parts = (p.barcode || '').toLowerCase().split(',').map(s => s.trim());
                return parts.includes(query) || (cleanDigits && parts.some(s => s.replace(/\D/g, '') === cleanDigits));
            });

        if (!exactMatch) {
            exactMatch = catalog.find(p => (p.name || p.title || '').toLowerCase().includes(query));
        }

        if (exactMatch) {
            selectProductForAct(exactMatch);
        } else {
            playReconBeep('warning');
            if (typeof showToast === 'function') {
                showToast(`❌ Товар "${query}" не найден в базе склада`, 'error');
            }
        }
    } else if (e.key === 'Escape') {
        const dropdown = document.getElementById('act-search-dropdown');
        if (dropdown) dropdown.style.display = 'none';
    }
}

function selectProductForActById(id) {
    const catalog = getProductsCatalog();
    const prod = catalog.find(p => p.id === id);
    if (prod) selectProductForAct(prod);
}

function selectProductForAct(prod) {
    currentActSelectedProduct = prod;

    const dropdown = document.getElementById('act-search-dropdown');
    if (dropdown) dropdown.style.display = 'none';

    const box = document.getElementById('act-selected-product-box');
    if (!box) return;

    const stock = parseInt(prod.quantity !== undefined ? prod.quantity : (prod.stock !== undefined ? prod.stock : 0), 10) || 0;
    const price = parseFloat(prod.price || prod.retail_price || 0) || 0;

    document.getElementById('act-sel-name').textContent = prod.name || prod.title || 'Без названия';
    document.getElementById('act-sel-barcode').textContent = prod.barcode || '—';
    document.getElementById('act-sel-price').textContent = `${formatCurrency(price)} сум`;
    document.getElementById('act-sel-stock').textContent = `${stock} шт.`;

    const existing = currentActItems.find(it => {

        if (it.product_id === prod.id) return true;

        const itParts = (it.barcode || '').toLowerCase().split(',').map(s => s.trim());

        const prodParts = (prod.barcode || '').toLowerCase().split(',').map(s => s.trim());

        return itParts.some(b => b && prodParts.includes(b));

    });
    const factInput = document.getElementById('act-sel-fact-input');
    const reasonSel = document.getElementById('act-sel-reason');

    if (existing) {
        if (factInput) factInput.value = existing.actual_stock;
        if (reasonSel && existing.reason) reasonSel.value = existing.reason;
    } else {
        if (factInput) factInput.value = Math.max(0, stock - 1);
        if (reasonSel) reasonSel.value = 'Недостача / Утеря';
    }

    updateSelectedDiffBadge();
    box.style.display = 'block';

    setTimeout(() => {
        if (factInput) {
            factInput.focus();
            factInput.select();
        }
    }, 50);
}

function stepActFact(delta) {
    const factInput = document.getElementById('act-sel-fact-input');
    if (!factInput) return;
    const current = parseInt(factInput.value, 10) || 0;
    factInput.value = Math.max(0, current + delta);
    updateSelectedDiffBadge();
}

function onActFactChange(val) {
    updateSelectedDiffBadge();
}

function updateSelectedDiffBadge() {
    if (!currentActSelectedProduct) return;
    const badge = document.getElementById('act-sel-diff-badge');
    const factInput = document.getElementById('act-sel-fact-input');
    const reasonSel = document.getElementById('act-sel-reason');
    if (!badge || !factInput) return;

    const stock = parseInt(currentActSelectedProduct.quantity !== undefined ? currentActSelectedProduct.quantity : (currentActSelectedProduct.stock !== undefined ? currentActSelectedProduct.stock : 0), 10) || 0;
    const fact = parseInt(factInput.value, 10) || 0;
    const diff = fact - stock;
    const price = parseFloat(currentActSelectedProduct.price || currentActSelectedProduct.retail_price || 0) || 0;
    const diffSum = Math.abs(diff) * price;

    if (diff === 0) {
        badge.innerHTML = '<span style="color: #10b981; font-weight: 800;">✓ 0 шт. (Сходится)</span>';
        badge.style.borderColor = '#10b981';
    } else if (diff < 0) {
        badge.innerHTML = `<span style="color: #ef4444; font-weight: 800;">Недостача: ${diff} шт. (-${formatCurrency(diffSum)} сум)</span>`;
        badge.style.borderColor = '#ef4444';
        if (reasonSel && reasonSel.value === 'Излишек при приёмке') {
            reasonSel.value = 'Недостача / Утеря';
        }
    } else {
        badge.innerHTML = `<span style="color: #38bdf8; font-weight: 800;">Излишек: +${diff} шт. (+${formatCurrency(diffSum)} сум)</span>`;
        badge.style.borderColor = '#38bdf8';
        if (reasonSel && reasonSel.value === 'Недостача / Утеря') {
            reasonSel.value = 'Излишек при приёмке';
        }
    }
}

function cancelActProductSelect() {
    currentActSelectedProduct = null;
    const box = document.getElementById('act-selected-product-box');
    if (box) box.style.display = 'none';

    const inp = document.getElementById('act-quick-search-input');
    if (inp) {
        inp.value = '';
        inp.focus();
    }
}

function confirmAddSelectedProductToAct() {
    if (!currentActSelectedProduct) return;

    const factInput = document.getElementById('act-sel-fact-input');
    const reasonSel = document.getElementById('act-sel-reason');

    const prod = currentActSelectedProduct;
    const stock = parseInt(prod.quantity !== undefined ? prod.quantity : (prod.stock !== undefined ? prod.stock : 0), 10) || 0;
    const fact = parseInt(factInput ? factInput.value : 0, 10) || 0;
    const price = parseFloat(prod.price || prod.retail_price || 0) || 0;
    const cost = parseFloat(prod.cost_price || 0) || 0;
    const reason = reasonSel ? reasonSel.value : 'Недостача / Утеря';
    const diff = fact - stock;

    const existingIdx = currentActItems.findIndex(it => {

        if (it.product_id === prod.id) return true;

        const itParts = (it.barcode || '').toLowerCase().split(',').map(s => s.trim());

        const prodParts = (prod.barcode || '').toLowerCase().split(',').map(s => s.trim());

        return itParts.some(b => b && prodParts.includes(b));

    });
    const actItem = {
        id: prod.id,
        product_id: prod.id,
        name: prod.name || prod.title || 'Без названия',
        barcode: prod.barcode || '',
        type: prod.type || '',
        brand: prod.brand || '',
        model: prod.model || '',
        price: price,
        cost_price: cost,
        expected_stock: stock,
        actual_stock: fact,
        difference: diff,
        reason: reason
    };

    if (existingIdx >= 0) {
        currentActItems[existingIdx] = actItem;
    } else {
        currentActItems.unshift(actItem);
    }

    playReconBeep('success');
    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();
    cancelActProductSelect();

    if (typeof showToast === 'function') {
        const diffText = diff === 0 ? 'сходится' : (diff < 0 ? `недостача ${diff} шт.` : `излишек +${diff} шт.`);
        showToast(`✓ Товар "${actItem.name}" внесен в акт (${diffText})`, 'success');
    }
}

function toggleActCategorySelector() {
    const panel = document.getElementById('act-category-selector-panel');
    if (!panel) return;
    const isHidden = panel.style.display === 'none' || panel.style.display === '';
    panel.style.display = isHidden ? 'block' : 'none';
    if (isHidden) {
        populateActCategoryDropdowns();
    }
}

function populateActCategoryDropdowns() {
    const catalog = getProductsCatalog();
    const typeSel = document.getElementById('act-cat-type');
    if (!typeSel) return;

    const types = new Set();
    catalog.forEach(p => {
        const t = (p.type || '').trim();
        if (t) types.add(t);
    });

    const sortedTypes = Array.from(types).sort((a, b) => a.localeCompare(b, 'ru'));
    let html = '<option value="">Все типы товаров</option>';
    sortedTypes.forEach(t => {
        html += `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`;
    });
    typeSel.innerHTML = html;

    populateActBrands();
    populateActModels();
    updateActCatButtonCount();
}

window.selectedActBrands = [];

function toggleActBrandDropdown(event) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    const dropdown = document.getElementById('act-cat-brand-dropdown');
    const btn = document.getElementById('act-cat-brand-btn');
    const arrow = document.getElementById('act-cat-brand-arrow');
    if (!dropdown) return;

    const isVisible = dropdown.style.display === 'block';
    if (isVisible) {
        dropdown.style.display = 'none';
        if (btn) btn.style.borderColor = '#334155';
        if (arrow) arrow.style.transform = 'rotate(0deg)';
    } else {
        dropdown.style.display = 'block';
        if (btn) btn.style.borderColor = '#38bdf8';
        if (arrow) arrow.style.transform = 'rotate(180deg)';
        const searchInput = document.getElementById('act-cat-brand-search');
        if (searchInput) {
            searchInput.value = '';
            filterActBrandList('');
            setTimeout(() => searchInput.focus(), 50);
        }
    }
}

function closeActBrandDropdown() {
    const dropdown = document.getElementById('act-cat-brand-dropdown');
    const btn = document.getElementById('act-cat-brand-btn');
    const arrow = document.getElementById('act-cat-brand-arrow');
    if (dropdown) dropdown.style.display = 'none';
    if (btn) btn.style.borderColor = '#334155';
    if (arrow) arrow.style.transform = 'rotate(0deg)';
}

// Global click-outside listener for brand dropdown
document.addEventListener('click', function(e) {
    const dropdown = document.getElementById('act-cat-brand-dropdown');
    const btn = document.getElementById('act-cat-brand-btn');
    if (!dropdown || dropdown.style.display !== 'block') return;
    if (!dropdown.contains(e.target) && !btn?.contains(e.target)) {
        closeActBrandDropdown();
    }
});

function updateActBrandButtonUI() {
    const labelEl = document.getElementById('act-cat-brand-label');
    const badgeEl = document.getElementById('act-cat-brand-count-badge');
    const hiddenInp = document.getElementById('act-cat-brand');
    const statsEl = document.getElementById('act-cat-brand-stats');
    const sel = window.selectedActBrands || [];

    if (hiddenInp) {
        hiddenInp.value = sel.join(', ');
    }

    if (statsEl) {
        const totalItems = document.querySelectorAll('#act-cat-brand-list .act-brand-item').length;
        statsEl.textContent = `Выбрано: ${sel.length} из ${totalItems}`;
    }

    if (sel.length === 0) {
        if (labelEl) {
            labelEl.textContent = 'Все бренды';
            labelEl.style.color = '#fff';
            labelEl.style.fontWeight = '400';
        }
        if (badgeEl) badgeEl.style.display = 'none';
    } else if (sel.length === 1) {
        if (labelEl) {
            labelEl.textContent = `🏷️ ${sel[0]}`;
            labelEl.style.color = '#38bdf8';
            labelEl.style.fontWeight = '700';
        }
        if (badgeEl) {
            badgeEl.textContent = '1';
            badgeEl.style.display = 'inline-block';
        }
    } else if (sel.length === 2) {
        if (labelEl) {
            labelEl.textContent = `🏷️ ${sel[0]}, ${sel[1]}`;
            labelEl.style.color = '#38bdf8';
            labelEl.style.fontWeight = '700';
        }
        if (badgeEl) {
            badgeEl.textContent = '2';
            badgeEl.style.display = 'inline-block';
        }
    } else {
        if (labelEl) {
            labelEl.textContent = `🏷️ Выбрано ${sel.length}: ${sel.slice(0, 2).join(', ')}...`;
            labelEl.style.color = '#38bdf8';
            labelEl.style.fontWeight = '700';
        }
        if (badgeEl) {
            badgeEl.textContent = String(sel.length);
            badgeEl.style.display = 'inline-block';
        }
    }
}

function onActBrandCheckboxChange(brand, isChecked) {
    if (!window.selectedActBrands) window.selectedActBrands = [];
    const bLower = (brand || '').trim().toLowerCase();
    if (!bLower) return;

    if (isChecked) {
        if (!window.selectedActBrands.some(b => b.toLowerCase() === bLower)) {
            window.selectedActBrands.push(brand.trim());
        }
    } else {
        window.selectedActBrands = window.selectedActBrands.filter(b => b.toLowerCase() !== bLower);
    }

    // Update row visual styling
    const allLabels = document.querySelectorAll('#act-cat-brand-list .act-brand-item');
    allLabels.forEach(lbl => {
        if (lbl.getAttribute('data-brand') === bLower) {
            lbl.style.background = isChecked ? '#1e293b' : 'transparent';
            lbl.style.borderLeftColor = isChecked ? '#38bdf8' : 'transparent';
            const sp = lbl.querySelector('.brand-name-span');
            if (sp) {
                sp.style.fontWeight = isChecked ? '700' : '400';
                sp.style.color = isChecked ? '#38bdf8' : '#e2e8f0';
            }
        }
    });

    updateActBrandButtonUI();
    onActCatBrandChange();
}

function selectAllActBrands(selectAll) {
    const items = document.querySelectorAll('#act-cat-brand-list .act-brand-item');
    if (!window.selectedActBrands) window.selectedActBrands = [];

    if (selectAll) {
        const newBrands = [];
        items.forEach(it => {
            const cb = it.querySelector('input[type="checkbox"]');
            if (cb && it.style.display !== 'none') {
                cb.checked = true;
                newBrands.push(cb.value);
                it.style.background = '#1e293b';
                it.style.borderLeftColor = '#38bdf8';
                const sp = it.querySelector('.brand-name-span');
                if (sp) {
                    sp.style.fontWeight = '700';
                    sp.style.color = '#38bdf8';
                }
            }
        });
        window.selectedActBrands = Array.from(new Set([...window.selectedActBrands, ...newBrands]));
    } else {
        items.forEach(it => {
            const cb = it.querySelector('input[type="checkbox"]');
            if (cb) {
                cb.checked = false;
                it.style.background = 'transparent';
                it.style.borderLeftColor = 'transparent';
                const sp = it.querySelector('.brand-name-span');
                if (sp) {
                    sp.style.fontWeight = '400';
                    sp.style.color = '#e2e8f0';
                }
            }
        });
        window.selectedActBrands = [];
    }

    updateActBrandButtonUI();
    onActCatBrandChange();
}

function filterActBrandList(query) {
    const q = (query || '').trim().toLowerCase();
    const items = document.querySelectorAll('#act-cat-brand-list .act-brand-item');
    items.forEach(it => {
        const brand = it.getAttribute('data-brand') || '';
        if (!q || brand.includes(q)) {
            it.style.display = 'flex';
        } else {
            it.style.display = 'none';
        }
    });
}

function onActCatTypeChange() {
    populateActBrands();
    populateActModels();
    updateActCatButtonCount();
    const typeVal = (document.getElementById('act-cat-type')?.value || '').trim();
    const selBrands = window.selectedActBrands || [];
    if (typeVal && selBrands.length > 0) {
        loadSelectedCategoryIntoAct(false);
    }
}

function populateActBrands() {
    const catalog = getProductsCatalog();
    const typeVal = (document.getElementById('act-cat-type')?.value || '').trim().toLowerCase();
    const listEl = document.getElementById('act-cat-brand-list');
    const statsEl = document.getElementById('act-cat-brand-stats');
    if (!listEl) return;

    const brandCounts = new Map();
    catalog.forEach(p => {
        if (typeVal && (p.type || '').trim().toLowerCase() !== typeVal) return;
        const b = (p.brand || '').trim();
        if (b) {
            brandCounts.set(b, (brandCounts.get(b) || 0) + 1);
        }
    });

    const sortedBrands = Array.from(brandCounts.keys()).sort((a, b) => a.localeCompare(b, 'ru'));

    // Filter out brands in window.selectedActBrands that don't exist anymore for this type
    if (window.selectedActBrands && window.selectedActBrands.length > 0) {
        window.selectedActBrands = window.selectedActBrands.filter(sb => 
            sortedBrands.some(b => b.toLowerCase() === sb.toLowerCase())
        );
    } else {
        window.selectedActBrands = [];
    }

    if (sortedBrands.length === 0) {
        listEl.innerHTML = '<div style="color: #94a3b8; font-size: 0.75rem; padding: 8px 4px; text-align: center;">Нет брендов для выбранного типа</div>';
        if (statsEl) statsEl.textContent = 'Всего: 0';
        updateActBrandButtonUI();
        return;
    }

    let html = '';
    sortedBrands.forEach(b => {
        const isChecked = window.selectedActBrands.some(sb => sb.toLowerCase() === b.toLowerCase());
        const count = brandCounts.get(b) || 0;
        const escB = escapeHtml(b);
        html += `
            <label class="act-brand-item" data-brand="${escB.toLowerCase()}" style="display: flex; align-items: center; justify-content: space-between; padding: 4px 6px; border-radius: 4px; cursor: pointer; color: #f1f5f9; font-size: 0.78rem; background: ${isChecked ? '#1e293b' : 'transparent'}; border-left: 3px solid ${isChecked ? '#38bdf8' : 'transparent'}; user-select: none;" onmouseover="if(!this.querySelector('input').checked) this.style.background='#1e293b'" onmouseout="if(!this.querySelector('input').checked) this.style.background='transparent'">
                <div style="display: flex; align-items: center; gap: 7px; overflow: hidden;">
                    <input type="checkbox" value="${escB}" ${isChecked ? 'checked' : ''} onchange="onActBrandCheckboxChange('${escB}', this.checked)" style="accent-color: #38bdf8; cursor: pointer; width: 14px; height: 14px; margin: 0;">
                    <span class="brand-name-span" style="font-weight: ${isChecked ? '700' : '400'}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: ${isChecked ? '#38bdf8' : '#e2e8f0'};">${escB}</span>
                </div>
                <span style="font-size: 0.68rem; color: #94a3b8; background: #0f172a; padding: 1px 6px; border-radius: 10px; border: 1px solid #334155; margin-left: 6px; white-space: nowrap;">${count} шт</span>
            </label>
        `;
    });
    listEl.innerHTML = html;

    if (statsEl) {
        statsEl.textContent = `Всего: ${sortedBrands.length}`;
    }

    updateActBrandButtonUI();
}

function onActCatBrandChange() {
    populateActModels();
    updateActCatButtonCount();
    const selBrands = window.selectedActBrands || [];
    const typeVal = (document.getElementById('act-cat-type')?.value || '').trim();
    if (selBrands.length > 0 || typeVal) {
        // Automatically load all items of the selected brands/type directly into the act table!
        loadSelectedCategoryIntoAct(false);
    }
}

function populateActModels() {
    const catalog = getProductsCatalog();
    const typeVal = (document.getElementById('act-cat-type')?.value || '').trim().toLowerCase();
    const selectedBrands = (window.selectedActBrands || []).map(b => b.trim().toLowerCase());
    const modelSel = document.getElementById('act-cat-model');
    if (!modelSel) return;

    const models = new Set();
    catalog.forEach(p => {
        if (typeVal && (p.type || '').trim().toLowerCase() !== typeVal) return;
        const pb = (p.brand || '').trim().toLowerCase();
        if (selectedBrands.length > 0 && !selectedBrands.includes(pb)) return;
        const m = (p.model || '').trim();
        if (m) models.add(m);
    });

    const sortedModels = Array.from(models).sort((a, b) => a.localeCompare(b, 'ru'));
    let headerText = '-- Все модели --';
    if (selectedBrands.length === 1) {
        headerText = '-- Все модели бренда --';
    } else if (selectedBrands.length > 1) {
        headerText = `-- Все модели выбранных брендов (${selectedBrands.length}) --`;
    }
    let html = `<option value="">${headerText}</option>`;
    sortedModels.forEach(m => {
        html += `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`;
    });
    modelSel.innerHTML = html;
}

function onActCatModelChange() {
    updateActCatButtonCount();
    const modelVal = (document.getElementById('act-cat-model')?.value || '').trim();
    const selBrands = window.selectedActBrands || [];
    const typeVal = (document.getElementById('act-cat-type')?.value || '').trim();
    if (modelVal || selBrands.length > 0 || typeVal) {
        // Auto-load items of the selected model (or all models of the brands if modelVal is empty)
        loadSelectedCategoryIntoAct(false);
    }
}

function getActMatchedCategoryProducts() {
    const catalog = getProductsCatalog();
    const typeVal = (document.getElementById('act-cat-type')?.value || '').trim().toLowerCase();
    const selectedBrands = (window.selectedActBrands || []).map(b => b.trim().toLowerCase());
    const modelVal = (document.getElementById('act-cat-model')?.value || '').trim().toLowerCase();

    if (!typeVal && selectedBrands.length === 0 && !modelVal) {
        return [];
    }

    return catalog.filter(p => {
        if (typeVal && (p.type || '').trim().toLowerCase() !== typeVal) return false;
        const pb = (p.brand || '').trim().toLowerCase();
        if (selectedBrands.length > 0 && !selectedBrands.includes(pb)) return false;
        if (modelVal && (p.model || '').trim().toLowerCase() !== modelVal) return false;
        return true;
    });
}

function updateActCatButtonCount() {
    const btn = document.getElementById('btn-load-act-cat');
    if (!btn) return;
    const matches = getActMatchedCategoryProducts();
    if (matches.length > 0) {
        btn.innerHTML = `📥 Загрузить в акт (${matches.length} поз.)`;
        btn.style.opacity = '1';
    } else {
        btn.innerHTML = `📥 Загрузить в акт`;
        btn.style.opacity = '0.7';
    }
}

function loadNonZeroStockProductsIntoAct() {
    let catalog = typeof getProductsCatalog === 'function' ? getProductsCatalog() : [];
    if (!catalog || catalog.length === 0) {
        if (typeof productsCache !== 'undefined' && Array.isArray(productsCache) && productsCache.length > 0) {
            catalog = productsCache;
        } else if (Array.isArray(window.products) && window.products.length > 0) {
            catalog = window.products;
        }
    }

    if (!catalog || catalog.length === 0) {
        if (typeof loadProducts === 'function') {
            const btn = document.getElementById('btn-load-nonzero-act');
            if (btn) btn.innerHTML = '<span>⏳ Загрузка каталога...</span>';
            loadProducts().then(() => {
                if (btn) btn.innerHTML = '<span>📋 Ручная сверка расхождений</span>';
                loadNonZeroStockProductsIntoAct();
            }).catch(() => {
                if (btn) btn.innerHTML = '<span>📋 Ручная сверка расхождений</span>';
                alert('Не удалось загрузить каталог товаров. Проверьте соединение.');
            });
            return;
        }
    }

    // Filter products where stock != 0 (positive or negative)
    const nonZeroProducts = catalog.filter(p => {
        const stock = parseInt(p.quantity !== undefined ? p.quantity : (p.stock !== undefined ? p.stock : 0), 10) || 0;
        return stock !== 0;
    });

    if (nonZeroProducts.length === 0) {
        alert('На складе нет товаров с ненулевым остатком.');
        return;
    }

    // If act already has items, ask confirmation
    if (currentActItems && currentActItems.length > 0) {
        if (!confirm(`В текущем акте уже есть ${currentActItems.length} поз.\nЗагрузить все товары склада с ненулевым остатком (${nonZeroProducts.length} поз.) вместо текущих?`)) {
            return;
        }
    }

    // Reset "only diff" filter so user can see all loaded items
    if (currentActFilterOnlyDiff) {
        currentActFilterOnlyDiff = false;
        const diffBtn = document.getElementById('btn-filter-act-diff');
        if (diffBtn) {
            diffBtn.style.background = '';
            diffBtn.style.borderColor = '';
            diffBtn.style.color = '';
            diffBtn.textContent = 'Только расхождения';
        }
    }

    const initMode = document.querySelector('input[name="act-init-mode"]:checked')?.value || 'zero';
    const isScanMode = (initMode === 'zero');

    currentActItems = nonZeroProducts.map(prod => {
        const stock = parseInt(prod.quantity !== undefined ? prod.quantity : (prod.stock !== undefined ? prod.stock : 0), 10) || 0;
        const price = parseFloat(prod.price || prod.retail_price || 0) || 0;
        const cost = parseFloat(prod.cost_price || 0) || 0;

        const actual = isScanMode ? 0 : stock;
        const diff = actual - stock;
        let reason = 'Совпадает';
        if (diff < 0) reason = 'Недостача / Утеря';
        else if (diff > 0) reason = 'Излишек при приёмке';

        return {
            id: prod.id,
            product_id: prod.id,
            name: prod.name || prod.title || 'Без названия',
            barcode: prod.barcode || '',
            type: prod.type || '',
            brand: prod.brand || '',
            model: prod.model || '',
            price: price,
            cost_price: cost,
            expected_stock: stock,
            actual_stock: actual,
            scanned_count: 0,
            difference: diff,
            reason: reason
        };
    });

    currentActName = 'Ручная сверка расхождений (остатки ≠ 0)';
    window.currentActIsManualRecon = true;
    const nameInput = document.getElementById('act-name-input');
    if (nameInput) {
        nameInput.value = currentActName;
    }

    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();

    if (typeof playReconBeep === 'function') {
        playReconBeep('scan');
    }

    if (typeof showToast === 'function') {
        showToast(`✓ Загружено ${nonZeroProducts.length} поз. с ненулевым остатком`, 'success');
    } else if (typeof showToastMessage === 'function') {
        showToastMessage(`✓ Загружено ${nonZeroProducts.length} поз. с ненулевым остатком`);
    } else {
        alert(`✓ Загружено ${nonZeroProducts.length} товаров с ненулевым остатком для сверки.`);
    }
}
window.loadNonZeroStockProductsIntoAct = loadNonZeroStockProductsIntoAct;

function loadSelectedCategoryIntoAct(shouldClose = false) {
    const catalog = getProductsCatalog();
    const typeVal = (document.getElementById('act-cat-type')?.value || '').trim();
    const selectedBrands = window.selectedActBrands || [];
    const modelVal = (document.getElementById('act-cat-model')?.value || '').trim();

    const typeLower = typeVal.toLowerCase();
    const selectedBrandsLower = selectedBrands.map(b => b.trim().toLowerCase());
    const modelLower = modelVal.toLowerCase();

    if (!typeLower && selectedBrandsLower.length === 0 && !modelLower) {
        alert('Пожалуйста, выберите хотя бы тип товара, бренд или модель для загрузки в акт.');
        return;
    }

    const matchedProducts = catalog.filter(p => {
        if (typeLower && (p.type || '').trim().toLowerCase() !== typeLower) return false;
        const pb = (p.brand || '').trim().toLowerCase();
        if (selectedBrandsLower.length > 0 && !selectedBrandsLower.includes(pb)) return false;
        if (modelLower && (p.model || '').trim().toLowerCase() !== modelLower) return false;
        return true;
    });

    if (matchedProducts.length === 0) {
        if (typeof showToast === 'function') {
            showToast('По выбранным критериям товаров не найдено.', 'warning');
        } else {
            alert('По выбранным критериям товаров не найдено.');
        }
        return;
    }

    // Always reset "only discrepancies" filter when loading new items so user can see all matching rows
    if (currentActFilterOnlyDiff) {
        currentActFilterOnlyDiff = false;
        const btn = document.getElementById('btn-filter-act-diff');
        if (btn) {
            btn.style.background = '';
            btn.style.borderColor = '';
            btn.style.color = '';
            btn.textContent = 'Только расхождения';
        }
    }

    const initMode = document.querySelector('input[name="act-init-mode"]:checked')?.value || 'zero';
    const isScanMode = (initMode === 'zero');

    // Replace current act items with ONLY the selected category/model items (do not accumulate previous models)
    currentActItems = matchedProducts.map(prod => {
        const stock = parseInt(prod.quantity !== undefined ? prod.quantity : (prod.stock !== undefined ? prod.stock : 0), 10) || 0;
        const price = parseFloat(prod.price || prod.retail_price || 0) || 0;
        const cost = parseFloat(prod.cost_price || 0) || 0;

        const actual = isScanMode ? 0 : stock;
        const diff = actual - stock;
        let reason = 'Совпадает';
        if (diff < 0) reason = 'Недостача / Утеря';
        else if (diff > 0) reason = 'Излишек при приёмке';

        return {
            id: prod.id,
            product_id: prod.id,
            name: prod.name || prod.title || 'Без названия',
            barcode: prod.barcode || '',
            type: prod.type || '',
            brand: prod.brand || '',
            model: prod.model || '',
            price: price,
            cost_price: cost,
            expected_stock: stock,
            actual_stock: actual,
            scanned_count: 0,
            difference: diff,
            reason: reason
        };
    });

    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();

    const nameInput = document.getElementById('act-name-input');
    const brandsText = selectedBrands.join(', ');
    const parts = [];
    if (typeVal) parts.push(typeVal);
    if (brandsText) parts.push(brandsText);
    if (modelVal) parts.push(modelVal);
    const label = parts.join(' ');
    if (nameInput && label) {
        nameInput.value = `Сверка: ${label}`;
        currentActName = nameInput.value;
        saveActDraftToStorage();
    }

    if (shouldClose) {
        const panel = document.getElementById('act-category-selector-panel');
        if (panel) panel.style.display = 'none';
        const toggleBtn = document.getElementById('btn-toggle-act-cats');
        if (toggleBtn) {
            toggleBtn.style.background = '';
            toggleBtn.style.color = '';
        }
    }

    if (typeof showToast === 'function') {
        showToast(`✓ Загружено ${matchedProducts.length} поз. (${label})`, 'success');
    }
}

function stepActItemFact(prodId, delta) {
    const item = currentActItems.find(it => it.product_id === prodId);
    if (!item) return;

    item.actual_stock = Math.max(0, (item.actual_stock || 0) + delta);
    item.scanned_count = item.actual_stock;
    item.difference = item.actual_stock - item.expected_stock;
    if (item.difference < 0) {
        item.reason = 'Недостача / Утеря';
    } else if (item.difference > 0) {
        item.reason = 'Излишек при приёмке';
    } else {
        item.reason = 'Совпадает';
    }

    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();
}

function setActItemFact(prodId, val) {
    const item = currentActItems.find(it => it.product_id === prodId);
    if (!item) return;

    let parsed = parseInt(val, 10);
    if (isNaN(parsed) || parsed < 0) parsed = 0;

    // Safety guard against barcode typed into number input:
    // If the entered number is large (> 50) and matches ANY product's barcode or ID in the catalog:
    if (parsed > 50) {
        const catalog = getProductsCatalog();
        const isBarcodeMatch = catalog.some(p => String(p.barcode || '').trim() === String(parsed));
        if (isBarcodeMatch) {
            playReconBeep('warning');
            if (typeof showToast === 'function') {
                showToast(`⚠️ Число "${parsed}" является штрихкодом! Перенаправлено в сканирование.`, 'info');
            }
            // Revert this item's fact back to expected
            item.actual_stock = item.expected_stock;
            item.difference = 0;
            item.reason = 'Совпадает';
            renderActItemsTable();
            updateActKPIs();
            processBarcodeScan(String(parsed));
            return;
        }
    }

    item.actual_stock = parsed;
    item.scanned_count = parsed;
    item.difference = item.actual_stock - item.expected_stock;

    if (item.difference < 0) {
        item.reason = 'Недостача / Утеря';
    } else if (item.difference > 0) {
        item.reason = 'Излишек при приёмке';
    } else {
        item.reason = 'Совпадает';
    }

    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();
}

function resetAllActFactsToZero() {
    if (!currentActItems || currentActItems.length === 0) {
        if (typeof showToast === 'function') showToast('В акте нет позиций для обнуления', 'info');
        return;
    }
    currentActItems.forEach(item => {
        item.actual_stock = 0;
        item.scanned_count = 0;
        item.difference = -item.expected_stock;
        item.reason = item.expected_stock === 0 ? 'Совпадает' : 'Недостача / Утеря';
    });
    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();
    if (typeof showToast === 'function') {
        showToast('🎯 Факт всех позиций обнулен (0 шт). Сканируйте товары сканером.', 'info');
    }
}

function onActInitModeChange(mode) {
    if (mode === 'zero') {
        resetAllActFactsToZero();
    } else if (mode === 'stock') {
        resetAllActFactsToExpected();
    }
}

function resetAllActFactsToExpected() {
    if (!currentActItems || currentActItems.length === 0) {
        if (typeof showToast === 'function') showToast('В акте нет позиций для сброса', 'info');
        return;
    }
    currentActItems.forEach(item => {
        item.actual_stock = item.expected_stock;
        item.scanned_count = item.expected_stock;
        item.difference = 0;
        item.reason = 'Совпадает';
    });
    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();
    if (typeof showToast === 'function') {
        showToast('✓ Все фактические остатки приравнены к учетным (0 расхождений).', 'success');
    }
}

function setActItemReason(prodId, reason) {
    const item = currentActItems.find(it => it.product_id === prodId);
    if (!item) return;
    item.reason = reason;
    saveActDraftToStorage();
}

function removeActItem(prodId) {
    currentActItems = currentActItems.filter(it => it.product_id !== prodId);
    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();
}

function clearCurrentActItems() {
    if (currentActItems.length === 0) return;
    if (!confirm('Очистить список позиций текущего акта?')) return;
    currentActItems = [];
    currentActName = 'Ручная сверка расхождений';
    const nameInput = document.getElementById('act-name-input');
    if (nameInput) nameInput.value = '';
    saveActDraftToStorage();
    renderActItemsTable();
    updateActKPIs();
    if (typeof showToast === 'function') showToast('Список товаров акта очищен', 'info');
}

function resetCurrentAct() {
    if (!confirm('⚠️ Вы уверены, что хотите сбросить текущий акт?\n\nВсе добавленные строки будут удалены, склад в базе данных НЕ изменится.')) {
        return;
    }
    currentActItems = [];
    currentActSelectedProduct = null;
    window.currentActIsManualRecon = false;
    window.selectedActBrands = [];
    if (typeof updateActBrandButtonUI === 'function') updateActBrandButtonUI();
    currentActNumber = generateActNumberPreview();
    currentActName = 'Ручная сверка расхождений';

    const numEl = document.getElementById('act-current-number');
    if (numEl) numEl.textContent = currentActNumber;

    const nameInput = document.getElementById('act-name-input');
    if (nameInput) nameInput.value = currentActName;

    clearActDraftStorage();
    renderActItemsTable();
    updateActKPIs();
    cancelActProductSelect();

    if (typeof showToast === 'function') showToast('Акт сброшен. Можно начать новый пересчет.', 'info');
}

function filterActOnlyDiscrepancies() {
    currentActFilterOnlyDiff = !currentActFilterOnlyDiff;
    const btn = document.getElementById('btn-filter-act-diff');
    if (btn) {
        if (currentActFilterOnlyDiff) {
            btn.style.background = 'rgba(239, 68, 68, 0.2)';
            btn.style.borderColor = '#ef4444';
            btn.style.color = '#fca5a5';
            btn.textContent = '✓ Только расхождения (активно)';
        } else {
            btn.style.background = '';
            btn.style.borderColor = '';
            btn.style.color = '';
            btn.textContent = 'Только расхождения';
        }
    }
    renderActItemsTable();
}


function getActiveActFilters() {
    const modelEl = document.getElementById('act-cat-model');
    const typeEl = document.getElementById('act-cat-type');
    const selectedBrands = (window.selectedActBrands || []).map(b => b.trim().toLowerCase());

    let selModel = (modelEl?.value || '').trim();
    const selType = (typeEl?.value || '').trim();

    // Only infer model from items if the model dropdown is NOT in the DOM
    // (If dropdown exists and has value "", the user explicitly chose "All models of brand"!)
    if (!modelEl && !selModel && currentActItems && currentActItems.length > 0) {
        const modelCounts = {};
        let totalCount = 0;
        currentActItems.forEach(it => {
            if (it.isAlien) return;
            const m = (it.model || '').trim();
            if (m) {
                modelCounts[m] = (modelCounts[m] || 0) + 1;
                totalCount++;
            }
        });
        for (const m in modelCounts) {
            if (totalCount > 0 && modelCounts[m] / totalCount >= 0.85) {
                selModel = m;
                break;
            }
        }
    }

    return {
        type: selType.toLowerCase(),
        brands: selectedBrands,
        brand: selectedBrands.length === 1 ? selectedBrands[0] : selectedBrands.join(', '),
        originalBrands: (window.selectedActBrands || []),
        model: selModel.toLowerCase(),
        originalModel: selModel
    };
}

function checkIsAlienProduct(item) {
    if (!item) return { isAlien: false };
    const filters = getActiveActFilters();

    const itemModel = (item.model || '').trim().toLowerCase();
    const itemBrand = (item.brand || '').trim().toLowerCase();
    const itemType = (item.type || '').trim().toLowerCase();
    const itemName = (item.name || item.title || '').trim().toLowerCase();

    // 1. Check Model mismatch (only if a specific model was explicitly selected)
    if (filters.model) {
        if (itemModel && itemModel !== filters.model) {
            return {
                isAlien: true,
                reason: `Модель "${item.model}" вместо "${filters.originalModel}"`,
                expected: filters.originalModel,
                actual: item.model || 'не указана'
            };
        }
        if (!itemModel && !itemName.includes(filters.model)) {
            return {
                isAlien: true,
                reason: `Товар не относится к модели "${filters.originalModel}"`,
                expected: filters.originalModel,
                actual: item.name
            };
        }
    }

    // 2. Check Brand mismatch (supporting multiple selected brands!)
    if (filters.brands && filters.brands.length > 0) {
        let matchesBrand = false;
        if (itemBrand && filters.brands.includes(itemBrand)) {
            matchesBrand = true;
        } else if (!itemBrand) {
            matchesBrand = filters.brands.some(b => itemName.includes(b));
        }

        if (!matchesBrand) {
            const expectedList = (filters.originalBrands || []).join(', ');
            return {
                isAlien: true,
                reason: `Бренд "${item.brand || 'не указан'}" не входит в выбранные (${expectedList})`,
                expected: expectedList,
                actual: item.brand || item.name
            };
        }
    } else if (filters.brand) {
        if (itemBrand && itemBrand !== filters.brand) {
            return {
                isAlien: true,
                reason: `Бренд "${item.brand}" вместо "${filters.brand}"`,
                expected: filters.brand,
                actual: item.brand
            };
        }
        if (!itemBrand && !itemName.includes(filters.brand)) {
            return {
                isAlien: true,
                reason: `Товар не бренда "${filters.brand}"`,
                expected: filters.brand,
                actual: item.name
            };
        }
    }

    // 3. Check Type mismatch
    if (filters.type) {
        if (itemType && itemType !== filters.type) {
            return {
                isAlien: true,
                reason: `Тип "${item.type}" вместо "${filters.type}"`,
                expected: filters.type,
                actual: item.type
            };
        }
    }

    return { isAlien: false };
}

function flashRowRed(productId) {
    setTimeout(() => {
        const row = document.getElementById(`act-row-${productId}`);
        if (row) {
            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
            row.style.transition = 'none';
            row.style.backgroundColor = 'rgba(239, 68, 68, 0.7)';
            row.style.boxShadow = '0 0 24px rgba(239, 68, 68, 0.95)';
            setTimeout(() => {
                row.style.transition = 'all 0.8s ease';
                row.style.backgroundColor = 'rgba(239, 68, 68, 0.16)';
                row.style.boxShadow = 'none';
            }, 600);
        }
    }, 50);
}

function flashRowSuccess(productId) {
    setTimeout(() => {
        const row = document.getElementById(`act-row-${productId}`);
        if (row) {
            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
            row.style.transition = 'background-color 0.4s';
            row.style.backgroundColor = 'rgba(0, 229, 255, 0.25)';
            setTimeout(() => { row.style.backgroundColor = ''; }, 800);
        }
    }, 50);
}

if (typeof showToast !== 'function') {
    window.showToast = function(msg, type = 'info') {
        if (typeof showToastMessage === 'function') {
            showToastMessage(msg, type === 'error');
        }
    };
}

function renderActItemsTable() {
    const tbody = document.getElementById('act-items-tbody');
    if (!tbody) return;

    const displayed = currentActFilterOnlyDiff
        ? currentActItems.filter(it => it.difference !== 0)
        : currentActItems;

    if (displayed.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="10" style="text-align: center; color: var(--text-secondary); padding: 50px 0;">
                    <div style="font-size: 2rem; margin-bottom: 8px;">📝</div>
                    <div style="font-weight: 700; font-size: 1.05rem; color: #f1f5f9;">
                        ${currentActFilterOnlyDiff ? 'Нет позиций с расхождениями' : 'В акте пока нет товаров с расхождениями'}
                    </div>
                    <div style="font-size: 0.85rem; color: #94a3b8; margin-top: 4px;">
                        ${currentActFilterOnlyDiff ? 'Все позиции в акте совпадают со складом' : 'Найдите товар через строку поиска выше или загрузите модель по категориям'}
                    </div>
                </td>
            </tr>
        `;
        return;
    }

    let rowsHtml = '';
    displayed.forEach((item, idx) => {
        const diff = item.difference || 0;
        const diffSum = diff * (item.price || 0);

        let diffBadge = '';
        let diffSumText = '';
        let rowBg = 'transparent';

        const isAlien = Boolean(item.isAlien);
        let rowBorderStyle = 'border-bottom: 1px solid rgba(255,255,255,0.06);';

        if (isAlien) {
            rowBg = 'rgba(239, 68, 68, 0.16)';
            rowBorderStyle = 'border-bottom: 1px solid rgba(239, 68, 68, 0.4); border-left: 4px solid #ef4444;';
            diffBadge = `<span style="background: rgba(239, 68, 68, 0.25); color: #ff5252; border: 1px solid rgba(239, 68, 68, 0.5); padding: 2px 6px; border-radius: 4px; font-weight: 800; font-size: 0.78rem;">⚠️ +${diff} шт</span>`;
            diffSumText = `<span style="color: #ff5252; font-weight: 800; font-size: 0.82rem;">+${formatCurrency(diffSum)} сум</span>`;
        } else if (diff === 0) {
            diffBadge = '<span style="background: rgba(16, 185, 129, 0.15); color: #10b981; border: 1px solid rgba(16, 185, 129, 0.3); padding: 2px 6px; border-radius: 4px; font-weight: 700; font-size: 0.78rem;">✓ 0 шт</span>';
            diffSumText = '<span style="color: #10b981; font-weight: 700; font-size: 0.82rem;">0 сум</span>';
        } else if (diff < 0) {
            diffBadge = `<span style="background: rgba(239, 68, 68, 0.18); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.4); padding: 2px 6px; border-radius: 4px; font-weight: 800; font-size: 0.78rem;">${diff} шт</span>`;
            diffSumText = `<span style="color: #f87171; font-weight: 800; font-size: 0.82rem;">-${formatCurrency(Math.abs(diffSum))} сум</span>`;
            rowBg = 'rgba(239, 68, 68, 0.04)';
        } else {
            diffBadge = `<span style="background: rgba(251, 191, 36, 0.18); color: #fbbf24; border: 1px solid rgba(251, 191, 36, 0.4); padding: 2px 6px; border-radius: 4px; font-weight: 800; font-size: 0.78rem; display: inline-flex; align-items: center; gap: 3px;">🟡 +${diff}</span>`;
            diffSumText = `<span style="color: #fbbf24; font-weight: 800; font-size: 0.82rem;">+${formatCurrency(diffSum)} сум</span>`;
            rowBg = 'rgba(251, 191, 36, 0.04)';
        }

        const reasons = [
            'Недостача / Утеря',
            'Бой / Брак / Повреждение',
            'Пересорт',
            'Излишек при приёмке',
            'Неучтенная продажа',
            'Совпадает',
            'Другое'
        ];

        let reasonOptions = '';
        reasons.forEach(r => {
            const isSel = (item.reason === r) || (isAlien && r === 'Пересорт') || (!isAlien && diff === 0 && r === 'Совпадает');
            reasonOptions += `<option value="${escapeHtml(r)}" ${isSel ? 'selected' : ''}>${escapeHtml(r)}</option>`;
        });

        rowsHtml += `
            <tr id="act-row-${item.product_id}" style="background: ${rowBg}; ${rowBorderStyle}">
                <td style="text-align: center; color: #64748b; font-size: 0.78rem; padding: 4px 6px;">${idx + 1}</td>
                <td style="font-family: monospace; font-size: 0.8rem; color: #94a3b8; white-space: nowrap; padding: 4px 6px;">${escapeHtml(item.barcode || '—')}</td>
                <td style="padding: 4px 8px;">
                    <div style="display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap;">
                        <span style="font-weight: 700; color: #ffffff; font-size: 0.86rem;">${escapeHtml(item.name)}</span>
                        ${isAlien ? `
                            <span style="background: rgba(239, 68, 68, 0.28); color: #ff5252; border: 1px solid rgba(239, 68, 68, 0.65); padding: 1px 6px; border-radius: 4px; font-weight: 800; font-size: 0.72rem;" title="${escapeHtml(item.alienReason || 'Не соответствует текущему фильтру ревизии')}">
                                ${item.alienReason && item.alienReason.includes('Бренд')
                                    ? `⚠️ ДРУГОЙ БРЕНД (${escapeHtml(item.brand || 'без бренда')})`
                                    : (item.alienReason && item.alienReason.includes('Тип')
                                        ? `⚠️ ДРУГАЯ КАТЕГОРИЯ (${escapeHtml(item.type || 'чужая')})`
                                        : `⚠️ ДРУГАЯ МОДЕЛЬ (${escapeHtml(item.model || 'чужая')})`)}
                            </span>
                        ` : ''}
                        ${(item.brand || item.model) ? `
                            <span style="font-size: 0.72rem; color: #64748b;">
                                [${item.brand ? escapeHtml(item.brand) : ''}${item.brand && item.model ? ' ' : ''}${item.model ? escapeHtml(item.model) : ''}]
                            </span>
                        ` : ''}
                    </div>
                </td>
                <td style="text-align: right; color: #f1f5f9; font-weight: 700; font-size: 0.82rem; white-space: nowrap; padding: 4px 8px;">${formatCurrency(item.price)} сум</td>
                <td style="text-align: center; padding: 4px 6px;">
                    <span style="font-weight: 800; font-size: 0.85rem; color: #cbd5e1; background: #1e293b; padding: 2px 6px; border-radius: 4px; border: 1px solid #334155;">${item.expected_stock} шт</span>
                </td>
                <td style="text-align: center; padding: 4px 6px;">
                    <div style="display: inline-flex; align-items: center; gap: 2px; background: #0f172a; padding: 1px; border-radius: 6px; border: 1px solid ${isAlien ? '#ef4444' : '#334155'};">
                        <button type="button" onclick="stepActItemFact(${item.product_id}, -1)" style="width: 24px; height: 24px; border-radius: 4px; border: none; background: #1e293b; color: #fff; font-weight: 800; cursor: pointer; line-height: 1;">-</button>
                        <input type="number" min="0" value="${item.actual_stock}" onchange="setActItemFact(${item.product_id}, this.value)" onfocus="this.select()" style="width: 44px; height: 24px; text-align: center; background: transparent; border: none; color: #ffffff; font-weight: 800; font-size: 0.88rem; outline: none;">
                        <button type="button" onclick="stepActItemFact(${item.product_id}, 1)" style="width: 24px; height: 24px; border-radius: 4px; border: none; background: ${isAlien ? '#ef4444' : '#0284c7'}; color: #ffffff; font-weight: 800; cursor: pointer; line-height: 1;">+</button>
                    </div>
                </td>
                <td style="text-align: center; white-space: nowrap; padding: 4px 6px;">${diffBadge}</td>
                <td style="text-align: right; white-space: nowrap; padding: 4px 8px;">${diffSumText}</td>
                <td style="padding: 4px 6px;">
                    <select onchange="setActItemReason(${item.product_id}, this.value)" style="width: 100%; height: 26px; padding: 2px 6px; border-radius: 5px; background: #0f172a; border: 1px solid ${isAlien ? '#ef4444' : '#334155'}; color: ${isAlien ? '#ff5252' : '#cbd5e1'}; font-weight: ${isAlien ? '700' : 'normal'}; font-size: 0.76rem; outline: none; cursor: pointer;">
                        ${reasonOptions}
                    </select>
                </td>
                <td style="text-align: center; padding: 4px 4px;">
                    <button type="button" onclick="removeActItem(${item.product_id})" title="Удалить из акта" style="background: transparent; border: none; color: #ff5252; cursor: pointer; font-size: 1rem; padding: 2px 4px; line-height: 1;">✕</button>
                </td>
            </tr>
        `;
    });

    tbody.innerHTML = rowsHtml;
}

function toggleReconFullscreenTable() {
    const wrap = document.getElementById('recon-main-table-container');
    const btn = document.getElementById('btn-recon-expand-table');
    if (!wrap) return;
    wrap.classList.toggle('fullscreen-mode');
    if (wrap.classList.contains('fullscreen-mode')) {
        if (btn) {
            btn.innerHTML = '✕ Свернуть';
            btn.style.color = '#ff5252';
            btn.style.borderColor = 'rgba(255,82,82,0.4)';
        }
    } else {
        if (btn) {
            btn.innerHTML = '⛶ На весь экран';
            btn.style.color = '#00e5ff';
            btn.style.borderColor = 'rgba(0,229,255,0.3)';
        }
    }
}

function updateActKPIs() {
    const totalCount = currentActItems.length;
    let shortageQty = 0;
    let shortageSum = 0;
    let surplusQty = 0;
    let surplusSum = 0;
    let mismatchesCount = 0;

    currentActItems.forEach(it => {
        const diff = it.difference || 0;
        const price = it.price || 0;
        if (diff < 0) {
            shortageQty += Math.abs(diff);
            shortageSum += Math.abs(diff) * price;
            mismatchesCount++;
        } else if (diff > 0) {
            surplusQty += diff;
            surplusSum += diff * price;
            mismatchesCount++;
        }
    });

    const netBalance = surplusSum - shortageSum;

    const elTotal = document.getElementById('act-kpi-total-items');
    const elMis = document.getElementById('act-kpi-mismatches-count');
    const elShortSum = document.getElementById('act-kpi-shortage-sum');
    const elShortQty = document.getElementById('act-kpi-shortage-qty');
    const elSurpSum = document.getElementById('act-kpi-surplus-sum');
    const elSurpQty = document.getElementById('act-kpi-surplus-qty');
    const elBalSum = document.getElementById('act-kpi-balance-sum');
    const elBalDesc = document.getElementById('act-kpi-balance-desc');
    const elBadge = document.getElementById('act-table-badge-count');

    if (elTotal) elTotal.textContent = totalCount;
    if (elMis) elMis.textContent = `${mismatchesCount} с расхождениями`;
    if (elShortSum) elShortSum.textContent = `-${formatCurrency(shortageSum)} сум`;
    if (elShortQty) elShortQty.textContent = `${shortageQty} шт.`;
    if (elSurpSum) elSurpSum.textContent = `+${formatCurrency(surplusSum)} сум`;
    if (elSurpQty) elSurpQty.textContent = `+${surplusQty} шт.`;

    if (elBalSum) {
        if (netBalance === 0) {
            elBalSum.textContent = '0 сум';
            elBalSum.style.color = '#10b981';
        } else if (netBalance < 0) {
            elBalSum.textContent = `-${formatCurrency(Math.abs(netBalance))} сум`;
            elBalSum.style.color = '#ef4444';
        } else {
            elBalSum.textContent = `+${formatCurrency(netBalance)} сум`;
            elBalSum.style.color = '#38bdf8';
        }
    }

    if (elBalDesc) {
        elBalDesc.textContent = netBalance < 0 ? 'Чистый убыток ревизии' : (netBalance > 0 ? 'Чистый излишек ревизии' : 'Идеальный баланс');
    }

    if (elBadge) {
        elBadge.textContent = `${totalCount} поз.`;
    }
}

function saveCurrentActToArchive() {
    if (currentActItems.length === 0) {
        alert('В акте нет товаров! Добавьте товары через строку поиска или категорию перед сохранением.');
        return;
    }

    const nameInput = document.getElementById('act-name-input');
    const actName = (nameInput ? nameInput.value : '').trim() || currentActName || 'Ручная сверка расхождений';

    const payload = {
        act_name: actName,
        status: 'pending',
        notes: `Ручная запись расхождений (${currentActItems.length} поз.)`,
        items: currentActItems
    };

    fetch('/api/audit/acts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
    .then(r => r.json())
    .then(res => {
        if (res.success) {
            clearActDraftStorage();
            if (typeof showToast === 'function') {
                showToast(`💾 Акт ${res.act_number} успешно сохранен в архив!`, 'success');
            } else {
                alert(`Акт ${res.act_number} успешно сохранен в архив!`);
            }

            currentActItems = [];
            currentActName = 'Ручная сверка расхождений';
            const savedNameInp = document.getElementById('act-name-input');
            if (savedNameInp) savedNameInp.value = '';
            currentActNumber = generateActNumberPreview();
            const savedNumEl = document.getElementById('act-current-number');
            if (savedNumEl) savedNumEl.textContent = currentActNumber;
            renderActItemsTable();
            updateActKPIs();

            switchAuditSubtab('archive');
            if (typeof loadAuditActs === 'function') loadAuditActs();
        } else {
            alert('Ошибка сохранения акта: ' + (res.error || res.message || 'Неизвестная ошибка'));
        }
    })
    .catch(err => {
        alert('Сетевая ошибка при сохранении акта: ' + err.message);
    });
}

async function applyCurrentActToWarehouse() {
    if (currentActItems.length === 0) {
        alert('В акте нет товаров! Добавьте товары с расхождениями перед применением.');
        return;
    }

    let shortageSum = 0;
    let surplusSum = 0;
    let diffCount = 0;

    currentActItems.forEach(it => {
        const diff = it.difference || 0;
        const price = it.price || 0;
        if (diff < 0) {
            shortageSum += Math.abs(diff) * price;
            diffCount++;
        } else if (diff > 0) {
            surplusSum += diff * price;
            diffCount++;
        }
    });

    const confirmMsg =
        `⚡ ПРИМЕНЕНИЕ АКТА РЕВИЗИИ К БАЗЕ СКЛАДА\n\n` +
        `• Всего позиций в акте: ${currentActItems.length} шт.\n` +
        `• Позиций с расхождениями: ${diffCount} шт.\n` +
        `• Сумма недостач: -${formatCurrency(shortageSum)} сум\n` +
        `• Сумма излишков: +${formatCurrency(surplusSum)} сум\n\n` +
        `Остатки склада в базе данных PostgreSQL будут выровнены по факту из этого акта.\n` +
        `Акт будет зафиксирован в архиве со статусом «Внесен в склад».\n\n` +
        `Вы уверены, что хотите применить ревизию?`;

    if (!confirm(confirmMsg)) return;

    const password = await requestOwnerPassword(
        "Применение ревизии к складу",
        `Внимание! Для применения изменений к складу требуется подтверждение.\n\nВведите PIN-код владельца:`
    );
    if (!password) {
        if (password !== null) {
            alert("PIN-код не введен. Изменение склада отменено.");
        }
        return;
    }

    const btn = document.getElementById('btn-apply-act-to-warehouse');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span>⏳ Применяем к базе данных...</span>';
    }

    const nameInput = document.getElementById('act-name-input');
    const actName = (nameInput ? nameInput.value : '').trim() || currentActName || 'Ручная сверка расхождений';

    const payload = {
        act_name: actName,
        status: 'applied',
        notes: `Проведена ручная ревизия (${currentActItems.length} поз., ${diffCount} расхождений)`,
        items: currentActItems,
        password: password.trim()
    };

    fetch('/api/audit/acts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
    .then(r => r.json())
    .then(res => {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `
                <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
                <span>⚡ Применить к базе данных склада</span>
            `;
        }

        if (res.success) {
            clearActDraftStorage();
            alert(`✅ Ревизия успешно проведена!\n\nАкт ${res.act_number} зафиксирован в архиве, остатки на складе обновлены.`);

            currentActItems = [];
            currentActNumber = generateActNumberPreview();
            renderActItemsTable();
            updateActKPIs();

            if (typeof loadProducts === 'function') loadProducts();
            switchAuditSubtab('archive');
            if (typeof loadAuditActs === 'function') loadAuditActs();
        } else {
            alert('Ошибка применения к базе: ' + (res.error || res.message || 'Неизвестная ошибка'));
        }
    })
    .catch(err => {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<span>⚡ Применить к базе данных склада</span>';
        }
        alert('Сетевая ошибка при обновлении базы склада: ' + err.message);
    });
}

function openCurrentActViewModal() {
    if (!currentActItems || currentActItems.length === 0) {
        showToastMessage("В текущем акте нет товаров для печати");
        alert("В текущем акте пока нет позиций. Загрузите товары или проведите сверку перед печатью.");
        return;
    }

    const modal = document.getElementById("modal-audit-act-view");
    if (!modal) {
        alert("Диалоговое окно печати акта недоступно.");
        return;
    }

    const nameInput = document.getElementById('act-name-input');
    const actName = (nameInput ? nameInput.value : '').trim() || currentActName || 'Ручная сверка расхождений';
    const dateStr = getTodayActDateStr();

    let shortageQty = 0;
    let shortageSum = 0;
    let surplusQty = 0;
    let surplusSum = 0;

    const mappedItems = currentActItems.map(it => {
        const diff = it.difference !== undefined ? it.difference : ((it.actual_stock || 0) - (it.expected_stock || 0));
        const price = it.price || it.retail_price || 0;
        const diffSum = diff * price;

        if (diff < 0) {
            shortageQty += Math.abs(diff);
            shortageSum += Math.abs(diff) * price;
        } else if (diff > 0) {
            surplusQty += diff;
            surplusSum += diff * price;
        }

        return {
            product_id: it.id || it.product_id,
            product_name: it.name || it.product_name,
            name: it.name || it.product_name,
            barcode: it.barcode || '—',
            expected_stock: it.expected_stock || 0,
            actual_stock: it.actual_stock || 0,
            difference: diff,
            retail_price: price,
            price: price,
            diff_sum: diffSum,
            type: it.type || '',
            category: it.type || it.category || '',
            reason: it.reason || ''
        };
    });

    const balance = surplusSum - shortageSum;
    const actNum = currentActNumber || ('АКТ-' + dateStr.replace(/\D/g, '').substring(0, 8));

    const isManualRecon = Boolean(
        window.currentActIsManualRecon ||
        (actName && actName.toLowerCase().includes('ручная сверка расхождений'))
    );

    const actObj = {
        id: 'current',
        act_number: actNum,
        created_at: dateStr,
        created_by: 'Владелец',
        target_group: actName,
        status: 'current',
        shortage_qty: shortageQty,
        shortage_sum: shortageSum,
        surplus_qty: surplusQty,
        surplus_sum: surplusSum,
        is_manual_recon: isManualRecon,
        show_diff_values: false,
        notes: `Текущая сверка остатков: ${actName}`
    };

    currentViewingAct = { act: actObj, items: mappedItems };

    // 1. Title & Status Badge
    const titleEl = document.getElementById("modal-act-title");
    if (titleEl) titleEl.textContent = `Акт сверки ${actNum}`;

    const statusBadge = document.getElementById("modal-act-status-badge");
    if (statusBadge) {
        if (surplusQty > 0 && shortageQty > 0) {
            statusBadge.textContent = "🟡 🔴 Расхождения (Излишек и недостача)";
            statusBadge.style.background = "rgba(251, 191, 36, 0.18)";
            statusBadge.style.color = "#fbbf24";
            statusBadge.style.border = "1px solid rgba(251, 191, 36, 0.45)";
        } else if (surplusQty > 0) {
            statusBadge.textContent = "🟡 Излишек склада";
            statusBadge.style.background = "rgba(251, 191, 36, 0.18)";
            statusBadge.style.color = "#fbbf24";
            statusBadge.style.border = "1px solid rgba(251, 191, 36, 0.45)";
        } else if (shortageQty > 0) {
            statusBadge.textContent = "🔴 Недостача склада";
            statusBadge.style.background = "rgba(239, 68, 68, 0.18)";
            statusBadge.style.color = "#ff5252";
            statusBadge.style.border = "1px solid rgba(239, 68, 68, 0.4)";
        } else {
            statusBadge.textContent = "✓ ОК (Остатки сходятся)";
            statusBadge.style.background = "rgba(0, 230, 118, 0.15)";
            statusBadge.style.color = "#00e676";
            statusBadge.style.border = "1px solid rgba(0, 230, 118, 0.35)";
        }
    }

    // 2. Metadata
    const metaEl = document.getElementById("modal-act-meta");
    if (metaEl) {
        metaEl.textContent = `Дата: ${dateStr} | Составил: Владелец | Цель: ${actName} | Позиций в акте: ${mappedItems.length}`;
    }

    // 3. Financial Chips
    const shortageVal = document.getElementById("modal-act-shortage-val");
    const surplusVal = document.getElementById("modal-act-surplus-val");
    const balanceVal = document.getElementById("modal-act-balance-val");

    if (shortageVal) shortageVal.textContent = `-${shortageQty} шт / -${formatCurrency(shortageSum)} сум`;
    if (surplusVal) surplusVal.textContent = `+${surplusQty} шт / +${formatCurrency(surplusSum)} сум`;
    if (balanceVal) {
        const sign = balance > 0 ? '+' : '';
        balanceVal.textContent = `${sign}${formatCurrency(balance)} сум`;
        balanceVal.style.color = balance < 0 ? '#ff5252' : balance > 0 ? '#00e676' : '#00e5ff';
    }

    // 4. Items Table
    const tbody = document.getElementById("modal-act-items-tbody");
    if (tbody) {
        tbody.innerHTML = mappedItems.map((it, idx) => {
            const diff = it.difference;
            let diffBadge = '';
            if (diff > 0) {
                diffBadge = `<span style="color: #fbbf24; font-weight: bold; background: rgba(251, 191, 36, 0.15); border: 1px solid rgba(251, 191, 36, 0.35); padding: 3px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;">🟡 +${diff} (Излишек)</span>`;
            } else if (diff < 0) {
                diffBadge = `<span style="color: #ff5252; font-weight: bold; background: rgba(255, 82, 82, 0.12); border: 1px solid rgba(255, 82, 82, 0.35); padding: 3px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;">🔴 ${diff} (Недостача)</span>`;
            } else {
                diffBadge = `<span style="color: #94a3b8; font-size: 0.8rem;">0 (Совпадает)</span>`;
            }

            const diffSum = it.diff_sum;
            const diffSumFormatted = (diffSum > 0 ? '+' : '') + formatCurrency(diffSum) + ' сум';
            const diffSumColor = diff < 0 ? '#ff5252' : diff > 0 ? '#00e676' : '#94a3b8';

            return `
                <tr>
                    <td style="text-align: center; color: var(--text-secondary); font-size: 0.8rem;">${idx + 1}</td>
                    <td><span style="font-weight: 600; color: #fff;">${escapeHtml(it.product_name)}</span></td>
                    <td style="font-family: monospace; color: var(--text-secondary); font-size: 0.82rem;">${escapeHtml(it.barcode || '—')}</td>
                    <td style="text-align: center; font-weight: 600; color: #cbd5e1;">${it.expected_stock}</td>
                    <td style="text-align: center; font-weight: 700; color: #00e5ff;">${it.actual_stock}</td>
                    <td style="text-align: center;">${diffBadge}</td>
                    <td style="text-align: right; color: #fff;">${formatCurrency(it.retail_price || 0)} сум</td>
                    <td style="text-align: right; font-weight: 700; color: ${diffSumColor};">${diffSumFormatted}</td>
                </tr>
            `;
        }).join('');
    }

    // 5. Notes & Footer Controls
    const notesBox = document.getElementById("modal-act-notes-box");
    if (notesBox) notesBox.style.display = "none";

    const btnApply = document.getElementById("btn-modal-act-apply");
    const btnReject = document.getElementById("btn-modal-act-reject");
    if (btnApply) btnApply.style.display = "none";
    if (btnReject) btnReject.style.display = "none";

    modal.style.display = "flex";
}

function printCurrentAct() {
    openCurrentActViewModal();
}

function processBarcodeScan(rawQuery) {
    const query = (rawQuery || '').trim().toLowerCase();
    if (!query) return;

    const catalog = getProductsCatalog();
    const cleanDigits = query.replace(/\D/g, '');

    // 1. Priority #1: Check if an item in currentActItems matches by BARCODE
    let existing = currentActItems.find(it => {
        const raw = (it.barcode || '').toLowerCase();
        const parts = raw.split(',').map(s => s.trim());
        if (parts.includes(query)) return true;
        if (cleanDigits && parts.some(p => p.replace(/\D/g, '') === cleanDigits)) return true;
        return false;
    });

    let item = null;

    if (existing) {
        item = existing;
    } else {
        // 2. Priority #2: Instant lookup via productsBarcodeMap or catalog
        if (typeof productsBarcodeMap !== 'undefined' && productsBarcodeMap.has(query)) {
            item = productsBarcodeMap.get(query);
        } else if (cleanDigits && typeof productsBarcodeMap !== 'undefined' && productsBarcodeMap.has(cleanDigits)) {
            item = productsBarcodeMap.get(cleanDigits);
        } else {
            item = catalog.find(p => {
                const parts = (p.barcode || '').toLowerCase().split(',').map(s => s.trim());
                if (parts.includes(query)) return true;
                if (cleanDigits && parts.some(b => b.replace(/\D/g, '') === cleanDigits)) return true;
                return false;
            });
        }

        // 3. Priority #3: Substring name search
        if (!item) {
            item = catalog.find(p => (p.name || p.title || '').toLowerCase().includes(query));
        }

        if (item) {
            existing = currentActItems.find(it => {
                if (it.product_id === item.id) return true;
                const itParts = (it.barcode || '').toLowerCase().split(',').map(s => s.trim());
                const itemParts = (item.barcode || '').toLowerCase().split(',').map(s => s.trim());
                return itParts.some(b => b && itemParts.includes(b));
            });
        }
    }

    if (!item) {
        playReconBeep('warning');
        if (typeof showToast === 'function') {
            showToast(`❌ Товар со штрихкодом "${rawQuery}" не найден в базе склада.`, 'error');
        } else {
            alert(`Товар со штрихкодом "${rawQuery}" не найден в базе склада.`);
        }
        return;
    }
    // Detect if product belongs to another model / alien to current selection
    const alienCheck = (existing && existing.isAlien)
        ? { isAlien: true, reason: existing.alienReason || 'Другая модель' }
        : checkIsAlienProduct(item);

    if (existing) {
        if (alienCheck.isAlien) {
            existing.isAlien = true;
            existing.alienReason = alienCheck.reason;
        }

        if (!existing.scanned_count || existing.scanned_count === 0) {
            existing.scanned_count = 1;
            existing.actual_stock = 1;
        } else {
            existing.scanned_count++;
            existing.actual_stock = existing.scanned_count;
        }
        existing.difference = existing.actual_stock - existing.expected_stock;
        if (existing.isAlien) {
            existing.reason = 'Пересорт';
        } else if (existing.difference < 0) {
            existing.reason = 'Недостача / Утеря';
        } else if (existing.difference > 0) {
            existing.reason = 'Излишек при приёмке';
        } else {
            existing.reason = 'Совпадает';
        }

        saveActDraftToStorage();
        renderActItemsTable();
        updateActKPIs();

        if (existing.isAlien) {
            playReconBeep('alien');
            if (typeof showToastMessage === 'function') {
                showToastMessage(`⚠️ ВНИМАНИЕ! Отсканирован товар вне выборки: "${existing.name}" (${existing.alienReason || "Пересорт"})!`, true);
            }
            flashRowRed(existing.product_id);
        } else {
            playReconBeep('success');
            if (typeof showToastMessage === 'function') {
                if (existing.difference === 0) {
                    showToastMessage(`✓ Совпало: ${existing.name} (Факт: ${existing.actual_stock} из ${existing.expected_stock} шт)`);
                } else if (existing.difference < 0) {
                    showToastMessage(`✓ +1 шт: ${existing.name} (Факт: ${existing.actual_stock} из ${existing.expected_stock} шт, не хватает ${Math.abs(existing.difference)})`);
                } else {
                    showToastMessage(`⚠️ Излишек: ${existing.name} (Факт: ${existing.actual_stock} из ${existing.expected_stock} шт, +${existing.difference} лишних)`);
                }
            }
            flashRowSuccess(existing.product_id);
        }
    } else {
        // Automatically add scanned product directly into current act table!
        const stock = parseInt(item.stock !== undefined ? item.stock : (item.quantity !== undefined ? item.quantity : 0), 10) || 0;
        const price = parseFloat(item.price || item.retail_price || 0) || 0;
        const cost = parseFloat(item.cost_price || 0) || 0;

        const diff = 1 - stock;
        let reason = 'Совпадает';
        if (alienCheck.isAlien) {
            reason = 'Пересорт';
        } else if (diff < 0) {
            reason = 'Недостача / Утеря';
        } else if (diff > 0) {
            reason = 'Излишек при приёмке';
        }

        const newActItem = {
            id: item.id,
            product_id: item.id,
            name: item.name || item.title || 'Без названия',
            barcode: item.barcode || '',
            type: item.type || '',
            brand: item.brand || '',
            model: item.model || '',
            price: price,
            cost_price: cost,
            expected_stock: stock,
            actual_stock: 1,
            scanned_count: 1,
            difference: diff,
            reason: reason,
            isAlien: Boolean(alienCheck.isAlien),
            alienReason: alienCheck.reason || ''
        };

        currentActItems.push(newActItem);

        saveActDraftToStorage();
        renderActItemsTable();
        updateActKPIs();

        if (alienCheck.isAlien) {
            playReconBeep('alien');
            if (typeof showToastMessage === 'function') {
                showToastMessage(`⚠️ ВНИМАНИЕ! Отсканирован товар вне выборки: "${item.name}" (${alienCheck.reason || "Пересорт"})!`, true);
            }
            flashRowRed(item.id);
        } else {
            playReconBeep('success');
            if (typeof showToastMessage === 'function') {
                if (diff === 0) {
                    showToastMessage(`✓ Добавлен и совпал: ${item.name} (Факт: 1 из 1 шт)`);
                } else if (diff < 0) {
                    showToastMessage(`✓ Добавлен: ${item.name} (Факт: 1 из ${stock} шт, не хватает ${Math.abs(diff)})`);
                } else {
                    showToastMessage(`⚠️ Добавлен излишек: ${item.name} (Факт: 1 из ${stock} шт, +${diff} лишних)`);
                }
            }
            flashRowSuccess(item.id);
        }
    }
}

// Global stubs for backward compatibility
function setReconLevel() {}
function filterReconByZone() {}
function toggleReconBlindMode() {}
function printBlindChecklist() { printCurrentAct(); }
function exportAuditToCSV() {}
function setAuditStatusFilter() {}
function handleScanManualSubmit() {
    const inp = document.getElementById('act-quick-search-input');
    if (!inp) return;
    const query = (inp.value || '').trim();
    if (!query) return;
    processBarcodeScan(query);
    inp.value = '';
}
function handleResetAuditSession() { resetCurrentAct(); }
function saveReconDraft() { saveCurrentActToArchive(); }
function printReconCurrentAct() { printCurrentAct(); }
function applyReconToWarehouse() { applyCurrentActToWarehouse(); }

function switchAuditSubtab(subtab) {

    const btnSession = document.getElementById("btn-subtab-audit-session");

    const btnArchive = document.getElementById("btn-subtab-audit-archive");

    const viewSession = document.getElementById("audit-subtab-session");

    const viewArchive = document.getElementById("audit-subtab-archive");



    if (subtab === 'archive') {

        if (btnArchive) {

            btnArchive.style.background = "rgba(0, 229, 255, 0.15)";

            btnArchive.style.color = "#00e5ff";

            btnArchive.style.borderColor = "rgba(0, 229, 255, 0.35)";

        }

        if (btnSession) {

            btnSession.style.background = "rgba(255, 255, 255, 0.05)";

            btnSession.style.color = "#cbd5e1";

            btnSession.style.borderColor = "rgba(255, 255, 255, 0.12)";

        }

        if (viewSession) viewSession.style.display = "none";

        if (viewArchive) {

            viewArchive.style.display = "flex";

            loadAuditActs();

        }

    } else {

        if (btnSession) {

            btnSession.style.background = "rgba(0, 229, 255, 0.15)";

            btnSession.style.color = "#00e5ff";

            btnSession.style.borderColor = "rgba(0, 229, 255, 0.35)";

        }

        if (btnArchive) {

            btnArchive.style.background = "rgba(255, 255, 255, 0.05)";

            btnArchive.style.color = "#cbd5e1";

            btnArchive.style.borderColor = "rgba(255, 255, 255, 0.12)";

        }

        if (viewSession) viewSession.style.display = "block";

        if (viewArchive) viewArchive.style.display = "none";

    }

}



var auditActsCache = [];
var auditRevisionsCache = [];
var auditGroupingEnabled = true;
var expandedAuditGroups = new Set();
var auditGroupsInitialized = false;

function getActDateKey(act) {
    if (!act) return 'other';
    if (act.created_at) {
        const d = String(act.created_at).trim().split(' ')[0];
        if (d && d.length === 10) return d;
    }
    if (act.act_number) {
        const m = String(act.act_number).match(/АКТ-(\d{4})(\d{2})(\d{2})/);
        if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    }
    return 'other';
}

function formatAuditDateRu(dStr) {
    if (!dStr || dStr === 'other') return 'Без даты';
    const parts = dStr.split('-');
    if (parts.length === 3) {
        return `${parts[2]}.${parts[1]}.${parts[0]}`;
    }
    return dStr;
}

function pluralizeAuditActs(n) {
    const rem10 = n % 10;
    const rem100 = n % 100;
    if (rem100 >= 11 && rem100 <= 19) return 'актов';
    if (rem10 === 1) return 'акт';
    if (rem10 >= 2 && rem10 <= 4) return 'акта';
    return 'актов';
}

function loadAuditActs() {
    const tbody = document.getElementById("audit-acts-tbody");
    if (tbody) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-secondary); padding: 40px;">Загрузка архива актов...</td></tr>';
    }

    fetch('/api/audit/acts')
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                auditActsCache = data.acts || [];
                auditRevisionsCache = data.revisions || [];
                const stats = data.stats || {};

                // Update KPI Cards (resilient to both IDs)
                const statTotal = document.getElementById("audit-stat-total-acts");
                const statPending = document.getElementById("audit-stat-pending-acts");
                const statShortage = document.getElementById("audit-stat-shortage-sum") || document.getElementById("audit-stat-archive-shortage");
                const statSurplus = document.getElementById("audit-stat-surplus-sum") || document.getElementById("audit-stat-archive-surplus");
                const badgePending = document.getElementById("badge-audit-acts-pending");

                if (statTotal) statTotal.textContent = stats.total_acts || 0;
                if (statPending) statPending.textContent = stats.pending_count || 0;
                if (statShortage) statShortage.textContent = `-${formatCurrency(stats.total_shortage_sum || 0)} сум`;
                if (statSurplus) statSurplus.textContent = `+${formatCurrency(stats.total_surplus_sum || 0)} сум`;

                if (badgePending) {
                    if (stats.pending_count > 0) {
                        badgePending.textContent = stats.pending_count;
                        badgePending.style.display = "inline-block";
                    } else {
                        badgePending.style.display = "none";
                    }
                }

                filterAuditActs();
            } else {
                if (tbody) {
                    tbody.innerHTML = `<tr><td colspan="9" style="text-align: center; color: #ff5252; padding: 30px;">Ошибка загрузки актов: ${escapeHtml(data.message || '')}</td></tr>`;
                }
            }
        })
        .catch(err => {
            console.error("Error loading audit acts:", err);
            if (tbody) {
                tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: #ff5252; padding: 30px;">Сетевая ошибка при загрузке архива актов</td></tr>';
            }
        });
}

function toggleAuditGroupingMode() {
    auditGroupingEnabled = !auditGroupingEnabled;
    const btn = document.getElementById('btn-toggle-audit-grouping');
    const btnExpand = document.getElementById('btn-expand-all-groups');
    if (btn) {
        if (auditGroupingEnabled) {
            btn.innerHTML = '📁 По ревизиям';
            btn.style.background = 'rgba(56, 189, 248, 0.15)';
            btn.style.border = '1px solid rgba(56, 189, 248, 0.35)';
            btn.style.color = '#38bdf8';
        } else {
            btn.innerHTML = '📄 Сплошной список';
            btn.style.background = 'rgba(255, 255, 255, 0.05)';
            btn.style.border = '1px solid rgba(255, 255, 255, 0.15)';
            btn.style.color = '#cbd5e1';
        }
    }
    if (btnExpand) {
        btnExpand.style.display = auditGroupingEnabled ? 'inline-flex' : 'none';
    }
    filterAuditActs();
}

function toggleAuditRevGroup(revKey) {
    const keyStr = String(revKey);
    if (expandedAuditGroups.has(keyStr)) {
        expandedAuditGroups.delete(keyStr);
    } else {
        expandedAuditGroups.add(keyStr);
    }
    const isNowExpanded = expandedAuditGroups.has(keyStr);
    const rows = document.querySelectorAll(`.rev-group-row-${keyStr}`);
    rows.forEach(r => {
        r.style.display = isNowExpanded ? '' : 'none';
    });
    const chevron = document.getElementById(`rev-chevron-${keyStr}`);
    if (chevron) {
        chevron.textContent = isNowExpanded ? '▼' : '▶';
    }
    updateExpandAllButtonText();
}

function toggleAllAuditGroups() {
    const allHeaders = document.querySelectorAll('.audit-rev-header-row');
    const allGroupKeys = [];
    allHeaders.forEach(h => {
        const key = h.getAttribute('data-group-key');
        if (key) allGroupKeys.push(key);
    });
    if (allGroupKeys.length === 0) return;

    const allExpanded = allGroupKeys.every(k => expandedAuditGroups.has(k));
    if (allExpanded) {
        expandedAuditGroups.clear();
    } else {
        allGroupKeys.forEach(k => expandedAuditGroups.add(k));
    }

    allGroupKeys.forEach(k => {
        const isExp = expandedAuditGroups.has(k);
        const rows = document.querySelectorAll(`.rev-group-row-${k}`);
        rows.forEach(r => { r.style.display = isExp ? '' : 'none'; });
        const chevron = document.getElementById(`rev-chevron-${k}`);
        if (chevron) chevron.textContent = isExp ? '▼' : '▶';
    });

    updateExpandAllButtonText();
}

function updateExpandAllButtonText() {
    const btn = document.getElementById('btn-expand-all-groups');
    if (!btn) return;
    const allHeaders = document.querySelectorAll('.audit-rev-header-row');
    const allGroupKeys = [];
    allHeaders.forEach(h => {
        const key = h.getAttribute('data-group-key');
        if (key) allGroupKeys.push(key);
    });
    if (allGroupKeys.length === 0) {
        btn.innerHTML = '<span>▼ Развернуть все</span>';
        return;
    }
    const allExpanded = allGroupKeys.every(k => expandedAuditGroups.has(k));
    btn.innerHTML = allExpanded ? '<span>▲ Свернуть все</span>' : '<span>▼ Развернуть все</span>';
}

function startNewAuditRevision() {
    let nextNum = 2;
    if (auditRevisionsCache && auditRevisionsCache.length > 0) {
        const maxNum = Math.max(...auditRevisionsCache.map(r => r.revision_number || r.id || 1));
        nextNum = maxNum + 1;
    }
    const activeEmptyRev = (auditRevisionsCache || []).find(r =>
        r.status === 'active' && !(auditActsCache || []).some(a => String(a.revision_id || 1) === String(r.id))
    );
    if (activeEmptyRev) {
        const confirmExtra = confirm(`Ревизия «${activeEmptyRev.title || ('Ревизия №' + activeEmptyRev.id)}» уже активна и пока не содержит актов.\n\nЗакрыть её и открыть «Ревизия №${nextNum}»?`);
        if (!confirmExtra) return;
    }
    const revName = prompt(`Завершить текущую ревизию и открыть новую?\n\nВведите название новой ревизии:`, `Ревизия №${nextNum}`);
    if (revName === null) return;

    const trimmed = revName.trim() || `Ревизия №${nextNum}`;
    fetch('/api/audit/revisions/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: trimmed })
    })
    .then(res => res.json())
    .then(data => {
        if (data.success) {
            showToastMessage(data.message || "Новая ревизия успешно начата!");
            expandedAuditGroups.clear();
            if (data.id != null) {
                expandedAuditGroups.add(String(data.id));
            }
            auditGroupsInitialized = true;
            loadAuditActs();
        } else {
            alert("Ошибка при создании ревизии: " + data.message);
        }
    })
    .catch(err => alert("Сетевая ошибка: " + err.message));
}

function updateCloseActiveRevisionButton() {
    const btn = document.getElementById('btn-close-active-rev');
    if (!btn) return;
    const activeRev = (auditRevisionsCache || []).find(r => r && r.status === 'active');
    if (activeRev) {
        const savedName = localStorage.getItem('audit_rev_name_' + String(activeRev.id));
        const label = savedName || activeRev.title || (`Ревизия №${activeRev.revision_number || activeRev.id}`);
        btn.style.display = 'inline-flex';
        btn.title = `Завершить «${label}» без открытия новой`;
        btn.innerHTML = `🔒 Завершить ${escapeHtml(label)}`;
    } else {
        btn.style.display = 'none';
    }
}

function closeActiveAuditRevision() {
    const activeRev = (auditRevisionsCache || []).find(r => r && r.status === 'active');
    if (!activeRev) {
        alert("Сейчас нет активной ревизии.");
        return;
    }
    closeAuditRevision(String(activeRev.id));
}

function closeAuditRevision(revKey) {
    const keyStr = String(revKey);
    const revIdNum = parseInt(keyStr, 10);
    if (isNaN(revIdNum) || revIdNum <= 0) return;

    const revObj = (auditRevisionsCache || []).find(r => String(r.id) === keyStr) || {};
    const savedName = localStorage.getItem('audit_rev_name_' + keyStr);
    const title = savedName || revObj.title || (`Ревизия №${revObj.revision_number || keyStr}`);
    const actsCount = (auditActsCache || []).filter(a => String(a.revision_id || 1) === keyStr).length;

    if (!confirm(`Завершить «${title}» (${actsCount} актов)?\n\nРевизия перейдёт в статус «🔒 Завершена». Новую ревизию можно будет открыть позже кнопкой «➕ Новая ревизия».`)) {
        return;
    }

    fetch(`/api/audit/revisions/${revIdNum}/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
    })
    .then(res => res.json())
    .then(data => {
        if (data.success) {
            showToastMessage(data.message || `Ревизия «${title}» завершена!`);
            loadAuditActs();
        } else {
            alert("Ошибка при завершении ревизии: " + (data.message || "Неизвестная ошибка"));
        }
    })
    .catch(err => alert("Сетевая ошибка: " + err.message));
}

function renameAuditRevGroup(revKey, currentTitle) {
    const keyStr = String(revKey);
    const saved = localStorage.getItem('audit_rev_name_' + keyStr) || '';
    const newName = prompt("Введите название для этой ревизии (например: Ревизия 1 или Сверка ноября):", saved || currentTitle);
    if (newName !== null) {
        const trimmed = newName.trim();
        if (trimmed) {
            localStorage.setItem('audit_rev_name_' + keyStr, trimmed);
            const revIdNum = parseInt(keyStr);
            if (!isNaN(revIdNum) && revIdNum > 0) {
                fetch(`/api/audit/revisions/${revIdNum}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ title: trimmed })
                }).catch(() => {});
            }
        } else {
            localStorage.removeItem('audit_rev_name_' + keyStr);
        }
        filterAuditActs();
    }
}

function printRevisionGroupSummary(revKey) {
    if (!auditActsCache || auditActsCache.length === 0) return;

    const keyStr = String(revKey);
    const groupActs = auditActsCache.filter(a => String(a.revision_id || 1) === keyStr);
    if (groupActs.length === 0) {
        alert("В выбранной ревизии нет актов.");
        return;
    }

    // Sort acts descending by id
    groupActs.sort((a, b) => (b.id || 0) - (a.id || 0));

    let totalItems = 0;
    let totalShortQty = 0;
    let totalShortSum = 0;
    let totalSurQty = 0;
    let totalSurSum = 0;
    let diffActsCount = 0;

    groupActs.forEach(a => {
        totalItems += parseInt(a.total_items_checked || a.mismatches_count || 0) || 0;
        const sq = parseFloat(a.shortage_qty || 0);
        const ss = parseFloat(a.shortage_sum || 0);
        const uq = parseFloat(a.surplus_qty || 0);
        const us = parseFloat(a.surplus_sum || 0);
        totalShortQty += sq;
        totalShortSum += ss;
        totalSurQty += uq;
        totalSurSum += us;
        if (sq > 0 || uq > 0 || a.status === 'diff') diffActsCount++;
    });

    const dates = groupActs.map(a => getActDateKey(a)).filter(d => d && d !== 'other').sort();
    const minDate = dates[0];
    const maxDate = dates[dates.length - 1];
    let dateSpan = '';
    if (minDate && maxDate) {
        dateSpan = (minDate === maxDate) ? formatAuditDateRu(minDate) : `${formatAuditDateRu(minDate)} — ${formatAuditDateRu(maxDate)}`;
    }

    const revObj = (auditRevisionsCache || []).find(r => String(r.id) === keyStr) || {};
    const savedName = localStorage.getItem('audit_rev_name_' + keyStr);
    const baseTitle = revObj.title || `Ревизия №${revObj.revision_number || keyStr}`;
    const revTitle = savedName || baseTitle;
    const netSum = totalSurSum - totalShortSum;

    const rowsHtml = groupActs.map((a, idx) => {
        const sq = parseFloat(a.shortage_qty || 0);
        const ss = parseFloat(a.shortage_sum || 0);
        const uq = parseFloat(a.surplus_qty || 0);
        const us = parseFloat(a.surplus_sum || 0);
        const statusText = (sq > 0 || uq > 0 || a.status === 'diff') ? '⚠️ Расхождения' : '✓ Без расхождений';
        const shortageCell = sq > 0 ? `-${sq} шт (-${formatCurrency(ss)} сум)` : '0';
        const surplusCell = uq > 0 ? `+${uq} шт (+${formatCurrency(us)} сум)` : '0';

        return `
            <tr>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; text-align: center; font-size: 12px;">${idx + 1}</td>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; font-weight: bold; font-family: monospace; font-size: 12px;">${escapeHtml(a.act_number || '')}</td>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; font-size: 12px;">${escapeHtml(a.created_at || '')}</td>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; font-size: 12px;">${escapeHtml(a.target_group || 'Сверка')}</td>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; text-align: center; font-size: 12px; font-weight: 600;">${a.total_items_checked || a.mismatches_count || 0}</td>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; text-align: right; font-size: 12px; color: ${sq > 0 ? '#dc2626' : '#334155'}; font-weight: ${sq > 0 ? 'bold' : 'normal'};">${shortageCell}</td>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; text-align: right; font-size: 12px; color: ${uq > 0 ? '#16a34a' : '#334155'}; font-weight: ${uq > 0 ? 'bold' : 'normal'};">${surplusCell}</td>
                <td style="border: 1px solid #cbd5e1; padding: 6px 8px; text-align: center; font-size: 12px;">${statusText}</td>
            </tr>
        `;
    }).join('');

    const printHtml = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <title>Сводный отчет: ${escapeHtml(revTitle)}</title>
            <style>
                body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; color: #0f172a; line-height: 1.4; }
                h1 { margin: 0 0 6px 0; font-size: 22px; color: #0f172a; }
                .subtitle { color: #64748b; margin-bottom: 20px; font-size: 13px; }
                .summary-cards { display: flex; gap: 12px; margin-bottom: 24px; flex-wrap: wrap; }
                .card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 14px; min-width: 140px; background: #f8fafc; }
                .card-title { font-size: 11px; text-transform: uppercase; color: #64748b; margin-bottom: 4px; font-weight: 700; }
                .card-value { font-size: 16px; font-weight: 800; color: #0f172a; }
                table { width: 100%; border-collapse: collapse; margin-top: 10px; }
                th { background: #f1f5f9; border: 1px solid #cbd5e1; padding: 8px; font-size: 12px; text-align: left; font-weight: 700; color: #334155; }
                @media print {
                    body { padding: 0; }
                    .no-print { display: none; }
                }
            </style>
        </head>
        <body>
            <div style="display: flex; justify-content: space-between; align-items: flex-start;">
                <div>
                    <h1>📁 ${escapeHtml(revTitle)}</h1>
                    <div class="subtitle">Сводная ведомость актов инвентаризации • Период ревизии: ${dateSpan || 'Все даты'} • Всего актов: ${groupActs.length}</div>
                </div>
                <button class="no-print" onclick="window.print()" style="padding: 8px 16px; font-size: 14px; font-weight: bold; cursor: pointer; border-radius: 6px; background: #0284c7; color: white; border: none;">Печать</button>
            </div>
            
            <div class="summary-cards">
                <div class="card">
                    <div class="card-title">Всего актов</div>
                    <div class="card-value">${groupActs.length}</div>
                </div>
                <div class="card">
                    <div class="card-title">Проверено товаров</div>
                    <div class="card-value">${totalItems} шт</div>
                </div>
                <div class="card">
                    <div class="card-title">Актов с расхожд.</div>
                    <div class="card-value" style="color: ${diffActsCount > 0 ? '#dc2626' : '#16a34a'};">${diffActsCount}</div>
                </div>
                <div class="card">
                    <div class="card-title">Недостача всего</div>
                    <div class="card-value" style="color: #dc2626;">-${totalShortQty} шт (-${formatCurrency(totalShortSum)} сум)</div>
                </div>
                <div class="card">
                    <div class="card-title">Излишек всего</div>
                    <div class="card-value" style="color: #16a34a;">+${totalSurQty} шт (+${formatCurrency(totalSurSum)} сум)</div>
                </div>
                <div class="card">
                    <div class="card-title">Итоговый баланс</div>
                    <div class="card-value" style="color: ${netSum >= 0 ? '#16a34a' : '#dc2626'};">${netSum >= 0 ? '+' : ''}${formatCurrency(netSum)} сум</div>
                </div>
            </div>
            
            <table>
                <thead>
                    <tr>
                        <th style="width: 35px; text-align: center;">№</th>
                        <th style="width: 145px;">№ Акта</th>
                        <th style="width: 130px;">Время</th>
                        <th>Группа / Зона сверки</th>
                        <th style="width: 75px; text-align: center;">Товаров</th>
                        <th style="width: 140px; text-align: right;">Недостача</th>
                        <th style="width: 140px; text-align: right;">Излишек</th>
                        <th style="width: 110px; text-align: center;">Статус</th>
                    </tr>
                </thead>
                <tbody>
                    ${rowsHtml}
                </tbody>
            </table>
            
            <div style="margin-top: 40px; display: flex; justify-content: space-between; font-size: 12px; color: #64748b;">
                <div>Ответственный за ревизию: ____________________</div>
                <div>Подпись владельца: ____________________</div>
                <div>Дата печати: ${new Date().toLocaleString('ru-RU')}</div>
            </div>
        </body>
        </html>
    `;

    const printWindow = window.open('', '_blank');
    if (printWindow) {
        printWindow.document.write(printHtml);
        printWindow.document.close();
        printWindow.focus();
        setTimeout(() => { printWindow.print(); }, 500);
    }
}

function renderSingleAuditActRow(act, isGrouped, revKey, isExpanded) {
    const shortage = parseFloat(act.shortage_qty || 0);
    const surplus = parseFloat(act.surplus_qty || 0);
    const hasDiff = (shortage > 0 || surplus > 0 || act.status === 'diff');

    let statusBadge = '';
    let rowBg = 'transparent';

    if (surplus > 0 && shortage > 0) {
        statusBadge = `<span style="background: rgba(251, 191, 36, 0.18); color: #fbbf24; border: 1px solid rgba(251, 191, 36, 0.45); padding: 4px 12px; border-radius: 6px; font-weight: 800; font-size: 0.82rem; display: inline-flex; align-items: center; justify-content: center; gap: 5px;" title="Выявлены излишек и недостача">🟡 🔴 ???</span>`;
        rowBg = 'rgba(251, 191, 36, 0.04)';
    } else if (surplus > 0) {
        statusBadge = `<span style="background: rgba(251, 191, 36, 0.18); color: #fbbf24; border: 1px solid rgba(251, 191, 36, 0.45); padding: 4px 14px; border-radius: 6px; font-weight: 800; font-size: 0.82rem; display: inline-flex; align-items: center; justify-content: center; gap: 6px;" title="Выявлен излишек по складу">🟡 ???</span>`;
        rowBg = 'rgba(251, 191, 36, 0.04)';
    } else if (shortage > 0 || act.status === 'diff') {
        statusBadge = `<span style="background: rgba(239, 68, 68, 0.18); color: #ff5252; border: 1px solid rgba(239, 68, 68, 0.4); padding: 4px 14px; border-radius: 6px; font-weight: 800; font-size: 0.82rem; display: inline-flex; align-items: center; justify-content: center; gap: 6px;" title="Выявлена недостача по складу">🔴 ???</span>`;
        rowBg = 'rgba(239, 68, 68, 0.03)';
    } else {
        statusBadge = `<span style="background: rgba(0, 230, 118, 0.15); color: #00e676; border: 1px solid rgba(0, 230, 118, 0.35); padding: 4px 14px; border-radius: 6px; font-weight: 800; font-size: 0.82rem; display: inline-flex; align-items: center; justify-content: center; gap: 6px;">✓ ОК</span>`;
    }

    const shortageText = act.shortage_qty > 0 
        ? `<span style="color: #ff5252; font-weight: 700;">-${act.shortage_qty} шт<br><span style="font-size: 0.75rem; font-weight: normal; opacity: 0.85;">-${formatCurrency(act.shortage_sum)} сум</span></span>`
        : '<span style="color: var(--text-secondary);">0</span>';

    const surplusText = act.surplus_qty > 0 
        ? `<span style="color: #00e676; font-weight: 700;">+${act.surplus_qty} шт<br><span style="font-size: 0.75rem; font-weight: normal; opacity: 0.85;">+${formatCurrency(act.surplus_sum)} сум</span></span>`
        : '<span style="color: var(--text-secondary);">0</span>';

    const groupClass = isGrouped ? `rev-group-row rev-group-row-${revKey}` : '';
    const displayStyle = isGrouped ? (isExpanded ? '' : 'display: none;') : '';
    const indentStyle = isGrouped ? 'padding-left: 20px;' : '';

    return `
        <tr class="${groupClass}" style="${displayStyle} background: ${hasDiff ? 'rgba(239, 68, 68, 0.03)' : 'transparent'};">
            <td style="${indentStyle}">
                <span style="font-family: monospace; font-weight: 700; color: #00e5ff; background: rgba(0, 229, 255, 0.1); padding: 3px 8px; border-radius: 4px; font-size: 0.85rem;">
                    ${escapeHtml(act.act_number)}
                </span>
            </td>
            <td style="color: #cbd5e1; font-size: 0.82rem;">${escapeHtml(act.created_at || '—')}</td>
            <td>
                <div style="font-weight: 600; color: #fff;">${escapeHtml(act.created_by || 'Владелец')}</div>
                ${act.shift_id ? `<span style="font-size: 0.72rem; color: var(--text-secondary);">Смена #${act.shift_id}</span>` : ''}
            </td>
            <td>
                <span style="color: #fff; font-size: 0.85rem;">${escapeHtml(act.target_group || 'Сверка склада')}</span>
            </td>
            <td style="text-align: center; font-weight: 600; color: #cbd5e1;">${act.total_items_checked || act.mismatches_count || 0}</td>
            <td style="text-align: right;">${shortageText}</td>
            <td style="text-align: right;">${surplusText}</td>
            <td style="text-align: center;">${statusBadge}</td>
            <td style="text-align: center;">
                <div style="display: flex; gap: 6px; justify-content: center; align-items: center; flex-wrap: wrap;">
                    <button type="button" class="btn btn-secondary" onclick="viewAuditAct(${act.id})" title="Просмотр деталей" style="padding: 5px 10px; font-size: 0.78rem; border-radius: 6px; cursor: pointer; display: flex; align-items: center; gap: 4px;">
                        👁️
                    </button>
                    <button type="button" class="btn btn-secondary" onclick="printAuditAct(${act.id})" title="Печать акта" style="padding: 5px 10px; font-size: 0.78rem; border-radius: 6px; cursor: pointer; display: flex; align-items: center; gap: 4px;">
                        🖨️
                    </button>
                    <button type="button" class="action-icon-btn btn-delete-prd" onclick="event.stopPropagation(); deleteAuditAct(${act.id})" title="Удалить акт" style="padding: 5px 8px; font-size: 0.75rem; border-radius: 6px; background: rgba(255, 61, 0, 0.1); color: #ff5252; border: 1px solid rgba(255, 61, 0, 0.25); cursor: pointer;">
                        🗑️
                    </button>
                </div>
            </td>
        </tr>
    `;
}

function filterAuditActs() {
    updateCloseActiveRevisionButton();
    const tbody = document.getElementById("audit-acts-tbody");
    if (!tbody) return;

    const query = (document.getElementById("audit-acts-search-input")?.value || "").trim().toLowerCase();
    const statusFilter = document.getElementById("audit-acts-status-filter")?.value || "all";

    const filtered = (auditActsCache || []).filter(act => {
        const shortage = parseFloat(act.shortage_qty || 0);
        const surplus = parseFloat(act.surplus_qty || 0);

        let matchesStatus = true;
        if (statusFilter === 'ok') {
            matchesStatus = (shortage === 0 && surplus === 0 && act.status !== 'diff');
        } else if (statusFilter === 'surplus') {
            matchesStatus = (surplus > 0);
        } else if (statusFilter === 'shortage') {
            matchesStatus = (shortage > 0);
        } else if (statusFilter === 'diff') {
            matchesStatus = (shortage > 0 || surplus > 0 || act.status === 'diff');
        } else if (statusFilter !== 'all') {
            matchesStatus = act.status === statusFilter;
        }

        if (!matchesStatus) return false;

        if (!query) return true;
        const num = (act.act_number || '').toLowerCase();
        const date = (act.created_at || '').toLowerCase();
        const by = (act.created_by || '').toLowerCase();
        const group = (act.target_group || '').toLowerCase();

        return num.includes(query) || date.includes(query) || by.includes(query) || group.includes(query);
    });

    const hasFilters = Boolean(query) || statusFilter !== 'all';

    if (filtered.length === 0 && (!auditGroupingEnabled || hasFilters || !auditRevisionsCache || auditRevisionsCache.length === 0)) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-secondary); padding: 40px;">В архиве нет актов, соответствующих выбранным критериям.</td></tr>';
        return;
    }

    // FLAT MODE (Grouping disabled)
    if (!auditGroupingEnabled) {
        tbody.innerHTML = filtered.map(act => renderSingleAuditActRow(act, false)).join('');
        return;
    }

    // GROUPED MODE: Grouped by Revision (revision_id)
    const revGroupsMap = {};
    if (!hasFilters && Array.isArray(auditRevisionsCache)) {
        auditRevisionsCache.forEach(rev => {
            if (rev && rev.id != null) {
                revGroupsMap[String(rev.id)] = [];
            }
        });
    }
    filtered.forEach(act => {
        const revKey = String(act.revision_id || 1);
        if (!revGroupsMap[revKey]) {
            revGroupsMap[revKey] = [];
        }
        revGroupsMap[revKey].push(act);
    });

    // Sort revisions in descending order (highest revision_id first)
    const sortedRevKeys = Object.keys(revGroupsMap).sort((a, b) => parseInt(b) - parseInt(a));

    // Default expansion: expand the first (newest) revision on initial load
    if (!auditGroupsInitialized) {
        if (sortedRevKeys.length > 0) {
            expandedAuditGroups.add(sortedRevKeys[0]);
        }
        auditGroupsInitialized = true;
    }
    if (query || statusFilter !== 'all') {
        sortedRevKeys.forEach(k => expandedAuditGroups.add(k));
    }

    // Build HTML with revision group headers and nested acts
    let html = '';
    sortedRevKeys.forEach(revKey => {
        const groupActs = revGroupsMap[revKey];
        const isExpanded = expandedAuditGroups.has(revKey);

        let totalItems = 0;
        let totalShortQty = 0;
        let totalShortSum = 0;
        let totalSurQty = 0;
        let totalSurSum = 0;

        groupActs.forEach(a => {
            totalItems += parseInt(a.total_items_checked || a.mismatches_count || 0) || 0;
            totalShortQty += parseFloat(a.shortage_qty || 0);
            totalShortSum += parseFloat(a.shortage_sum || 0);
            totalSurQty += parseFloat(a.surplus_qty || 0);
            totalSurSum += parseFloat(a.surplus_sum || 0);
        });

        const revObj = (auditRevisionsCache || []).find(r => String(r.id) === revKey) || {};

        // Compute date span from acts in this revision (or fallback to revision created_at)
        const dates = groupActs.map(a => getActDateKey(a)).filter(d => d && d !== 'other').sort();
        const minDate = dates[0];
        const maxDate = dates[dates.length - 1];
        let dateSpan = '';
        if (minDate && maxDate) {
            dateSpan = (minDate === maxDate) ? formatAuditDateRu(minDate) : `${formatAuditDateRu(minDate)} — ${formatAuditDateRu(maxDate)}`;
        } else if (revObj.created_at) {
            const rawDate = String(revObj.created_at).trim().split(/[T ]/)[0];
            if (rawDate && rawDate.length === 10) {
                dateSpan = `от ${formatAuditDateRu(rawDate)}`;
            }
        }

        const savedCustomName = localStorage.getItem('audit_rev_name_' + revKey);
        const baseTitle = revObj.title || `Ревизия №${revObj.revision_number || revKey}`;
        const revTitle = savedCustomName || baseTitle;
        const displayTitle = dateSpan ? `${revTitle} (${dateSpan})` : revTitle;
        const revStatusBadge = revObj.status === 'active'
            ? `<span style="background: rgba(0, 230, 118, 0.14); color: #00e676; border: 1px solid rgba(0, 230, 118, 0.35); padding: 2px 8px; border-radius: 999px; font-size: 0.72rem; font-weight: 700;">🟢 Активная</span>`
            : `<span style="background: rgba(148, 163, 184, 0.12); color: #94a3b8; border: 1px solid rgba(148, 163, 184, 0.25); padding: 2px 8px; border-radius: 999px; font-size: 0.72rem; font-weight: 600;">🔒 Завершена</span>`;

        // Discrepancy badge for revision header
        let diffBadge = '';
        if (groupActs.length === 0) {
            diffBadge = `
                <span style="background: rgba(56, 189, 248, 0.12); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.28); padding: 3px 8px; border-radius: 6px; font-size: 0.78rem; font-weight: 700;">
                    ⏳ Ожидает актов
                </span>
            `;
        } else if (totalShortQty > 0 && totalSurQty > 0) {
            diffBadge = `
                <span style="background: rgba(251, 191, 36, 0.15); color: #fbbf24; border: 1px solid rgba(251, 191, 36, 0.35); padding: 3px 8px; border-radius: 6px; font-size: 0.78rem; font-weight: 700;">
                    -${totalShortQty} шт / +${totalSurQty} шт
                </span>
            `;
        } else if (totalShortQty > 0) {
            diffBadge = `
                <span style="background: rgba(239, 68, 68, 0.15); color: #ff5252; border: 1px solid rgba(239, 68, 68, 0.35); padding: 3px 8px; border-radius: 6px; font-size: 0.78rem; font-weight: 700;">
                    -${totalShortQty} шт (-${formatCurrency(totalShortSum)} сум)
                </span>
            `;
        } else if (totalSurQty > 0) {
            diffBadge = `
                <span style="background: rgba(0, 230, 118, 0.15); color: #00e676; border: 1px solid rgba(0, 230, 118, 0.35); padding: 3px 8px; border-radius: 6px; font-size: 0.78rem; font-weight: 700;">
                    +${totalSurQty} шт (+${formatCurrency(totalSurSum)} сум)
                </span>
            `;
        } else {
            diffBadge = `
                <span style="background: rgba(0, 230, 118, 0.1); color: #00e676; border: 1px solid rgba(0, 230, 118, 0.25); padding: 3px 8px; border-radius: 6px; font-size: 0.78rem; font-weight: 700;">
                    ✓ Без расхождений
                </span>
            `;
        }

        // Group Header Row
        html += `
            <tr class="audit-rev-header-row" data-group-key="${revKey}" onclick="toggleAuditRevGroup('${revKey}')" style="cursor: pointer; background: linear-gradient(90deg, #1e293b 0%, #0f172a 100%); border-top: 2px solid #38bdf8; border-bottom: 1px solid #334155; user-select: none;">
                <td colspan="9" style="padding: 10px 14px;">
                    <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;">
                        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                            <span id="rev-chevron-${revKey}" style="display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; background: rgba(56, 189, 248, 0.18); color: #38bdf8; font-weight: bold; font-size: 0.8rem;">
                                ${isExpanded ? '▼' : '▶'}
                            </span>
                            <span style="font-size: 0.95rem; font-weight: 700; color: #fff; letter-spacing: 0.2px;">
                                📁 ${escapeHtml(displayTitle)}
                            </span>
                            ${revStatusBadge}
                            <button type="button" class="btn btn-secondary" onclick="event.stopPropagation(); renameAuditRevGroup('${revKey}', '${escapeHtml(savedCustomName || baseTitle)}')" title="Переименовать ревизию" style="padding: 2px 7px; font-size: 0.72rem; border-radius: 5px; cursor: pointer; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.15); color: #94a3b8;">
                                ✏️
                            </button>
                            <span style="background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); padding: 2px 9px; border-radius: 10px; font-size: 0.78rem; font-weight: 700;">
                                ${groupActs.length} ${pluralizeAuditActs(groupActs.length)}
                            </span>
                            <span style="background: rgba(148, 163, 184, 0.12); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.25); padding: 2px 9px; border-radius: 10px; font-size: 0.78rem; font-weight: 600;">
                                🔍 ${totalItems} тов.
                            </span>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                            ${diffBadge}
                            ${revObj.status === 'active' ? `<button type="button" class="btn btn-secondary" onclick="event.stopPropagation(); closeAuditRevision('${revKey}')" title="Завершить эту ревизию без открытия новой" style="padding: 4px 10px; font-size: 0.78rem; font-weight: 700; border-radius: 6px; background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.4); color: #ff6b6b; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;">🔒 Завершить</button>` : ''}
                            <button type="button" class="btn btn-secondary" onclick="event.stopPropagation(); printRevisionGroupSummary('${revKey}')" title="Распечатать сводный отчет по этой ревизии" style="padding: 4px 10px; font-size: 0.78rem; font-weight: 600; border-radius: 6px; background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.35); color: #38bdf8; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;">
                                🖨️ Сводка
                            </button>
                        </div>
                    </div>
                </td>
            </tr>
        `;

        if (groupActs.length === 0) {
            html += `
                <tr class="rev-group-row rev-group-row-${revKey}" style="${isExpanded ? '' : 'display: none;'}; background: rgba(15, 23, 42, 0.45);">
                    <td colspan="9" style="padding: 16px 20px; text-align: center; color: #94a3b8; font-size: 0.85rem;">
                        📋 В «${escapeHtml(revTitle)}» пока нет актов. Перейдите в <strong style="color: #38bdf8;">«🔍 Текущая сверка»</strong> и проведите первую сверку — акт автоматически сохранится сюда.
                    </td>
                </tr>
            `;
        } else {
            // Nested rows for each individual act, with clean day divider subheaders
            let lastDateKey = null;
            groupActs.forEach(act => {
                const dKey = getActDateKey(act);
                if (dKey !== lastDateKey) {
                    lastDateKey = dKey;
                    const dayCount = groupActs.filter(a => getActDateKey(a) === dKey).length;
                    html += `
                        <tr class="rev-group-row rev-group-row-${revKey} rev-day-divider" style="${isExpanded ? '' : 'display: none;'}; background: rgba(30, 41, 59, 0.55); border-top: 1px dashed #334155; user-select: none;">
                            <td colspan="9" style="padding: 6px 18px; color: #94a3b8; font-size: 0.76rem; font-weight: 700; letter-spacing: 0.3px;">
                                📅 Сессия сверки: ${formatAuditDateRu(dKey)} (${dayCount} ${pluralizeAuditActs(dayCount)})
                            </td>
                        </tr>
                    `;
                }
                html += renderSingleAuditActRow(act, true, revKey, isExpanded);
            });
        }
    });

    tbody.innerHTML = html;
    updateExpandAllButtonText();
}

function viewAuditAct(actId) {

    const modal = document.getElementById("modal-audit-act-view");

    if (!modal) return;



    fetch(`/api/audit/acts/${actId}`)

        .then(res => res.json())

        .then(data => {

            if (!data.success) {

                alert("Ошибка: " + data.message);

                return;

            }



            const act = data.act;

            const items = data.items || [];

            currentViewingAct = { act, items };



            // Title & Status

            document.getElementById("modal-act-title").textContent = `Акт инвентаризации ${act.act_number}`;

            const statusBadge = document.getElementById("modal-act-status-badge");

            if (statusBadge) {

                const mShortage = parseFloat(act.shortage_qty || 0);
                const mSurplus = parseFloat(act.surplus_qty || 0);

                if (mSurplus > 0 && mShortage > 0) {
                    statusBadge.textContent = "🟡 🔴 ??? (Излишек и недостача)";
                    statusBadge.style.background = "rgba(251, 191, 36, 0.18)";
                    statusBadge.style.color = "#fbbf24";
                    statusBadge.style.border = "1px solid rgba(251, 191, 36, 0.45)";
                } else if (mSurplus > 0) {
                    statusBadge.textContent = "🟡 ??? (Излишек)";
                    statusBadge.style.background = "rgba(251, 191, 36, 0.18)";
                    statusBadge.style.color = "#fbbf24";
                    statusBadge.style.border = "1px solid rgba(251, 191, 36, 0.45)";
                } else if (mShortage > 0 || act.status === 'diff') {
                    statusBadge.textContent = "🔴 ??? (Недостача)";
                    statusBadge.style.background = "rgba(239, 68, 68, 0.18)";
                    statusBadge.style.color = "#ff5252";
                    statusBadge.style.border = "1px solid rgba(239, 68, 68, 0.4)";
                } else {
                    statusBadge.textContent = "✓ ОК (Расхождений нет)";
                    statusBadge.style.background = "rgba(0, 230, 118, 0.15)";
                    statusBadge.style.color = "#00e676";
                    statusBadge.style.border = "1px solid rgba(0, 230, 118, 0.35)";
                }

            }



            // Metadata

            const metaEl = document.getElementById("modal-act-meta");

            if (metaEl) {

                let metaText = `Дата: ${act.created_at} | Составил: ${act.created_by || 'Владелец'}`;

                if (act.shift_id) metaText += ` (Смена #${act.shift_id})`;

                metaText += ` | Группа: ${act.target_group || 'Сверка склада'}`;

                if (act.applied_at) metaText += ` | Внесено: ${act.applied_at} (${act.applied_by || ''})`;

                metaEl.textContent = metaText;

            }



            // Financial Chips

            const shortageVal = document.getElementById("modal-act-shortage-val");

            const surplusVal = document.getElementById("modal-act-surplus-val");

            const balanceVal = document.getElementById("modal-act-balance-val");



            if (shortageVal) shortageVal.textContent = `-${act.shortage_qty || 0} шт / -${formatCurrency(act.shortage_sum || 0)} сум`;

            if (surplusVal) surplusVal.textContent = `+${act.surplus_qty || 0} шт / +${formatCurrency(act.surplus_sum || 0)} сум`;



            const balance = (act.surplus_sum || 0) - (act.shortage_sum || 0);

            if (balanceVal) {

                const sign = balance > 0 ? '+' : '';

                balanceVal.textContent = `${sign}${formatCurrency(balance)} сум`;

                balanceVal.style.color = balance < 0 ? '#ff5252' : balance > 0 ? '#00e676' : '#00e5ff';

            }



            // Items Table

            const tbody = document.getElementById("modal-act-items-tbody");

            if (tbody) {

                if (items.length === 0) {

                    tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: var(--text-secondary); padding: 25px;">В акте нет расхождений (все остатки совпали).</td></tr>';

                } else {

                    tbody.innerHTML = items.map((it, idx) => {

                        const diff = it.difference;

                        let diffBadge = '';

                        if (diff > 0) {

                            diffBadge = `<span style="color: #fbbf24; font-weight: bold; background: rgba(251, 191, 36, 0.15); border: 1px solid rgba(251, 191, 36, 0.35); padding: 3px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;">🟡 +${diff} (Излишек)</span>`;

                        } else {

                            diffBadge = `<span style="color: #ff5252; font-weight: bold; background: rgba(255, 82, 82, 0.12); border: 1px solid rgba(255, 82, 82, 0.35); padding: 3px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;">🔴 ${diff} (Недостача)</span>`;

                        }

                        const diffSum = diff * (it.retail_price || 0);

                        const diffSumFormatted = (diffSum > 0 ? '+' : '') + formatCurrency(diffSum) + ' сум';

                        const diffSumColor = diff < 0 ? '#ff5252' : '#00e676';



                        return `

                            <tr>

                                <td style="text-align: center; color: var(--text-secondary); font-size: 0.8rem;">${idx + 1}</td>

                                <td><span style="font-weight: 600; color: #fff;">${escapeHtml(it.product_name)}</span></td>

                                <td style="font-family: monospace; color: var(--text-secondary); font-size: 0.82rem;">${escapeHtml(it.barcode || '—')}</td>

                                <td style="text-align: center; font-weight: 600; color: #cbd5e1;">${it.expected_stock}</td>

                                <td style="text-align: center; font-weight: 700; color: #00e5ff;">${it.actual_stock}</td>

                                <td style="text-align: center;">${diffBadge}</td>

                                <td style="text-align: right; color: #fff;">${formatCurrency(it.retail_price || 0)} сум</td>

                                <td style="text-align: right; font-weight: 700; color: ${diffSumColor};">${diffSumFormatted}</td>

                            </tr>

                        `;

                    }).join('');

                }

            }



            // Notes

            const notesBox = document.getElementById("modal-act-notes-box");

            const notesText = document.getElementById("modal-act-notes-text");

            if (notesBox && notesText) {

                if (act.notes && act.notes.trim()) {

                    notesText.textContent = act.notes;

                    notesBox.style.display = "block";

                } else {

                    notesBox.style.display = "none";

                }

            }



            // Buttons visibility

            const btnApply = document.getElementById("btn-modal-act-apply");

            const btnReject = document.getElementById("btn-modal-act-reject");

            if (btnApply) btnApply.style.display = act.status === 'pending' ? 'flex' : 'none';

            if (btnReject) btnReject.style.display = act.status === 'pending' ? 'block' : 'none';



            modal.style.display = "flex";

        })

        .catch(err => {

            console.error("Error viewing audit act:", err);

            alert("Не удалось загрузить данные акта.");

        });

}



function closeAuditActViewModal() {

    const modal = document.getElementById("modal-audit-act-view");

    if (modal) modal.style.display = "none";

    currentViewingAct = null;

}



async function applyCurrentAuditAct() {

    if (!currentViewingAct || !currentViewingAct.act) return;

    const actId = currentViewingAct.act.id;

    await applyAuditActDirect(actId);

}



async function applyAuditActDirect(actId) {

    const act = (auditActsCache || []).find(a => a.id === actId) || (currentViewingAct?.act?.id === actId ? currentViewingAct.act : null);

    const actNum = act ? act.act_number : `#${actId}`;



    const confirmMsg = `Вы действительно хотите применить Акт ${actNum} и обновить остатки на складе?\n\nВсе фактические остатки из этого акта будут сразу внесены в базу данных склада.`;

    if (!confirm(confirmMsg)) return;



    const password = await requestOwnerPassword(

        "Внесение остатков по Акту ревизии",

        `Для применения Акта ${actNum} введите пароль владельца:`

    );

    if (password === null) return;



    fetch(`/api/audit/acts/${actId}/apply`, {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ password: (password || '').trim() })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            playSuccessBeep();

            showToastMessage(data.message || `Акт ${actNum} успешно внесен в склад!`);

            closeAuditActViewModal();

            loadAuditActs();

            loadProducts();

            if (typeof loadDiscrepancies === 'function') loadDiscrepancies();

        } else {

            playErrorBuzz();

            alert("Ошибка применения акта: " + (data.message || "Неизвестная ошибка"));

        }

    })

    .catch(err => {

        playErrorBuzz();

        alert("Сетевая ошибка: " + err.message);

    });

}



async function rejectCurrentAuditAct() {

    if (!currentViewingAct || !currentViewingAct.act) return;

    const actId = currentViewingAct.act.id;

    const actNum = currentViewingAct.act.act_number;



    if (!confirm(`Отклонить Акт ${actNum}?\n\nОстатки на складе изменены не будут. Статус акта станет «Отклонен».`)) {

        return;

    }



    const password = await requestOwnerPassword("Отклонение акта", "Введите пароль владельца:");

    if (password === null) return;



    fetch(`/api/audit/acts/${actId}/reject`, {

        method: 'POST',

        headers: { 'Content-Type': 'application/json' },

        body: JSON.stringify({ password: (password || '').trim() })

    })

    .then(res => res.json())

    .then(data => {

        if (data.success) {

            showToastMessage(data.message || `Акт ${actNum} отклонен.`);

            closeAuditActViewModal();

            loadAuditActs();

        } else {

            alert("Ошибка: " + data.message);

        }

    })

    .catch(err => alert("Сетевая ошибка: " + err.message));

}



let pendingDeleteActId = null;

function deleteAuditAct(actId) {
    const act = (auditActsCache || []).find(a => a.id === actId);
    if (!act) {
        alert("Акт не найден в архиве");
        return;
    }

    pendingDeleteActId = actId;
    const modal = document.getElementById("modal-audit-act-delete-confirm");
    if (!modal) {
        if (!confirm(`Удалить Акт ${act.act_number || '#' + actId} из архива?`)) return;
        executeDeleteAuditAct(true);
        return;
    }

    const numEl = document.getElementById("del-act-number");
    if (numEl) numEl.textContent = act.act_number || `#${actId}`;

    const badgeEl = document.getElementById("del-act-status-badge");
    if (badgeEl) {
        const dShortage = parseFloat(act.shortage_qty || 0);
        const dSurplus = parseFloat(act.surplus_qty || 0);
        if (dSurplus > 0 && dShortage > 0) {
            badgeEl.textContent = '🟡 🔴 ??? (Излишек и недостача)';
            badgeEl.style.background = 'rgba(251, 191, 36, 0.18)';
            badgeEl.style.color = '#fbbf24';
            badgeEl.style.border = '1px solid rgba(251, 191, 36, 0.45)';
        } else if (dSurplus > 0) {
            badgeEl.textContent = '🟡 ??? (Излишек)';
            badgeEl.style.background = 'rgba(251, 191, 36, 0.18)';
            badgeEl.style.color = '#fbbf24';
            badgeEl.style.border = '1px solid rgba(251, 191, 36, 0.45)';
        } else if (dShortage > 0 || act.status === 'diff') {
            badgeEl.textContent = '🔴 ??? (Недостача)';
            badgeEl.style.background = 'rgba(239, 68, 68, 0.18)';
            badgeEl.style.color = '#ff5252';
            badgeEl.style.border = '1px solid rgba(239, 68, 68, 0.4)';
        } else {
            badgeEl.textContent = '✓ ОК (Без расхождений)';
            badgeEl.style.background = 'rgba(0, 230, 118, 0.15)';
            badgeEl.style.color = '#00e676';
            badgeEl.style.border = '1px solid rgba(0, 230, 118, 0.35)';
        }
    }

    const sumEl = document.getElementById("del-act-summary");
    if (sumEl) {
        const createdDate = escapeHtml(act.created_at || '—');
        const createdBy = escapeHtml(act.created_by || 'Владелец');
        const checkedCount = act.total_items_checked || 0;
        const shortQ = act.shortage_qty || 0;
        const surpQ = act.surplus_qty || 0;
        sumEl.innerHTML = `
            <div>Дата создания: <b>${createdDate}</b> | Автор: <b>${createdBy}</b></div>
            <div style="margin-top: 5px;">Проверено: <b>${checkedCount} поз.</b> | Недостача: <b style="color: #ff5252;">-${shortQ} шт</b> | Излишек: <b style="color: #00e676;">+${surpQ} шт</b></div>
        `;
    }

    const appliedWarn = document.getElementById("del-act-applied-warning");
    const appliedBtns = document.getElementById("del-act-applied-btns");
    const pendingInfo = document.getElementById("del-act-pending-info");
    const pendingBtns = document.getElementById("del-act-pending-btns");

    if (act.status === 'applied') {
        if (appliedWarn) appliedWarn.style.display = 'block';
        if (appliedBtns) appliedBtns.style.display = 'flex';
        if (pendingInfo) pendingInfo.style.display = 'none';
        if (pendingBtns) pendingBtns.style.display = 'none';
    } else {
        if (appliedWarn) appliedWarn.style.display = 'none';
        if (appliedBtns) appliedBtns.style.display = 'none';
        if (pendingInfo) pendingInfo.style.display = 'block';
        if (pendingBtns) pendingBtns.style.display = 'block';
    }

    modal.style.display = 'flex'; modal.classList.add('active');
}

function closeDeleteAuditActModal() {
    pendingDeleteActId = null;
    const modal = document.getElementById("modal-audit-act-delete-confirm");
    if (modal) { modal.style.display = 'none'; modal.classList.remove('active'); }
}

function executeDeleteAuditAct(rollbackStock) {
    if (!pendingDeleteActId) return;
    const actId = pendingDeleteActId;

    fetch(`/api/audit/acts/${actId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rollback_stock: !!rollbackStock })
    })
    .then(res => res.json())
    .then(data => {
        closeDeleteAuditActModal();
        if (data.success) {
            showToastMessage(data.message || "Акт удален из архива.");
            loadAuditActs();
            if (rollbackStock && typeof loadProducts === 'function') {
                loadProducts();
            }
        } else {
            alert("Ошибка при удалении: " + (data.message || "Неизвестная ошибка"));
        }
    })
    .catch(err => {
        closeDeleteAuditActModal();
        alert("Сетевая ошибка: " + err.message);
    });
}

function printCurrentAuditAct() {
    if (!currentViewingAct || !currentViewingAct.act) return;
    const act = Object.assign({}, currentViewingAct.act);
    if (act.status !== 'current') {
        act.show_diff_values = true;
        act.is_manual_recon = false;
    }
    printAuditActData(act, currentViewingAct.items);
}



function printAuditAct(actId) {

    if (currentViewingAct && currentViewingAct.act && currentViewingAct.act.id === actId) {

        printAuditActData(currentViewingAct.act, currentViewingAct.items);

        return;

    }



    fetch(`/api/audit/acts/${actId}`)
        .then(res => res.json())
        .then(data => {
            if (data.success && data.act) {
                const act = Object.assign({}, data.act, { show_diff_values: true, is_manual_recon: false });
                printAuditActData(act, data.items || []);
            } else {

                alert("Не удалось загрузить данные для печати.");

            }

        })

        .catch(err => alert("Ошибка при подготовке печати: " + err.message));

}



function resolveItemCategory(it) {
    if (it.type && it.type.trim()) {
        const t = it.type.trim();
        return t.charAt(0).toUpperCase() + t.slice(1);
    }
    if (it.category && it.category.trim()) {
        const c = it.category.trim();
        return c.charAt(0).toUpperCase() + c.slice(1);
    }

    const catalog = getProductsCatalog();
    if (catalog && catalog.length > 0) {
        if (it.barcode && it.barcode !== '—' && it.barcode !== '-') {
            const found = catalog.find(p => p.barcode && p.barcode === it.barcode);
            if (found && found.type && found.type.trim()) {
                const t = found.type.trim();
                return t.charAt(0).toUpperCase() + t.slice(1);
            }
        }
        if (it.product_id || it.id) {
            const pid = it.product_id || it.id;
            const found = catalog.find(p => p.id === pid);
            if (found && found.type && found.type.trim()) {
                const t = found.type.trim();
                return t.charAt(0).toUpperCase() + t.slice(1);
            }
        }
        const pName = (it.product_name || it.name || '').trim().toLowerCase();
        if (pName) {
            const found = catalog.find(p => (p.name || '').trim().toLowerCase() === pName);
            if (found && found.type && found.type.trim()) {
                const t = found.type.trim();
                return t.charAt(0).toUpperCase() + t.slice(1);
            }
        }
    }

    const rawName = (it.product_name || it.name || '').trim();
    if (rawName) {
        const firstWord = rawName.split(/\s+/)[0];
        return firstWord.charAt(0).toUpperCase() + firstWord.slice(1);
    }
    return 'Без категории';
}

function printAuditActData(act, items) {
    items = items || [];

    // Determine if this is an offline recount blank ("Ручная сверка расхождений")
    // Offline blank is ONLY for live "Ручная сверка расхождений" without diff filter.
    // In all other places (archives, acts with discrepancies, diff reports) -> classic layout "как раньше".
    const isOfflineBlank = Boolean(
        act && 
        act.status === 'current' && 
        !act.show_diff_values && 
        (act.is_manual_recon || (act.target_group && act.target_group.toLowerCase().includes('ручная сверка расхождений')))
    );

    let contentHtml = '';

    if (isOfflineBlank) {
        // =========================================================================
        // РЕЖИМ 1: БЛАНК ДЛЯ ОФФЛАЙН-ПЕРЕСЧЕТА ("РУЧНАЯ СВЕРКА РАСХОЖДЕНИЙ")
        // Разделение по категориям, категории >=30 на отдельной странице,
        // локальная нумерация 1..N, пустые Факт и Разница для ручных пометок, без сумм.
        // =========================================================================
        const categoriesMap = {};
        items.forEach(it => {
            const cat = resolveItemCategory(it);
            if (!categoriesMap[cat]) {
                categoriesMap[cat] = [];
            }
            categoriesMap[cat].push(it);
        });

        const sortedCategories = Object.keys(categoriesMap).sort((a, b) => a.localeCompare(b, 'ru'));

        sortedCategories.forEach(cat => {
            categoriesMap[cat].sort((a, b) => {
                const na = (a.product_name || a.name || '').toLowerCase();
                const nb = (b.product_name || b.name || '').toLowerCase();
                return na.localeCompare(nb, 'ru');
            });
        });

        const categoriesHtml = sortedCategories.map((cat, catIdx) => {
            const catItems = categoriesMap[cat];
            const isLarge = catItems.length >= 30;
            const prevIsLarge = catIdx > 0 && categoriesMap[sortedCategories[catIdx - 1]].length >= 30;

            const shouldBreakPage = catIdx > 0 && (isLarge || prevIsLarge);
            const sectionStyle = shouldBreakPage
                ? 'page-break-before: always; break-before: page; margin-top: 10px;'
                : (catIdx === 0 ? 'margin-top: 6px;' : 'margin-top: 14px;');

            const insideAvoidStyle = isLarge 
                ? 'page-break-inside: auto; break-inside: auto;' 
                : 'page-break-inside: avoid; break-inside: avoid;';

            const rowsHtml = catItems.map((it, idx) => {
                const price = it.retail_price !== undefined ? it.retail_price : (it.price || 0);
                const pName = it.product_name || it.name || 'Товар';

                return `
                    <tr>
                        <td style="border: 1px solid #333; text-align: center; font-size: 7.5pt; padding: 1.5px 2px;">${idx + 1}</td>
                        <td style="border: 1px solid #333; font-family: Consolas, monospace; font-size: 7pt; padding: 1.5px 2px; text-align: center;">${escapeHtml(it.barcode || '—')}</td>
                        <td style="border: 1px solid #333; font-size: 7.8pt; padding: 1.5px 4px; word-break: break-word; line-height: 1.15;">${escapeHtml(pName)}</td>
                        <td style="border: 1px solid #333; text-align: center; font-size: 7.5pt; padding: 1.5px 2px;">${it.expected_stock !== undefined ? it.expected_stock : '—'}</td>
                        <td style="border: 1px solid #333; text-align: center; font-size: 7.5pt; padding: 1.5px 2px;">&nbsp;</td>
                        <td style="border: 1px solid #333; text-align: center; font-size: 7.5pt; padding: 1.5px 2px;">&nbsp;</td>
                        <td style="border: 1px solid #333; text-align: right; font-size: 7.2pt; padding: 1.5px 3px; white-space: nowrap;">${formatCurrency(price)}</td>
                    </tr>
                `;
            }).join('');

            return `
                <div class="category-section" style="${sectionStyle} ${insideAvoidStyle}">
                    <div style="background: #e2e8f0; border: 1.5px solid #475569; padding: 3px 8px; margin-bottom: 4px; border-radius: 4px; display: flex; justify-content: space-between; align-items: center; page-break-after: avoid; break-after: avoid;">
                        <span style="font-size: 8.8pt; font-weight: 800; text-transform: uppercase; color: #0f172a; letter-spacing: 0.3px;">
                            🏷️ КАТЕГОРИЯ: ${escapeHtml(cat.toUpperCase())}
                        </span>
                        <span style="font-size: 7.5pt; font-weight: 700; color: #334155;">
                            Товаров в категории: ${catItems.length} поз.
                        </span>
                    </div>

                    <table class="inventory-table" style="width: 100%; border-collapse: collapse; font-size: 7.8pt; margin-bottom: 8px;">
                        <thead>
                            <tr style="background: #f0f0f0;">
                                <th style="border: 1px solid #333; padding: 2.5px 2px; width: 26px; text-align: center;">№</th>
                                <th style="border: 1px solid #333; padding: 2.5px 2px; width: 72px; text-align: center;">Штрихкод</th>
                                <th style="border: 1px solid #333; padding: 2.5px 4px; text-align: left;">Наименование товара</th>
                                <th style="border: 1px solid #333; padding: 2.5px 2px; width: 44px; text-align: center;">Учет</th>
                                <th style="border: 1px solid #333; padding: 2.5px 2px; width: 44px; text-align: center;">Факт</th>
                                <th style="border: 1px solid #333; padding: 2.5px 2px; width: 48px; text-align: center;">Разница</th>
                                <th style="border: 1px solid #333; padding: 2.5px 3px; width: 75px; text-align: right;">Цена (сум)</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${rowsHtml || '<tr><td colspan="7" style="text-align: center; border: 1px solid #333; padding: 6px;">Товары не найдены</td></tr>'}
                        </tbody>
                    </table>
                </div>
            `;
        }).join('');

        contentHtml = `
            ${categoriesHtml || '<div style="text-align: center; padding: 15px;">Товары не выбраны.</div>'}

            <div style="background: #fbfbfb; border: 1px solid #444; padding: 5px 8px; margin-top: 10px; margin-bottom: 12px; font-size: 7.8pt; page-break-inside: avoid; break-inside: avoid;">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                    <span><b>Всего позиций в описи:</b> ${items.length} поз. (Категорий: ${sortedCategories.length})</span>
                    <span><b>Назначение документа:</b> Бланк пересчета товарных остатков (Оффлайн-ревизия)</span>
                </div>
            </div>
        `;
    } else {
        // =========================================================================
        // РЕЖИМ 2: КЛАССИЧЕСКИЙ АКТ РЕВИЗИИ (КАК РАНЬШЕ)
        // Для архивов ревизии, сохраненных актов и актов с расхождениями.
        // Единая сплошная таблица, сквозная нумерация 1..N, все 8 колонок
        // (№, Штрихкод, Наименование, Учет, Факт, Разница, Цена, Сумма),
        // полный расчет финансового результата и сальдо.
        // =========================================================================
        let shortageQty = 0;
        let shortageSum = 0;
        let surplusQty = 0;
        let surplusSum = 0;

        const rowsHtml = items.map((it, idx) => {
            const diff = it.difference !== undefined ? it.difference : ((it.actual_stock || 0) - (it.expected_stock || 0));
            const price = it.retail_price !== undefined ? it.retail_price : (it.price || 0);
            const diffSum = it.diff_sum !== undefined ? it.diff_sum : (diff * price);
            const diffSign = diff > 0 ? '+' : '';
            const diffSumSign = diffSum > 0 ? '+' : '';
            const pName = it.product_name || it.name || 'Товар';
            const barcodeStr = it.barcode || '—';

            if (diff < 0) {
                shortageQty += Math.abs(diff);
                shortageSum += Math.abs(diffSum);
            } else if (diff > 0) {
                surplusQty += diff;
                surplusSum += diffSum;
            }

            const diffColor = diff < 0 ? '#b71c1c' : diff > 0 ? '#1b5e20' : '#000';
            const diffSumColor = diffSum < 0 ? '#b71c1c' : diffSum > 0 ? '#1b5e20' : '#000';

            return `
                <tr>
                    <td style="border: 1px solid #333; padding: 2.5px 3px; text-align: center; font-size: 7.5pt;">${idx + 1}</td>
                    <td style="border: 1px solid #333; padding: 2.5px 3px; font-family: Consolas, monospace; font-size: 7.2pt; text-align: center;">${escapeHtml(barcodeStr)}</td>
                    <td style="border: 1px solid #333; padding: 2.5px 4px; font-size: 7.8pt; word-break: break-word; line-height: 1.15;">${escapeHtml(pName)}</td>
                    <td style="border: 1px solid #333; padding: 2.5px 3px; text-align: center; font-size: 7.5pt;">${it.expected_stock !== undefined ? it.expected_stock : '—'}</td>
                    <td style="border: 1px solid #333; padding: 2.5px 3px; text-align: center; font-size: 7.5pt; font-weight: bold;">${it.actual_stock !== undefined ? it.actual_stock : '—'}</td>
                    <td style="border: 1px solid #333; padding: 2.5px 3px; text-align: center; font-size: 7.5pt; font-weight: bold; color: ${diffColor};">${diff === 0 ? '0' : (diffSign + diff)}</td>
                    <td style="border: 1px solid #333; padding: 2.5px 3px; text-align: right; font-size: 7.2pt; white-space: nowrap;">${formatCurrency(price)}</td>
                    <td style="border: 1px solid #333; padding: 2.5px 3px; text-align: right; font-size: 7.2pt; font-weight: bold; color: ${diffSumColor}; white-space: nowrap;">${diffSum === 0 ? '0' : (diffSumSign + formatCurrency(diffSum))}</td>
                </tr>
            `;
        }).join('');

        // Use act's own totals if pre-calculated, or fallback to row sum
        const finalShortageQty = act.shortage_qty !== undefined ? act.shortage_qty : shortageQty;
        const finalShortageSum = act.shortage_sum !== undefined ? act.shortage_sum : shortageSum;
        const finalSurplusQty = act.surplus_qty !== undefined ? act.surplus_qty : surplusQty;
        const finalSurplusSum = act.surplus_sum !== undefined ? act.surplus_sum : surplusSum;

        const balance = finalSurplusSum - finalShortageSum;
        const balanceSign = balance > 0 ? '+' : '';
        const balanceColor = balance < 0 ? '#b71c1c' : balance > 0 ? '#1b5e20' : '#000';

        contentHtml = `
            <table class="inventory-table" style="width: 100%; border-collapse: collapse; font-size: 7.8pt; margin-top: 6px; margin-bottom: 8px;">
                <thead>
                    <tr style="background: #f0f0f0;">
                        <th style="border: 1px solid #333; padding: 3px 2px; width: 28px; text-align: center;">№</th>
                        <th style="border: 1px solid #333; padding: 3px 2px; width: 75px; text-align: center;">Штрихкод</th>
                        <th style="border: 1px solid #333; padding: 3px 4px; text-align: left;">Наименование товара</th>
                        <th style="border: 1px solid #333; padding: 3px 2px; width: 45px; text-align: center;">Учет</th>
                        <th style="border: 1px solid #333; padding: 3px 2px; width: 45px; text-align: center;">Факт</th>
                        <th style="border: 1px solid #333; padding: 3px 2px; width: 55px; text-align: center;">Разница</th>
                        <th style="border: 1px solid #333; padding: 3px 2px; width: 75px; text-align: right;">Цена (сум)</th>
                        <th style="border: 1px solid #333; padding: 3px 2px; width: 85px; text-align: right;">Сумма (сум)</th>
                    </tr>
                </thead>
                <tbody>
                    ${rowsHtml || '<tr><td colspan="8" style="text-align: center; border: 1px solid #333; padding: 10px;">Расхождений нет.</td></tr>'}
                </tbody>
            </table>

            <div style="background: #fbfbfb; border: 1px solid #444; padding: 6px 10px; margin-top: 10px; margin-bottom: 15px; font-size: 7.8pt; page-break-inside: avoid; break-inside: avoid;">
                <div style="display: flex; justify-content: space-between; margin-bottom: 3px;">
                    <span><b>Всего позиций в акте:</b> ${items.length} поз.</span>
                    <span><b>Итоговый статус:</b> <b>${act.status === 'applied' ? 'Остатки внесены в склад (Утвержден)' : act.status === 'pending' ? 'Ожидает утверждения владельцем' : act.status === 'diff' ? 'Выявлены расхождения' : (act.status === 'ok' ? 'Расхождений нет (ОК)' : 'Акт ревизии')}</b></span>
                </div>
                <div style="display: flex; justify-content: space-between; margin-bottom: 3px; color: #b71c1c;">
                    <span><b>Выявленная недостача:</b></span>
                    <span><b>-${finalShortageQty} шт. (-${formatCurrency(finalShortageSum)} сум)</b></span>
                </div>
                <div style="display: flex; justify-content: space-between; margin-bottom: 3px; color: #1b5e20;">
                    <span><b>Выявленный излишек:</b></span>
                    <span><b>+${finalSurplusQty} шт. (+${formatCurrency(finalSurplusSum)} сум)</b></span>
                </div>
                <div style="display: flex; justify-content: space-between; border-top: 1px dashed #666; padding-top: 5px; font-size: 8.5pt; font-weight: bold;">
                    <span>Итоговый финансовый результат (баланс):</span>
                    <span style="color: ${balanceColor};">${balanceSign}${formatCurrency(balance)} сум</span>
                </div>
            </div>
        `;
    }

    const statusLabel = act.status === 'applied' 
        ? 'Остатки внесены в склад (Утвержден)' 
        : (act.status === 'pending' 
            ? 'Ожидает утверждения владельцем' 
            : (act.status === 'diff' ? 'Выявлены расхождения' : (act.status === 'current' ? (isOfflineBlank ? 'Опись остатков (Оффлайн-ревизия)' : 'Черновик сверки') : 'Акт инвентаризации')));

    const htmlContent = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; color: #000; width: 100%; margin: 0 auto; padding: 0;">
            <div style="text-align: center; margin-bottom: 6px;">
                <h2 style="margin: 0; font-size: 11pt; text-transform: uppercase; font-weight: 800; letter-spacing: 0.3px;">АКТ ИНВЕНТАРИЗАЦИИ ТОВАРНО-МАТЕРИАЛЬНЫХ ЦЕННОСТЕЙ</h2>
                <div style="font-size: 8.5pt; font-weight: bold; margin-top: 2px;">№ ${escapeHtml(act.act_number)} от ${escapeHtml(act.created_at)}</div>
            </div>

            <table style="width: 100%; font-size: 7.5pt; margin-bottom: 5px; border-collapse: collapse; border: none;">
                <tr style="border: none;">
                    <td style="border: none; padding: 1px 0; width: 50%;"><b>Организация:</b> CRM Склад & Продажи</td>
                    <td style="border: none; padding: 1px 0; text-align: right; width: 50%;"><b>Ответственный:</b> ${escapeHtml(act.created_by || 'Владелец')} ${act.shift_id ? `(Смена №${act.shift_id})` : ''}</td>
                </tr>
                <tr style="border: none;">
                    <td style="border: none; padding: 1px 0;"><b>Группа / Цель:</b> ${escapeHtml(act.target_group || 'Сверка склада')}</td>
                    <td style="border: none; padding: 1px 0; text-align: right;"><b>Статус:</b> <b>${statusLabel}</b></td>
                </tr>
            </table>

            ${contentHtml}

            <div style="display: flex; justify-content: space-between; margin-top: 18px; font-size: 7.5pt; page-break-inside: avoid; break-inside: avoid;">
                <div style="width: 45%;">
                    <div>Инвентаризацию провел (проверил):</div>
                    <div style="border-bottom: 1px solid #000; margin-top: 20px;"></div>
                    <div style="font-size: 6.5pt; color: #555; margin-top: 2px; text-align: center;">(подпись / ФИО)</div>
                </div>
                <div style="width: 45%;">
                    <div>Утвердил владелец / мат. ответственное лицо:</div>
                    <div style="border-bottom: 1px solid #000; margin-top: 20px;"></div>
                    <div style="font-size: 6.5pt; color: #555; margin-top: 2px; text-align: center;">(подпись / ФИО)</div>
                </div>
            </div>
        </div>
    `;

    let iframe = document.getElementById("hidden-print-iframe");
    if (!iframe) {
        iframe = document.createElement("iframe");
        iframe.id = "hidden-print-iframe";
        iframe.style.position = "fixed";
        iframe.style.right = "0";
        iframe.style.bottom = "0";
        iframe.style.width = "0";
        iframe.style.height = "0";
        iframe.style.border = "none";
        document.body.appendChild(iframe);
    }

    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Акт инвентаризации ${escapeHtml(act.act_number)}</title>
            <meta charset="utf-8">
            <style>
                @page { 
                    size: A4 portrait; 
                    margin: 8mm 6mm 8mm 6mm; 
                }
                * { box-sizing: border-box; }
                body { 
                    font-family: 'Segoe UI', Arial, sans-serif; 
                    margin: 0; 
                    padding: 0; 
                    color: #000; 
                    background: #fff; 
                    font-size: 7.8pt; 
                    line-height: 1.15; 
                }
                table { 
                    border-collapse: collapse; 
                    width: 100%; 
                }
                thead { 
                    display: table-header-group; 
                }
                tr { 
                    page-break-inside: avoid; 
                    break-inside: avoid;
                }
                th { 
                    border: 1px solid #333; 
                    background: #f0f0f0; 
                    font-weight: 700; 
                    font-size: 7.5pt; 
                }
                td { 
                    border: 1px solid #555; 
                }
                .category-section {
                    page-break-inside: auto;
                    break-inside: auto;
                }
            </style>
        </head>
        <body>
            ${htmlContent}
        </body>
        </html>
    `);
    doc.close();

    setTimeout(() => {
        try {
            iframe.contentWindow.focus();
            iframe.contentWindow.print();
        } catch(e) {
            console.error("Print iframe error:", e);
            window.print();
        }
    }, 250);
}

function printCurrentAuditActOnlyDiffs() {
    if (!currentViewingAct || !currentViewingAct.act) return;
    const allItems = currentViewingAct.items || [];
    const diffItems = allItems.filter(it => (it.difference || 0) !== 0);
    if (diffItems.length === 0) {
        showToastMessage("В акте нет расхождений — все остатки сходятся");
        alert("В этом акте нет расхождений — все учетные и фактические остатки совпадают!");
        return;
    }
    const actCopy = Object.assign({}, currentViewingAct.act, {
        target_group: (currentViewingAct.act.target_group || '') + ' (Только расхождения)',
        show_diff_values: true,
        is_manual_recon: false
    });
    printAuditActData(actCopy, diffItems);
}

// Window bindings

window.switchAuditSubtab = switchAuditSubtab;

window.loadAuditActs = loadAuditActs;

window.filterAuditActs = filterAuditActs;

window.viewAuditAct = viewAuditAct;

window.closeAuditActViewModal = closeAuditActViewModal;

window.applyCurrentAuditAct = applyCurrentAuditAct;

window.applyAuditActDirect = applyAuditActDirect;

window.rejectCurrentAuditAct = rejectCurrentAuditAct;

window.deleteAuditAct = deleteAuditAct;
window.closeDeleteAuditActModal = closeDeleteAuditActModal;
window.executeDeleteAuditAct = executeDeleteAuditAct;

window.printCurrentAuditAct = printCurrentAuditAct;

window.printAuditAct = printAuditAct;



function openProductHistoryCard(productId) {
    if (!productId || productId === 'null' || productId === 'undefined' || productId === '0' || productId === 0) {
        if (typeof showToastMessage === 'function') {
            showToastMessage("Информация о товаре недоступна");
        }
        return;
    }

    const isCashier = (currentUserRole === 'cashier') || 
                      (document.getElementById("cashier-view") && document.getElementById("cashier-view").style.display !== "none");

    const costContainer = document.getElementById("hist-card-cost-container");
    const supplierContainer = document.getElementById("hist-card-supplier-container");
    if (costContainer) costContainer.style.display = isCashier ? "none" : "block";
    if (supplierContainer) supplierContainer.style.display = isCashier ? "none" : "block";

    const modal = document.getElementById("modal-product-history");
    if (modal) modal.classList.add("active");

    const tbody = document.getElementById("product-history-tbody");
    if (tbody) tbody.innerHTML = '<tr><td colspan="3" style="text-align: center; color: var(--text-secondary); padding: 30px;">Загрузка истории товара...</td></tr>';

    document.getElementById("hist-card-name").innerText = "—";
    document.getElementById("hist-card-barcode").innerText = "—";
    document.getElementById("hist-card-type").innerText = "—";
    document.getElementById("hist-card-model").innerText = "—";
    document.getElementById("hist-card-stock").innerText = "—";
    document.getElementById("hist-card-cost").innerText = "—";
    document.getElementById("hist-card-price").innerText = "—";
    document.getElementById("hist-card-supplier").innerText = "—";

    fetch(`/api/products/${encodeURIComponent(productId)}/history`)
        .then(res => {
            if (!res.ok) {
                throw new Error(`Сервер вернул статус ${res.status}`);
            }
            return res.json();
        })
        .then(data => {
            if (!data.success) {
                alert("Ошибка загрузки истории: " + (data.message || "Товар не найден"));
                if (modal) modal.classList.remove("active");
                return;
            }

            const p = data.product || {};
            document.getElementById("hist-card-name").innerText = p.name || "—";
            document.getElementById("hist-card-barcode").innerText = p.barcode || "—";
            document.getElementById("hist-card-type").innerText = p.type || "—";
            document.getElementById("hist-card-model").innerText = `${p.brand || ''} ${p.model || ''}`.trim() || "—";
            document.getElementById("hist-card-stock").innerText = `${p.stock != null ? p.stock : 0} шт.`;
            document.getElementById("hist-card-price").innerText = `${formatCurrency(p.price != null ? p.price : 0.0)} сум`;

            if (isCashier) {
                document.getElementById("hist-card-cost").innerText = "—";
                document.getElementById("hist-card-supplier").innerText = "—";
                if (costContainer) costContainer.style.display = "none";
                if (supplierContainer) supplierContainer.style.display = "none";
            } else {
                document.getElementById("hist-card-cost").innerText = `${formatCurrency(p.cost_price != null ? p.cost_price : 0.0)} сум`;
                document.getElementById("hist-card-supplier").innerText = p.supplier || "—";
                if (costContainer) costContainer.style.display = "block";
                if (supplierContainer) supplierContainer.style.display = "block";
            }

            if (tbody) {
                tbody.innerHTML = "";
                let historyList = (data.history && Array.isArray(data.history)) 
                    ? data.history 
                    : ((data.events && Array.isArray(data.events)) ? data.events : []);

                if (isCashier) {
                    // Hide procurement purchases and purchase costs from cashiers
                    historyList = historyList.filter(ev => ev.type !== "purchase");
                }

                if (historyList.length === 0) {
                    tbody.innerHTML = '<tr><td colspan="3" style="text-align: center; color: var(--text-secondary); padding: 30px;">История пуста.</td></tr>';
                    return;
                }

                historyList.forEach(ev => {
                    const tr = document.createElement("tr");

                    let eventIcon = "📋";
                    if (ev.type === "creation") {
                        eventIcon = "🆕";
                    } else if (ev.type === "purchase") {
                        eventIcon = "📥";
                    } else if (ev.type === "sale") {
                        eventIcon = "💸";
                    } else if (ev.type === "write_off") {
                        eventIcon = "🗑️";
                    }

                    tr.innerHTML = `
                        <td style="color: var(--text-secondary); font-size: 0.85rem; font-weight: 500;">${formatEventDate(ev.date)}</td>
                        <td><strong>${eventIcon} ${escapeHtml(ev.title)}</strong></td>
                        <td style="color: #e0e0e0;">${escapeHtml(ev.details)}</td>
                    `;
                    tbody.appendChild(tr);
                });
            }
        })
        .catch(err => {
            console.error("Error loading product history:", err);
            alert("Ошибка загрузки истории товара: " + (err.message || err));
            if (modal) modal.classList.remove("active");
        });
}



function formatEventDate(dateStr) {

    if (!dateStr) return "—";

    const date = new Date(dateStr.replace(" ", "T"));

    if (isNaN(date.getTime())) return dateStr;

    

    const daysOfWeek = ["Воскресенье", "Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота"];

    const dayName = daysOfWeek[date.getDay()];

    

    const formatted = date.toLocaleString('ru-RU', {

        day: '2-digit',

        month: '2-digit',

        year: 'numeric',

        hour: '2-digit',

        minute: '2-digit',

        second: '2-digit'

    });

    

    return `${dayName}, ${formatted}`;

}



window.isKeyPHeld = false;

window.addEventListener('keydown', (e) => {

    if (e.key === 'p' || e.key === 'P' || e.code === 'KeyP') {

        window.isKeyPHeld = true;

    }

});

window.addEventListener('keyup', (e) => {

    if (e.key === 'p' || e.key === 'P' || e.code === 'KeyP') {

        window.isKeyPHeld = false;

    }

});

window.addEventListener('blur', () => {

    window.isKeyPHeld = false;

});



/* =========================================================================

   SMART INVENTORY PROCUREMENT, LOW-STOCK & HEATMAP MATRIX MODULE

   ========================================================================= */



// --- Procurement State ---

let currentProcurementItems = [];

let currentProcurementRawMap = new Map(); // id -> raw recommended_qty

let currentProcurementKPI = null;

let currentProcurementUrgency = 'all_procurement';

let currentProcurementSupplier = 'all';

let currentProcurementCategory = 'all';

let currentProcurementBrand = 'all';

let currentProcurementModel = 'all';

let currentProcurementSuffix = 'all';

let currentProcurementSearch = '';

let currentProcurementDays = 30;

let currentProcSelectedIds = new Set();

let currentPrintDocFormat = 'a4'; // 'a4' | 'receipt'



// --- Case Matrix State ---

let currentCaseMatrixRaw = null;

let currentCaseBarMode = 'stacked';

let caseNestedDonutChartInstance = null;

let caseStackedBarChartInstance = null;

let currentCaseDays = 30;

let currentCaseBrand = 'all';

let currentCaseCategory = 'all';

let currentCaseModel = 'all';

let currentCaseStatusFilter = 'all';

let currentCaseSearchQuery = '';



// =========================================================================

// 1. SMART PROCUREMENT & LOW-STOCK REGISTRY

// =========================================================================



async function loadProcurementAnalytics() {

    const tbodyLeft = document.getElementById('procurement-tbody-left');

    const tbodyRight = document.getElementById('procurement-tbody-right');

    if (tbodyLeft) {

        tbodyLeft.innerHTML = `

            <tr>

                <td colspan="9" class="text-center py-4 text-muted">

                    <div class="spinner-border text-primary mb-2" role="status"></div>

                    <div>Расчет дефицита, остатков и рекомендаций к закупу...</div>

                </td>

            </tr>

        `;

    }

    if (tbodyRight) tbodyRight.innerHTML = '';



    try {

        const url = `/api/analytics/procurement-list?days=${currentProcurementDays}&category=${encodeURIComponent(currentProcurementCategory)}&brand=${encodeURIComponent(currentProcurementBrand)}&model=${encodeURIComponent(currentProcurementModel)}&suffix=${encodeURIComponent(currentProcurementSuffix)}&supplier=${encodeURIComponent(currentProcurementSupplier)}&urgency=${encodeURIComponent(currentProcurementUrgency)}&search=${encodeURIComponent(currentProcurementSearch)}`;

        const res = await fetch(url);

        const data = await res.json();



        if (!data.success) {

            if (tbodyLeft) tbodyLeft.innerHTML = `<tr><td colspan="9" class="text-center text-danger py-3">${data.message || 'Ошибка загрузки данных'}</td></tr>`;

            return;

        }



        currentProcurementItems = data.items || [];

        currentProcurementKPI = data.kpi || {};

        currentProcPage = 1; // Reset to Page 1

        

        // Cache original algorithm recommendations

        currentProcurementRawMap.clear();

        currentProcurementItems.forEach(i => {

            currentProcurementRawMap.set(i.id, i.recommended_qty);

        });



        // Default all items to selected for convenience

        currentProcSelectedIds.clear();

        currentProcurementItems.forEach(i => currentProcSelectedIds.add(i.id));



        // 1. Update KPI Summary Badges & Cards Active State

        updateProcurementKPIDisplay();



        // 2. Populate Supplier Filter dropdown

        const suppSelect = document.getElementById('proc-filter-supplier');

        if (suppSelect && data.suppliers && suppSelect.options.length <= 1) {

            suppSelect.innerHTML = '<option value="all">🏢 Все поставщики</option>';

            data.suppliers.forEach(s => {

                if (s !== 'all' && s.trim()) {

                    const opt = document.createElement('option');

                    opt.value = s;

                    opt.textContent = s.charAt(0).toUpperCase() + s.slice(1);

                    suppSelect.appendChild(opt);

                }

            });

            suppSelect.value = currentProcurementSupplier;

        }



        // 3. Populate Category Filter dropdown

        const catSelect = document.getElementById('proc-filter-category');

        if (catSelect && data.categories && catSelect.options.length <= 1) {

            catSelect.innerHTML = '<option value="all">📁 Все категории</option>';

            data.categories.forEach(c => {

                if (c !== 'all' && c.trim()) {

                    const opt = document.createElement('option');

                    opt.value = c;

                    opt.textContent = c.charAt(0).toUpperCase() + c.slice(1);

                    catSelect.appendChild(opt);

                }

            });

            catSelect.value = currentProcurementCategory;

        }



        // 4. Populate Brand Filter dropdown

        const brandSelect = document.getElementById('proc-filter-brand');

        if (brandSelect && data.brands && brandSelect.options.length <= 1) {

            brandSelect.innerHTML = '<option value="all">🏷️ Все бренды</option>';

            data.brands.forEach(b => {

                if (b !== 'all' && b.trim()) {

                    const opt = document.createElement('option');

                    opt.value = b;

                    opt.textContent = b.toUpperCase();

                    brandSelect.appendChild(opt);

                }

            });

            brandSelect.value = currentProcurementBrand;

        }



        // 5. Populate Dynamic Cascading Model Filter dropdown

        const modelSelect = document.getElementById('proc-filter-model');

        if (modelSelect && data.models) {

            const savedModel = currentProcurementModel;

            modelSelect.innerHTML = '<option value="all">📱 Все модели</option>';

            data.models.forEach(m => {

                if (m !== 'all' && m.trim()) {

                    const opt = document.createElement('option');

                    opt.value = m;

                    opt.textContent = m;

                    modelSelect.appendChild(opt);

                }

            });

            if (Array.from(modelSelect.options).some(o => o.value === savedModel)) {

                modelSelect.value = savedModel;

            } else {

                currentProcurementModel = 'all';

                modelSelect.value = 'all';

            }

        }



        // 6. Populate Dynamic Cascading Unique Suffix (Variation) Filter dropdown

        const suffixSelect = document.getElementById('proc-filter-suffix');

        if (suffixSelect && data.suffixes) {

            const savedSuffix = currentProcurementSuffix;

            suffixSelect.innerHTML = '<option value="all">✨ Все названия</option>';

            data.suffixes.forEach(s => {

                if (s !== 'all' && s.trim()) {

                    const opt = document.createElement('option');

                    opt.value = s;

                    opt.textContent = `✨ ${s}`;

                    suffixSelect.appendChild(opt);

                }

            });

            if (Array.from(suffixSelect.options).some(o => o.value === savedSuffix)) {

                suffixSelect.value = savedSuffix;

            } else {

                currentProcurementSuffix = 'all';

                suffixSelect.value = 'all';

            }

        }



        // 7. Render Table

        renderProcurementTable();



    } catch (err) {

        console.error('Error in loadProcurementAnalytics:', err);

        if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="text-center text-danger py-3">Сетевая ошибка при загрузке закупа</td></tr>`;

    }

}



function updateProcurementKPIDisplay() {

    const kpiOut = document.getElementById('proc-kpi-out');

    const kpiCrit = document.getElementById('proc-kpi-crit');

    const kpiUnits = document.getElementById('proc-kpi-units');

    const kpiBudget = document.getElementById('proc-kpi-budget');

    const kpiMarginSub = document.getElementById('proc-kpi-margin-sub');



    let activeUnits = 0;

    let activeBudget = 0;

    let activeRetail = 0;

    let countOut = 0;

    let countCrit = 0;



    currentProcurementItems.forEach(item => {

        if (item.stock === 0) countOut++;

        else if (item.stock <= 2) countCrit++;



        if (currentProcSelectedIds.has(item.id)) {

            activeUnits += (item.recommended_qty || 0);

            activeBudget += (item.estimated_cost || 0);

            activeRetail += ((item.recommended_qty || 0) * (item.price || 0));

        }

    });



    const activeMargin = Math.max(0, activeRetail - activeBudget);

    const activeMarginPct = activeRetail > 0 ? Math.round((activeMargin / activeRetail) * 100) : 0;



    if (kpiOut) kpiOut.textContent = `${countOut} поз.`;

    if (kpiCrit) kpiCrit.textContent = `${countCrit} поз.`;

    if (kpiUnits) kpiUnits.textContent = `${activeUnits.toLocaleString()} шт`;

    if (kpiBudget) kpiBudget.textContent = `${Math.round(activeBudget).toLocaleString()} сум`;

    if (kpiMarginSub) {

        kpiMarginSub.textContent = `Ожид. прибыль: +${Math.round(activeMargin).toLocaleString()} сум (+${activeMarginPct}%)`;

    }



    // Sync active border/glow on KPI cards

    document.querySelectorAll('.proc-kpi-card').forEach(card => {

        const urgency = card.getAttribute('data-urgency');

        if (urgency === currentProcurementUrgency) {

            card.classList.add('active');

            card.style.transform = 'scale(1.02)';

            if (urgency === 'out_of_stock') {

                card.style.borderColor = '#ef4444';

                card.style.boxShadow = '0 0 12px rgba(239, 68, 68, 0.3)';

            } else if (urgency === 'critical') {

                card.style.borderColor = '#f59e0b';

                card.style.boxShadow = '0 0 12px rgba(245, 158, 11, 0.3)';

            } else if (urgency === 'all_procurement') {

                card.style.borderColor = '#00e676';

                card.style.boxShadow = '0 0 12px rgba(0, 230, 118, 0.3)';

            } else {

                card.style.borderColor = '#00b0ff';

                card.style.boxShadow = '0 0 12px rgba(0, 176, 255, 0.3)';

            }

        } else {

            card.classList.remove('active');

            card.style.transform = 'scale(1.0)';

            card.style.boxShadow = 'none';

            if (urgency === 'out_of_stock') card.style.borderColor = 'rgba(220, 38, 38, 0.35)';

            else if (urgency === 'critical') card.style.borderColor = 'rgba(245, 158, 11, 0.35)';

            else if (urgency === 'all_procurement') card.style.borderColor = 'rgba(0, 230, 118, 0.35)';

            else card.style.borderColor = 'rgba(0, 176, 255, 0.35)';

        }

    });

}



// Mass batch packaging rounding

function roundProcurementQuantities(multiple = 10) {

    if (!currentProcurementItems || currentProcurementItems.length === 0) return;



    let modifiedCount = 0;

    currentProcurementItems.forEach(item => {

        if (currentProcSelectedIds.has(item.id) && item.recommended_qty > 0) {

            const rounded = Math.ceil(item.recommended_qty / multiple) * multiple;

            if (rounded !== item.recommended_qty) {

                item.recommended_qty = rounded;

                item.estimated_cost = item.recommended_qty * (item.effective_cost || 0);

                item.estimated_retail = item.recommended_qty * (item.price || 0);

                modifiedCount++;

            }

        }

    });



    renderProcurementTable();

    updateProcurementKPIDisplay();

    showNotification(`📦 Округлено ${modifiedCount} позиций до кратности ${multiple} шт.`);

}



function resetProcurementQuantities() {

    if (!currentProcurementItems || currentProcurementItems.length === 0) return;



    currentProcurementItems.forEach(item => {

        const orig = currentProcurementRawMap.get(item.id);

        if (orig !== undefined) {

            item.recommended_qty = orig;

            item.estimated_cost = item.recommended_qty * (item.effective_cost || 0);

            item.estimated_retail = item.recommended_qty * (item.price || 0);

        }

    });



    renderProcurementTable();

    updateProcurementKPIDisplay();

    showNotification('↩️ Количества сброшены к точному расчету алгоритма');

}



let currentProcPage = 1; // Current page in single-table mode

let currentProcPageSize = 50; // Default 50 rows per page



function changeProcPage(delta) {

    const totalItems = currentProcurementItems ? currentProcurementItems.length : 0;

    if (totalItems === 0) return;

    const totalPages = Math.max(1, Math.ceil(totalItems / currentProcPageSize));

    

    const newPage = currentProcPage + delta;

    if (newPage >= 1 && newPage <= totalPages) {

        currentProcPage = newPage;

        renderProcurementTable();

    }

}



function setProcPage(pageNum) {

    currentProcPage = pageNum;

    renderProcurementTable();

}



function changeProcPageSize(newSize) {

    currentProcPageSize = parseInt(newSize) || 50;

    currentProcPage = 1;

    renderProcurementTable();

}



function buildProcurementRowsHtml(itemsList, startIndex = 0) {

    if (!itemsList || itemsList.length === 0) {

        return `<tr><td colspan="12" class="text-center py-5 text-muted">Нет позиций</td></tr>`;

    }

    let rowsHtml = '';

    itemsList.forEach((item, idx) => {

        const globalRowIdx = startIndex + idx + 1;

        const isChecked = currentProcSelectedIds.has(item.id);



        // Stock Badge

        let stockBadge = '';

        if (item.stock === 0) {

            stockBadge = `<span class="badge bg-danger text-white px-2" style="font-weight: 800; font-size: 0.76rem; padding: 2px 5px;">0 шт</span>`;

        } else if (item.stock <= 2) {

            stockBadge = `<span class="badge bg-warning text-dark px-2" style="font-weight: 800; font-size: 0.76rem; padding: 2px 5px;">${item.stock} шт</span>`;

        } else if (item.stock <= 5) {

            stockBadge = `<span class="badge bg-info text-dark px-2" style="font-weight: 700; font-size: 0.76rem; padding: 2px 5px;">${item.stock} шт</span>`;

        } else {

            stockBadge = `<span class="badge bg-success text-white px-2" style="font-weight: 700; font-size: 0.76rem; padding: 2px 5px;">${item.stock} шт</span>`;

        }



        // Days left indicator

        let daysLeftHtml = '';

        if (item.days_left === 0 || item.stock === 0) {

            daysLeftHtml = `<span style="color: #ef4444; font-weight: 800;">0 дн.</span>`;

        } else if (item.days_left <= 3) {

            daysLeftHtml = `<span style="color: #f59e0b; font-weight: 800;">${item.days_left} дн.</span>`;

        } else if (item.days_left >= 999) {

            daysLeftHtml = `<span style="color: #94a3b8;">&infin;</span>`;

        } else {

            daysLeftHtml = `<span style="color: #00e676; font-weight: 700;">${item.days_left} дн.</span>`;

        }



        // ABC Class Badge

        let abcBadge = '';

        if (item.abc_class === 'A') {

            abcBadge = `<span class="badge bg-success-lt" title="Группа А: Хит продаж (80% выручки магазина)" style="font-size: 0.68rem; font-weight: 800; padding: 2px 4px; margin-right: 4px;">A</span>`;

        } else if (item.abc_class === 'B') {

            abcBadge = `<span class="badge bg-blue-lt" title="Группа B: Стабильный спрос (15% выручки)" style="font-size: 0.68rem; font-weight: 700; padding: 2px 4px; margin-right: 4px;">B</span>`;

        } else {

            abcBadge = `<span class="badge bg-secondary-lt" title="Группа C: Редкие продажи" style="font-size: 0.68rem; font-weight: 600; padding: 2px 4px; margin-right: 4px;">C</span>`;

        }



        // Suffix & Barcode

        const barcodeStr = item.barcode ? `Арт: <span style="font-family: monospace; color: #94a3b8;">${escapeHtml(item.barcode)}</span>` : '';

        const suffixStr = item.unique_suffix ? ` • <span style="color: #a78bfa; font-weight: 700;">${escapeHtml(item.unique_suffix)}</span>` : '';



        // Row Opacity & Background

        const isZeroRec = (item.recommended_qty === 0);

        const rowOpacity = isZeroRec ? 'opacity: 0.48;' : 'opacity: 1;';

        const rowBgStyle = item.stock === 0 ? 'background: rgba(220, 38, 38, 0.05);' : (item.stock <= 2 ? 'background: rgba(245, 158, 11, 0.03);' : '');



        // Margin Display

        const marginColor = (item.margin_pct >= 50) ? '#00e676' : ((item.margin_pct >= 25) ? '#38bdf8' : '#cbd5e1');



        rowsHtml += `

            <tr style="${rowBgStyle} ${rowOpacity} transition: opacity 0.15s ease; height: 34px;" class="proc-table-row" onmouseenter="this.style.opacity='1'" onmouseleave="if(${isZeroRec}) this.style.opacity='0.48'">

                <td style="text-align: center; vertical-align: middle; padding: 3px 4px;">

                    <input type="checkbox" class="proc-item-checkbox" data-id="${item.id}" ${isChecked ? 'checked' : ''} style="cursor: pointer; width: 14px; height: 14px; vertical-align: middle;">

                </td>

                <td style="text-align: center; vertical-align: middle; padding: 3px 4px; font-size: 0.74rem; color: #64748b; font-weight: 700;">

                    ${globalRowIdx}.

                </td>

                <td style="vertical-align: middle; padding: 3px 8px;">

                    <div class="d-flex align-items-center" style="gap: 4px;">

                        ${abcBadge}

                        <span style="font-weight: 700; color: #ffffff; font-size: 0.84rem; cursor: pointer;" onclick="openProductHistoryCard(${item.id})" title="${escapeHtml(item.name)}">

                            ${escapeHtml(item.name)}

                        </span>

                        <span class="text-muted" style="font-size: 0.72rem; margin-left: 4px;">

                            ${barcodeStr}${suffixStr}

                        </span>

                    </div>

                </td>

                <td style="text-align: center; vertical-align: middle; padding: 3px 4px; font-size: 0.76rem; color: #cbd5e1;">

                    <span class="badge bg-dark text-white border" style="font-weight: 600; font-size: 0.70rem;">${escapeHtml((item.brand || '').toUpperCase())} ${escapeHtml(item.type || '')}</span>

                </td>

                <td style="text-align: center; vertical-align: middle; padding: 3px 4px; font-size: 0.76rem; color: #94a3b8;">

                    ${escapeHtml(item.supplier || '—')}

                </td>

                <td style="text-align: center; vertical-align: middle; padding: 3px 4px;">

                    ${stockBadge}

                </td>

                <td style="text-align: center; font-weight: 700; color: #00e676; vertical-align: middle; padding: 3px 4px; font-size: 0.82rem;">

                    ${item.sold_qty} шт

                </td>

                <td style="text-align: center; font-size: 0.78rem; vertical-align: middle; padding: 3px 4px;">

                    ${daysLeftHtml}

                </td>

                <td style="text-align: right; vertical-align: middle; padding: 3px 8px; line-height: 1.15;">

                    <div style="font-weight: 700; color: #ffffff; font-size: 0.82rem;">

                        ${formatCurrency(item.effective_cost)} сум

                    </div>

                    <div style="font-size: 0.70rem; color: #94a3b8;">

                        Розн: ${formatCurrency(item.price)} • <span style="color: ${marginColor}; font-weight: 700;">+${item.margin_pct}%</span>

                    </div>

                </td>

                <td style="text-align: center; background: rgba(0, 230, 118, 0.04); vertical-align: middle; padding: 3px 4px;">

                    <input type="number" min="0" max="9999" class="form-control form-control-sm text-center proc-qty-input" data-id="${item.id}" value="${item.recommended_qty}" title="${escapeHtml(item.calc_formula || '')}" style="width: 58px; height: 26px; margin: 0 auto; font-weight: 800; font-size: 0.90rem; color: #00e676; background: #0f172a; border: 1.5px solid rgba(0, 230, 118, 0.4); border-radius: 5px; padding: 1px 2px;">

                </td>

                <td style="text-align: right; font-weight: 800; color: #00b0ff; background: rgba(0, 176, 255, 0.04); vertical-align: middle; padding: 3px 8px; font-size: 0.84rem;">

                    <span id="proc-row-cost-${item.id}">${formatCurrency(item.estimated_cost)}</span> сум

                </td>

                <td style="text-align: center; vertical-align: middle; padding: 3px 4px;">

                    <button class="btn btn-sm btn-outline-success" onclick="restockProduct(${item.id}, '${escapeHtml(item.name).replace(/'/g, "\\'")}')" title="Быстро оприходовать" style="padding: 1px 6px; font-size: 0.72rem; height: 24px; line-height: 1; border-radius: 5px;">

                        ➕

                    </button>

                </td>

            </tr>

        `;

    });

    return rowsHtml;

}



function renderProcurementTable() {

    const tbody = document.getElementById('procurement-tbody-left');

    const pageInfo = document.getElementById('proc-page-info');

    const quickBtns = document.getElementById('proc-page-quick-btns');

    const totalCounter = document.getElementById('proc-total-sku-counter');

    const btnPrev = document.getElementById('btn-proc-prev-page');

    const btnNext = document.getElementById('btn-proc-next-page');



    if (!tbody) return;



    const totalItems = currentProcurementItems ? currentProcurementItems.length : 0;

    if (totalCounter) totalCounter.textContent = `Всего: ${totalItems} поз.`;



    if (totalItems === 0) {

        tbody.innerHTML = `

            <tr>

                <td colspan="12" class="text-center py-5 text-muted">

                    <div style="font-size: 2.2rem; margin-bottom: 8px;">🎉</div>

                    <div style="font-size: 1.05rem; font-weight: 600; color: #fff;">Все товары в достаточном количестве!</div>

                    <div style="font-size: 0.85rem; color: #8f9bb3; margin-top: 4px;">Нет активного дефицита или позиций, требующих закупки.</div>

                </td>

            </tr>

        `;

        if (pageInfo) pageInfo.textContent = 'Страница 1 из 1';

        if (quickBtns) quickBtns.innerHTML = '';

        if (btnPrev) btnPrev.disabled = true;

        if (btnNext) btnNext.disabled = true;

        return;

    }



    const totalPages = Math.max(1, Math.ceil(totalItems / currentProcPageSize));

    if (currentProcPage > totalPages) currentProcPage = totalPages;

    if (currentProcPage < 1) currentProcPage = 1;



    const startIdx = (currentProcPage - 1) * currentProcPageSize;

    const endIdx = Math.min(totalItems, startIdx + currentProcPageSize);

    const pageItems = currentProcurementItems.slice(startIdx, endIdx);



    tbody.innerHTML = buildProcurementRowsHtml(pageItems, startIdx);



    if (pageInfo) pageInfo.textContent = `Страница ${currentProcPage} из ${totalPages} (поз. ${startIdx + 1}–${endIdx})`;



    if (quickBtns) {

        let btnsHtml = '';

        let startPage = Math.max(1, currentProcPage - 4);

        let endPage = Math.min(totalPages, startPage + 8);

        if (endPage - startPage < 8) {

            startPage = Math.max(1, endPage - 8);

        }



        if (startPage > 1) {

            btnsHtml += `<button class="btn btn-sm btn-outline-secondary text-white" onclick="setProcPage(1)" style="padding: 1px 7px; font-size: 0.75rem; font-weight: 700; border-radius: 5px;">1</button><span class="text-muted" style="font-size: 0.7rem;">..</span>`;

        }



        for (let p = startPage; p <= endPage; p++) {

            const isCur = (p === currentProcPage);

            const btnClass = isCur ? 'btn btn-sm btn-primary active' : 'btn btn-sm btn-outline-secondary text-white';

            btnsHtml += `

                <button class="${btnClass}" onclick="setProcPage(${p})" style="padding: 1px 8px; font-size: 0.75rem; font-weight: 700; border-radius: 5px;">

                    ${p}

                </button>

            `;

        }



        if (endPage < totalPages) {

            btnsHtml += `<span class="text-muted" style="font-size: 0.7rem;">..</span><button class="btn btn-sm btn-outline-secondary text-white" onclick="setProcPage(${totalPages})" style="padding: 1px 7px; font-size: 0.75rem; font-weight: 700; border-radius: 5px;">${totalPages}</button>`;

        }



        quickBtns.innerHTML = btnsHtml;

    }



    if (btnPrev) btnPrev.disabled = (currentProcPage <= 1);

    if (btnNext) btnNext.disabled = (currentProcPage >= totalPages);



    // Attach row input listeners

    tbody.querySelectorAll('.proc-qty-input').forEach(input => {

        input.addEventListener('input', (e) => {

            const id = parseInt(e.target.getAttribute('data-id'));

            const val = parseInt(e.target.value) || 0;

            updateProcItemQty(id, val);

        });

    });



    // Attach row checkbox listeners

    tbody.querySelectorAll('.proc-item-checkbox').forEach(chk => {

        chk.addEventListener('change', (e) => {

            const id = parseInt(e.target.getAttribute('data-id'));

            if (e.target.checked) {

                currentProcSelectedIds.add(id);

            } else {

                currentProcSelectedIds.delete(id);

            }

            updateProcurementKPIDisplay();

        });

    });

}



function adjustProcItemQty(id, delta) {

    const item = currentProcurementItems.find(i => i.id === id);

    if (!item) return;

    const newQty = Math.max(0, (item.recommended_qty || 0) + delta);

    updateProcItemQty(id, newQty);

    const input = document.querySelector(`.proc-qty-input[data-id="${id}"]`);

    if (input) input.value = newQty;

}



function updateProcItemQty(id, newQty) {

    const item = currentProcurementItems.find(i => i.id === id);

    if (!item) return;

    item.recommended_qty = Math.max(0, newQty);

    item.estimated_cost = item.recommended_qty * (item.effective_cost || 0);

    item.estimated_retail = item.recommended_qty * (item.price || 0);



    const costEl = document.getElementById(`proc-row-cost-${id}`);

    if (costEl) costEl.textContent = formatCurrency(item.estimated_cost);



    updateProcurementKPIDisplay();

}



function showToastMessage(msg, isError = false, buttons = []) {

    let container = document.getElementById("toast-container-global");

    if (!container) {

        container = document.createElement("div");

        container.id = "toast-container-global";

        container.style.position = "fixed";

        container.style.bottom = "24px";

        container.style.right = "24px";

        container.style.zIndex = "999999";

        container.style.display = "flex";

        container.style.flexDirection = "column";

        container.style.gap = "10px";

        container.style.maxWidth = "480px";

        document.body.appendChild(container);

    }

    

    const toast = document.createElement("div");

    toast.style.background = isError ? "rgba(220, 38, 38, 0.95)" : "rgba(15, 23, 42, 0.95)";

    toast.style.border = isError ? "1px solid #ef4444" : "1px solid rgba(0, 230, 118, 0.4)";

    toast.style.color = "#ffffff";

    toast.style.padding = "12px 18px";

    toast.style.borderRadius = "12px";

    toast.style.boxShadow = "0 10px 25px rgba(0,0,0,0.5)";

    toast.style.fontSize = "0.92rem";

    toast.style.lineHeight = "1.4";

    toast.style.backdropFilter = "blur(12px)";

    toast.style.display = "flex";

    toast.style.flexDirection = "column";

    toast.style.gap = "8px";

    

    let buttonsHtml = '';

    if (buttons && buttons.length > 0) {

        buttonsHtml = `<div style="display: flex; gap: 8px; margin-top: 4px;">`;

        buttons.forEach((btn, bIdx) => {

            buttonsHtml += `<button type="button" class="btn btn-sm" id="toast-btn-${bIdx}" style="${btn.style || 'background: #1a73e8; color: white; border: none; padding: 4px 10px; border-radius: 6px; font-weight: 600; font-size: 0.8rem; cursor: pointer;'}">${btn.text}</button>`;

        });

        buttonsHtml += `</div>`;

    }

    

    toast.innerHTML = `

        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;">

            <div>${msg}</div>

            <button type="button" style="background: none; border: none; color: #94a3b8; font-size: 1.1rem; cursor: pointer; line-height: 1; padding: 0 4px;">&times;</button>

        </div>

        ${buttonsHtml}

    `;

    

    const closeBtn = toast.querySelector("button");

    if (closeBtn) closeBtn.onclick = () => toast.remove();

    

    if (buttons && buttons.length > 0) {

        buttons.forEach((btn, bIdx) => {

            const el = toast.querySelector(`#toast-btn-${bIdx}`);

            if (el && btn.onClick) {

                el.onclick = () => {

                    btn.onClick();

                    toast.remove();

                };

            }

        });

    }

    

    container.appendChild(toast);

    setTimeout(() => {

        if (toast.parentElement) toast.remove();

    }, 8000);

}



function showNotification(msg, isError = false) {

    showToastMessage(msg, isError);

}



async function copyProcurementToClipboard() {

    // Extract exactly the items currently shown on the active screen page

    const startIdx = (currentProcPage - 1) * currentProcPageSize;

    const endIdx = Math.min(currentProcurementItems.length, startIdx + currentProcPageSize);

    const currentPageItems = currentProcurementItems.slice(startIdx, endIdx);



    let selectedItems = currentPageItems.filter(i => currentProcSelectedIds.has(i.id));

    if (selectedItems.length === 0) {

        selectedItems = currentPageItems;

    }



    if (!selectedItems || selectedItems.length === 0) {

        showToastMessage('На текущей странице нет выбранных позиций', true);

        return;

    }



    const dateStr = new Date().toLocaleDateString('ru-RU');

    const timeStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

    

    let isSingleSupplier = (currentProcurementSupplier !== 'all' && currentProcurementSupplier.trim() !== '');

    let headerTitle = isSingleSupplier 

        ? `📋 ЗАКАЗ ДЛЯ ПОСТАВЩИКА: ${currentProcurementSupplier.toUpperCase()} (СТРАНИЦА ${currentProcPage})\n` 

        : `📋 ЗАКАЗ НА ЗАКУПКУ ТОВАРОВ (СТРАНИЦА ${currentProcPage})\n`;



    let text = `${headerTitle}`;

    text += `📅 Дата: ${dateStr} ${timeStr}\n`;

    text += `📄 Позиции: № ${startIdx + 1}–${endIdx} из ${currentProcurementItems.length}\n`;

    text += `----------------------------------------\n`;



    let totalUnits = 0;

    let totalBudget = 0;



    selectedItems.forEach((item, idx) => {

        const rowNumber = startIdx + idx + 1;

        const barcodeStr = item.barcode ? `[${item.barcode}] ` : '';

        const supplierPart = (!isSingleSupplier && item.supplier && item.supplier !== 'Не указан') ? ` (${item.supplier})` : '';

        const qty = (item.recommended_qty > 0) ? item.recommended_qty : (item.stock === 0 ? 1 : 0);

        const itemSum = qty * (item.effective_cost || item.cost_price || 0);

        

        text += `${rowNumber}. ${barcodeStr}${item.name}${supplierPart} — ${qty} шт.`;

        if (item.effective_cost > 0) {

            text += ` x ${formatCurrency(item.effective_cost)} = ${formatCurrency(itemSum)} сум`;

        }

        text += ` (Ост: ${item.stock} шт)\n`;

        totalUnits += qty;

        totalBudget += itemSum;

    });



    text += `----------------------------------------\n`;

    text += `📦 ВСЕГО ПО СТРАНИЦЕ: ${totalUnits} шт. (${selectedItems.length} позиций)\n`;

    if (totalBudget > 0) {

        text += `💰 СУММА К ЗАКУПКЕ: ${formatCurrency(totalBudget)} сум\n`;

    }



    // 1. Copy text to clipboard

    try {

        if (navigator.clipboard && navigator.clipboard.writeText) {

            navigator.clipboard.writeText(text).catch(() => {});

        }

    } catch (clipErr) {

        console.warn('Clipboard write error:', clipErr);

    }



    // 2. Generate Color PDF Report for Current Page & Save to Desktop

    showToastMessage(`⏳ Формирование цветного PDF страницы ${currentProcPage}...`);

    try {

        const res = await fetch('/api/procurement/export-pdf', {

            method: 'POST',

            headers: { 'Content-Type': 'application/json' },

            body: JSON.stringify({

                items: selectedItems,

                supplier: currentProcurementSupplier,

                page_number: currentProcPage,

                start_index: startIdx

            })

        });

        const data = await res.json();

        if (data.success) {

            playSuccessBeep();

            

            // Direct browser download trigger via Blob as additional safety backup

            if (data.pdf_base64) {

                try {

                    const binaryString = atob(data.pdf_base64);

                    const bytes = new Uint8Array(binaryString.length);

                    for (let i = 0; i < binaryString.length; i++) {

                        bytes[i] = binaryString.charCodeAt(i);

                    }

                    const blob = new Blob([bytes], { type: 'application/pdf' });

                    const downloadUrl = window.URL.createObjectURL(blob);

                    const a = document.createElement('a');

                    a.href = downloadUrl;

                    a.download = data.filename || `Zakaz_Zakupka_${new Date().toISOString().slice(0, 10)}.pdf`;

                    document.body.appendChild(a);

                    a.click();

                    setTimeout(() => {

                        try {

                            document.body.removeChild(a);

                            window.URL.revokeObjectURL(downloadUrl);

                        } catch (e) {}

                    }, 1000);

                } catch (blobErr) {

                    console.warn("Direct blob download error:", blobErr);

                }

            }

            

            const filename = data.filename || 'ведомость.pdf';

            

            showToastMessage(

                `✅ <b>Текст скопирован для Telegram!</b><br>📄 PDF сохранен на Рабочий стол: <b style="color: #00e676;">${filename}</b>`,

                false,

                [

                    {

                        text: '📄 Открыть PDF',

                        style: 'background: #00c853; color: black; border: none; padding: 4px 10px; border-radius: 6px; font-weight: bold; font-size: 0.8rem; cursor: pointer;',

                        onClick: () => {

                            fetch('/api/system/open-file', {

                                method: 'POST',

                                headers: { 'Content-Type': 'application/json' },

                                body: JSON.stringify({ filepath: data.filepath })

                            });

                        }

                    },

                    {

                        text: '📂 Показать в папке',

                        style: 'background: rgba(255,255,255,0.15); color: white; border: 1px solid rgba(255,255,255,0.3); padding: 4px 10px; border-radius: 6px; font-weight: 600; font-size: 0.8rem; cursor: pointer;',

                        onClick: () => {

                            fetch('/api/system/open-folder', {

                                method: 'POST',

                                headers: { 'Content-Type': 'application/json' },

                                body: JSON.stringify({ filepath: data.filepath })

                            });

                        }

                    }

                ]

            );

        } else {

            playErrorBuzz();

            showToastMessage(`⚠️ Текст скопирован в буфер, но произошла ошибка генерации PDF: ${data.message || 'Ошибка'}`, true);

        }

    } catch (err) {

        playErrorBuzz();

        console.error('PDF export error:', err);

        showToastMessage('✅ Текст заказа скопирован для отправки в Telegram/WhatsApp!');

    }

}



// Dedicated Export PDF button handler

async function exportProcurementPDF() {

    await copyProcurementToClipboard();

}



// Export Procurement to CSV

function exportProcurementCSV() {

    const items = currentProcurementItems.filter(i => currentProcSelectedIds.has(i.id));

    if (items.length === 0) {

        showNotification('Нет данных для экспорта', true);

        return;

    }



    let csvContent = 'data:text/csv;charset=utf-8,\uFEFF';

    csvContent += ['№', 'Штрихкод', 'Наименование', 'Категория', 'Бренд', 'Поставщик', 'Остаток (шт)', 'Продано за 30д (шт)', 'Хватит на (дн)', 'Цена закупа (сум)', 'К заказу (шт)', 'Сумма закупа (сум)'].join(';') + '\n';



    items.forEach((item, idx) => {

        const rowData = [

            idx + 1,

            `"${(item.barcode || '').replace(/"/g, '""')}"`,

            `"${(item.name || '').replace(/"/g, '""')}"`,

            `"${(item.type || '').replace(/"/g, '""')}"`,

            `"${(item.brand || '').replace(/"/g, '""')}"`,

            `"${(item.supplier || '').replace(/"/g, '""')}"`,

            item.stock,

            item.sold_qty,

            item.days_left,

            item.effective_cost,

            item.recommended_qty,

            item.estimated_cost

        ];

        csvContent += rowData.join(';') + '\n';

    });



    const encodedUri = encodeURI(csvContent);

    const link = document.createElement('a');

    link.setAttribute('href', encodedUri);

    link.setAttribute('download', `procurement_order_${new Date().toISOString().slice(0, 10)}.csv`);

    document.body.appendChild(link);

    link.click();

    document.body.removeChild(link);



    showNotification('📥 Ведомость закупа успешно экспортирована в CSV');

}



// =========================================================================

// 2. PROCUREMENT PRINTING SYSTEM (A4 BLANK & 80MM THERMAL RECEIPT)

// =========================================================================



function openProcurementPrintModal() {

    const selectedItems = currentProcurementItems.filter(i => currentProcSelectedIds.has(i.id) && i.recommended_qty > 0);

    if (selectedItems.length === 0) {

        showNotification('Выберите хотя бы один товар с количеством к заказу > 0', true);

        return;

    }



    const modal = document.getElementById('modal-print-procurement');

    if (!modal) return;



    renderPrintProcurementSheet();

    modal.style.display = 'flex'; modal.classList.add('active');

}



function renderPrintProcurementSheet() {

    const container = document.getElementById('print-procurement-sheet');

    const summaryText = document.getElementById('print-proc-summary-text');

    if (!container) return;



    const selectedItems = currentProcurementItems.filter(i => currentProcSelectedIds.has(i.id) && i.recommended_qty > 0);

    const dateStr = new Date().toLocaleDateString('ru-RU');

    const timeStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });



    let totalUnits = 0;

    let totalBudget = 0;

    selectedItems.forEach(i => {

        totalUnits += i.recommended_qty;

        totalBudget += (i.recommended_qty * (i.effective_cost || 0));

    });



    if (summaryText) {

        summaryText.textContent = `${selectedItems.length} поз. / ${totalUnits} шт. / ${formatCurrency(totalBudget)} сум`;

    }



    const supplierFilterName = currentProcurementSupplier !== 'all' ? currentProcurementSupplier.toUpperCase() : 'Все поставщики';



    if (currentPrintDocFormat === 'receipt') {

        // --- 80mm THERMAL RECEIPT FORMAT ---

        let itemsHtml = '';

        selectedItems.forEach((item, idx) => {

            const sum = item.recommended_qty * (item.effective_cost || 0);

            itemsHtml += `

                <div style="margin-bottom: 8px; padding-bottom: 6px; border-bottom: 1px dashed #cbd5e1;">

                    <div style="font-weight: bold; font-size: 13px;">[ ] ${idx + 1}. ${escapeHtml(item.name)}</div>

                    <div style="font-size: 11px; color: #475569; display: flex; justify-content: space-between; margin-top: 2px;">

                        <span>ШК: ${item.barcode || '—'} (Ост: ${item.stock})</span>

                        <span style="font-weight: bold; font-size: 13px; color: #000;">Заказ: ${item.recommended_qty} шт.</span>

                    </div>

                    ${item.effective_cost > 0 ? `<div style="font-size: 11px; text-align: right; color: #334155;">${formatCurrency(item.effective_cost)} × ${item.recommended_qty} = <b>${formatCurrency(sum)} сум</b></div>` : ''}

                </div>

            `;

        });



        container.innerHTML = `

            <div style="max-width: 320px; margin: 0 auto; font-size: 12px; line-height: 1.4; color: #000;">

                <div style="text-align: center; border-bottom: 2px dashed #000; padding-bottom: 8px; margin-bottom: 10px;">

                    <h2 style="margin: 0; font-size: 16px; font-weight: 900; text-transform: uppercase;">ВЕДОМОСТЬ ЗАКУПА</h2>

                    <div style="font-size: 11px; color: #475569; margin-top: 3px;">Дата: ${dateStr} ${timeStr}</div>

                    <div style="font-size: 12px; font-weight: bold; margin-top: 2px;">Поставщик: ${escapeHtml(supplierFilterName)}</div>

                </div>



                <div style="margin-bottom: 12px;">

                    ${itemsHtml}

                </div>



                <div style="border-top: 2px solid #000; padding-top: 8px; font-size: 13px;">

                    <div style="display: flex; justify-content: space-between; font-weight: bold;">

                        <span>ВСЕГО ПОЗИЦИЙ:</span>

                        <span>${selectedItems.length}</span>

                    </div>

                    <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 14px; margin-top: 3px;">

                        <span>ВСЕГО ШТУК:</span>

                        <span>${totalUnits} шт.</span>

                    </div>

                    <div style="display: flex; justify-content: space-between; font-weight: 900; font-size: 14px; margin-top: 4px; border-top: 1px dashed #000; padding-top: 4px;">

                        <span>ИТОГО СУММА:</span>

                        <span>${formatCurrency(totalBudget)} сум</span>

                    </div>

                </div>



                <div style="margin-top: 25px; border-top: 1px solid #94a3b8; padding-top: 10px; font-size: 11px; text-align: center;">

                    Подпись: ______________________

                </div>

            </div>

        `;

    } else {

        // --- A4 STANDARD BLANK FORMAT ---

        let rowsHtml = '';

        selectedItems.forEach((item, idx) => {

            const sum = item.recommended_qty * (item.effective_cost || 0);

            rowsHtml += `

                <tr style="border-bottom: 1px solid #cbd5e1;">

                    <td style="text-align: center; font-weight: bold; padding: 6px 4px;">${idx + 1}</td>

                    <td style="text-align: center; font-size: 14px; font-weight: bold; padding: 6px 4px;">[ &nbsp; ]</td>

                    <td style="font-family: monospace; font-size: 11px; padding: 6px 4px;">${escapeHtml(item.barcode || '—')}</td>

                    <td style="font-weight: 600; padding: 6px 6px;">

                        ${escapeHtml(item.name)}

                        ${item.unique_suffix ? `<br><small style="color: #64748b;">${escapeHtml(item.unique_suffix)}</small>` : ''}

                    </td>

                    <td style="font-size: 11px; color: #475569; padding: 6px 4px;">${escapeHtml(item.brand ? item.brand.toUpperCase() : '—')}</td>

                    <td style="font-size: 11px; color: #475569; padding: 6px 4px;">${escapeHtml(item.supplier || '—')}</td>

                    <td style="text-align: center; font-weight: 600; padding: 6px 4px; ${item.stock === 0 ? 'color: #dc2626;' : ''}">${item.stock} шт</td>

                    <td style="text-align: center; font-size: 14px; font-weight: 900; background: #f1f5f9; padding: 6px 6px; border: 1.5px solid #0f172a;">${item.recommended_qty} шт</td>

                    <td style="text-align: right; font-size: 12px; padding: 6px 6px;">${formatCurrency(item.effective_cost)} сум</td>

                    <td style="text-align: right; font-size: 12px; font-weight: bold; padding: 6px 6px;">${formatCurrency(sum)} сум</td>

                </tr>

            `;

        });



        container.innerHTML = `

            <div style="color: #000; font-family: Arial, sans-serif;">

                <!-- Header -->

                <div style="display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 16px;">

                    <div>

                        <h1 style="margin: 0; font-size: 20px; font-weight: 900; letter-spacing: -0.5px; text-transform: uppercase;">ВЕДОМОСТЬ / ЗАКАЗ НА ЗАКУПКУ ТОВАРОВ</h1>

                        <div style="font-size: 12px; color: #475569; margin-top: 4px;">

                            CRM Система складского учета • Реестр пополнения остатков

                        </div>

                    </div>

                    <div style="text-align: right; font-size: 12px;">

                        <div><b>Дата:</b> ${dateStr} ${timeStr}</div>

                        <div><b>Поставщик:</b> <span style="text-decoration: underline;">${escapeHtml(supplierFilterName)}</span></div>

                    </div>

                </div>



                <!-- Table -->

                <table style="width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 20px;">

                    <thead>

                        <tr style="background: #f8fafc; border-top: 1px solid #0f172a; border-bottom: 2px solid #0f172a; font-weight: 800; font-size: 11px; text-transform: uppercase;">

                            <th style="width: 30px; text-align: center; padding: 8px 4px;">№</th>

                            <th style="width: 35px; text-align: center; padding: 8px 4px;">Факт</th>

                            <th style="width: 80px; text-align: left; padding: 8px 4px;">Штрихкод</th>

                            <th style="text-align: left; padding: 8px 6px;">Наименование товара</th>

                            <th style="width: 70px; text-align: left; padding: 8px 4px;">Бренд</th>

                            <th style="width: 80px; text-align: left; padding: 8px 4px;">Поставщик</th>

                            <th style="width: 60px; text-align: center; padding: 8px 4px;">Остаток</th>

                            <th style="width: 80px; text-align: center; padding: 8px 6px; background: #e2e8f0; color: #000;">К закупу</th>

                            <th style="width: 85px; text-align: right; padding: 8px 6px;">Цена закупа</th>

                            <th style="width: 95px; text-align: right; padding: 8px 6px;">Сумма</th>

                        </tr>

                    </thead>

                    <tbody>

                        ${rowsHtml}

                    </tbody>

                    <tfoot>

                        <tr style="border-top: 2px solid #0f172a; font-weight: 900; background: #f8fafc; font-size: 13px;">

                            <td colspan="6" style="padding: 10px 8px; text-align: right;">ИТОГО К ЗАКУПКЕ:</td>

                            <td style="text-align: center; padding: 10px 4px;">—</td>

                            <td style="text-align: center; padding: 10px 6px; font-size: 14px; background: #e2e8f0; border: 1.5px solid #0f172a;">${totalUnits} шт</td>

                            <td style="text-align: right; padding: 10px 6px;">—</td>

                            <td style="text-align: right; padding: 10px 6px; font-size: 14px; color: #000;">${formatCurrency(totalBudget)} сум</td>

                        </tr>

                    </tfoot>

                </table>



                <!-- Summary & Signature Block -->

                <div style="display: flex; justify-content: space-between; align-items: flex-end; margin-top: 35px; padding-top: 15px; border-top: 1px dashed #cbd5e1; font-size: 12px;">

                    <div>

                        <div>Всего наименований: <b>${selectedItems.length}</b>, на общее количество <b>${totalUnits} шт.</b></div>

                        <div style="margin-top: 4px;">Ориентировочная сумма к оплате: <b>${formatCurrency(totalBudget)} сум</b></div>

                    </div>

                    <div style="display: flex; gap: 40px;">

                        <div>

                            Заказ сформировал: ____________________

                        </div>

                        <div>

                            Товар принял / Поставщик: ____________________

                        </div>

                    </div>

                </div>

            </div>

        `;

    }

}



function triggerExecuteProcurementPrint() {

    const sheetEl = document.getElementById('print-procurement-sheet');

    if (!sheetEl) return;



    const htmlContent = sheetEl.innerHTML;



    // Create a dedicated hidden iframe to print cleanly without touching the page's label styles

    let iframe = document.getElementById('procurement-print-iframe');

    if (!iframe) {

        iframe = document.createElement('iframe');

        iframe.id = 'procurement-print-iframe';

        iframe.style.position = 'fixed';

        iframe.style.right = '0';

        iframe.style.bottom = '0';

        iframe.style.width = '0';

        iframe.style.height = '0';

        iframe.style.border = 'none';

        document.body.appendChild(iframe);

    }



    const doc = iframe.contentWindow.document;

    doc.open();

    doc.write(`

        <!DOCTYPE html>

        <html>

        <head>

            <title>Ведомость закупа</title>

            <style>

                @page {

                    size: ${currentPrintDocFormat === 'receipt' ? '80mm auto' : 'A4 portrait'};

                    margin: ${currentPrintDocFormat === 'receipt' ? '4mm' : '10mm'};

                }

                body {

                    margin: 0;

                    padding: ${currentPrintDocFormat === 'receipt' ? '0' : '10px'};

                    background: #ffffff !important;

                    color: #000000 !important;

                    font-family: Arial, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;

                    -webkit-print-color-adjust: exact;

                    print-color-adjust: exact;

                }

                table {

                    width: 100%;

                    border-collapse: collapse;

                }

                th, td {

                    color: #000000 !important;

                }

            </style>

        </head>

        <body>

            ${htmlContent}

        </body>

        </html>

    `);

    doc.close();



    setTimeout(() => {

        iframe.contentWindow.focus();

        iframe.contentWindow.print();

    }, 250);

}



// =========================================================================

// 3. CASE PURCHASE HEATMAP MATRIX & INFOGRAPHICS

// =========================================================================



// Load data from backend

async function loadCaseMatrixAnalytics() {

    const leadDaysInput = document.getElementById('case-matrix-lead-days');

    const safetyRatioInput = document.getElementById('case-matrix-safety-ratio');

    const leadDays = leadDaysInput ? parseInt(leadDaysInput.value) || 14 : 14;

    const safetyRatio = safetyRatioInput ? parseFloat(safetyRatioInput.value) || 1.2 : 1.2;



    const tbody = document.getElementById('case-matrix-tbody');

    if (tbody) {

        tbody.innerHTML = `

            <tr>

                <td colspan="15" class="text-center py-4 text-muted">

                    <div class="spinner-border text-primary mb-2" role="status"></div>

                    <div>Формирование матрицы спроса и расчет рекомендаций...</div>

                </td>

            </tr>

        `;

    }



    try {

        const url = `/api/analytics/cases-purchase-matrix?days=${currentCaseDays}&category=${encodeURIComponent(currentCaseCategory)}&brand=${encodeURIComponent(currentCaseBrand)}&model=${encodeURIComponent(currentCaseModel)}&lead_time_days=${leadDays}&safety_ratio=${safetyRatio}&limit=0`;

        const res = await fetch(url);

        const data = await res.json();



        if (!data.success) {

            if (tbody) tbody.innerHTML = `<tr><td colspan="15" class="text-center text-danger py-3">${data.message || 'Ошибка загрузки данных'}</td></tr>`;

            return;

        }



        currentCaseMatrixRaw = data;



        // 1. Update KPI Summary

        const kpi = data.kpi || {};

        const kpiSold = document.getElementById('case-kpi-total-sold');

        const kpiRev = document.getElementById('case-kpi-total-rev');

        const kpiModel = document.getElementById('case-kpi-top-model');

        const kpiRec = document.getElementById('case-kpi-total-rec');



        if (kpiSold) kpiSold.textContent = `${(kpi.total_sold || 0).toLocaleString()} шт`;

        if (kpiRev) kpiRev.textContent = `${Math.round(kpi.total_revenue || 0).toLocaleString()} сум`;

        if (kpiModel) kpiModel.textContent = kpi.top_model ? `${kpi.top_model.name} (${kpi.top_model.qty} шт)` : '--';

        if (kpiRec) kpiRec.textContent = `${(kpi.total_recommended || 0).toLocaleString()} шт`;



        // 2. Populate Category & Brands Filter dropdowns

        const catSelect = document.getElementById('case-matrix-category-filter');

        if (catSelect && data.categories && catSelect.options.length <= 1) {

            catSelect.innerHTML = '<option value="all">Все категории</option>';

            data.categories.forEach(c => {

                if (c !== 'all' && c.trim()) {

                    const opt = document.createElement('option');

                    opt.value = c;

                    opt.textContent = c.charAt(0).toUpperCase() + c.slice(1);

                    catSelect.appendChild(opt);

                }

            });

            catSelect.value = currentCaseCategory;

        }



        const brandSelect = document.getElementById('case-matrix-brand-filter');

        if (brandSelect && data.brands && brandSelect.options.length <= 1) {

            brandSelect.innerHTML = '<option value="all">Все бренды</option>';

            data.brands.forEach(b => {

                if (b !== 'all' && b.trim()) {

                    const opt = document.createElement('option');

                    opt.value = b;

                    opt.textContent = b.toUpperCase();

                    brandSelect.appendChild(opt);

                }

            });

            brandSelect.value = currentCaseBrand;

        }



        // 3. Populate Dynamic Model Filter dropdown

        const modelSelect = document.getElementById('case-matrix-model-filter');

        if (modelSelect && data.models) {

            const savedModel = currentCaseModel;

            modelSelect.innerHTML = '<option value="all">📱 Все модели</option>';

            data.models.forEach(m => {

                if (m !== 'all' && m.trim()) {

                    const opt = document.createElement('option');

                    opt.value = m;

                    opt.textContent = m;

                    modelSelect.appendChild(opt);

                }

            });

            if (Array.from(modelSelect.options).some(o => o.value === savedModel)) {

                modelSelect.value = savedModel;

            } else {

                currentCaseModel = 'all';

                modelSelect.value = 'all';

            }

        }



        // 4. Render Infographics

        renderCaseNestedDonut(data.charts ? data.charts.nested_donut : null);

        renderCaseStackedBar(data.charts ? data.charts.stacked_bar : null, currentCaseBarMode);

        renderCaseHeatmapTable();



    } catch (err) {

        console.error('Error in loadCaseMatrixAnalytics:', err);

        if (tbody) tbody.innerHTML = `<tr><td colspan="15" class="text-center text-danger py-3">Сетевая ошибка при загрузке аналитики</td></tr>`;

    }

}



// 1. Render Nested Donut Chart (Chart.js / ApexCharts)

function renderCaseNestedDonut(donutData) {

    const container = document.getElementById('chart-cases-nested-donut');

    if (!container) return;



    container.innerHTML = '<canvas id="canvas-cases-nested-donut" style="max-height: 380px;"></canvas>';

    const canvas = document.getElementById('canvas-cases-nested-donut');

    if (!canvas) return;



    if (caseNestedDonutChartInstance) {

        caseNestedDonutChartInstance.destroy();

        caseNestedDonutChartInstance = null;

    }



    if (!donutData || !donutData.inner || donutData.inner.length === 0) {

        container.innerHTML = '<div class="text-muted text-center py-5">Нет данных по продажам за выбранный период</div>';

        return;

    }



    const innerLabels = donutData.inner.map(item => item.name);

    const innerValues = donutData.inner.map(item => item.value);

    const innerColors = donutData.inner.map(item => item.color || '#206bc4');



    const outerLabels = donutData.outer.map(item => item.name);

    const outerValues = donutData.outer.map(item => item.value);



    // Generate harmonized lighter/darker shades for outer slices based on their parent model

    const outerColors = donutData.outer.map(item => {

        const parent = donutData.inner.find(m => m.name === item.model);

        return parent ? parent.color : '#4299e1';

    });



    const ctx = canvas.getContext('2d');

    caseNestedDonutChartInstance = new Chart(ctx, {

        type: 'doughnut',

        data: {

            datasets: [

                // Outer Ring: Types breakdown

                {

                    label: 'Типы чехлов',

                    data: outerValues,

                    labels: outerLabels,

                    backgroundColor: outerColors,

                    borderWidth: 1,

                    borderColor: '#111827',

                    weight: 1.3

                },

                // Inner Ring: Models

                {

                    label: 'Модели телефонов',

                    data: innerValues,

                    labels: innerLabels,

                    backgroundColor: innerColors,

                    borderWidth: 2,

                    borderColor: '#111827',

                    weight: 0.9

                }

            ]

        },

        options: {

            responsive: true,

            maintainAspectRatio: false,

            cutout: '45%',

            plugins: {

                legend: {

                    display: true,

                    position: 'bottom',

                    labels: {

                        color: '#a0aec0',

                        boxWidth: 12,

                        padding: 10,

                        font: { size: 11, family: 'Inter, sans-serif' },

                        generateLabels: function() {

                            return innerLabels.map((label, idx) => ({

                                text: `${label} (${innerValues[idx]} шт)`,

                                fillStyle: innerColors[idx],

                                hidden: false,

                                index: idx

                            }));

                        }

                    }

                },

                tooltip: {

                    backgroundColor: 'rgba(15, 23, 42, 0.95)',

                    titleColor: '#ffffff',

                    bodyColor: '#e2e8f0',

                    borderColor: 'rgba(255, 255, 255, 0.1)',

                    borderWidth: 1,

                    padding: 10,

                    callbacks: {

                        title: function(items) {

                            if (!items || !items.length) return '';

                            const item = items[0];

                            const dsIndex = item.datasetIndex;

                            if (dsIndex === 1) {

                                return `📱 Модель: ${innerLabels[item.dataIndex]}`;

                            } else {

                                return `🎨 ${outerLabels[item.dataIndex]}`;

                            }

                        },

                        label: function(item) {

                            const val = item.raw || 0;

                            const total = innerValues.reduce((a, b) => a + b, 0);

                            const pct = total > 0 ? ((val / total) * 100).toFixed(1) : 0;

                            return ` Продано: ${val} шт (${pct}% от топа)`;

                        }

                    }

                }

            },

            animation: {

                animateScale: true,

                animateRotate: true

            }

        }

    });

}



// 2. Render Stacked / Grouped Bar Chart (ApexCharts)

function renderCaseStackedBar(barData, mode = 'stacked') {

    const container = document.getElementById('chart-cases-stacked-bar');

    if (!container) return;



    if (caseStackedBarChartInstance) {

        caseStackedBarChartInstance.destroy();

        caseStackedBarChartInstance = null;

    }



    if (!barData || !barData.categories || barData.categories.length === 0 || !barData.series || barData.series.length === 0) {

        container.innerHTML = '<div class="text-muted text-center py-5">Нет данных для построения гистограммы</div>';

        return;

    }



    const isStacked = (mode === 'stacked');



    const options = {

        series: barData.series,

        chart: {

            type: 'bar',

            height: 380,

            stacked: isStacked,

            background: 'transparent',

            toolbar: { show: true, tools: { download: true, zoom: false, pan: false } },

            animations: { enabled: true, easing: 'easeinout', speed: 600 }

        },

        theme: { mode: 'dark' },

        colors: ['#00e676', '#00b0ff', '#ffd600', '#ff5252', '#7c4dff', '#ff007f', '#00f0ff', '#ff9100', '#20c997'],

        plotOptions: {

            bar: {

                horizontal: false,

                columnWidth: isStacked ? '50%' : '75%',

                borderRadius: 4,

                dataLabels: {

                    total: {

                        enabled: isStacked,

                        style: { color: '#ffffff', fontSize: '11px', fontWeight: 700 },

                        formatter: (val) => val > 0 ? val : ''

                    }

                }

            }

        },

        dataLabels: {

            enabled: false

        },

        stroke: {

            show: true,

            width: 1,

            colors: ['#111827']

        },

        xaxis: {

            categories: barData.categories,

            labels: {

                style: { colors: '#94a3b8', fontSize: '11px', fontFamily: 'Inter, sans-serif' },

                rotate: -45,

                trim: true

            },

            axisBorder: { color: 'rgba(255,255,255,0.1)' },

            axisTicks: { color: 'rgba(255,255,255,0.1)' }

        },

        yaxis: {

            title: { text: 'Продано (шт)', style: { color: '#94a3b8', fontSize: '12px' } },

            labels: { style: { colors: '#94a3b8' } }

        },

        grid: {

            borderColor: 'rgba(255, 255, 255, 0.06)',

            strokeDashArray: 4

        },

        legend: {

            position: 'top',

            horizontalAlign: 'right',

            labels: { colors: '#cbd5e1' },

            fontSize: '11px'

        },

        tooltip: {

            theme: 'dark',

            y: {

                formatter: function (val) {

                    return val + " шт";

                }

            }

        }

    };



    container.innerHTML = '';

    caseStackedBarChartInstance = new ApexCharts(container, options);

    caseStackedBarChartInstance.render();

}



// 3. Render Heatmap Matrix Table

function renderCaseHeatmapTable() {

    if (!currentCaseMatrixRaw || !currentCaseMatrixRaw.matrix) return;



    const thead = document.getElementById('case-matrix-thead');

    const tbody = document.getElementById('case-matrix-tbody');

    if (!thead || !tbody) return;



    const columns = currentCaseMatrixRaw.matrix.columns || [];

    let rows = currentCaseMatrixRaw.matrix.rows || [];



    // Filter by search query

    if (currentCaseSearchQuery) {

        const q = currentCaseSearchQuery.toLowerCase();

        rows = rows.filter(r => (r.model && r.model.toLowerCase().includes(q)) || (r.brand && r.brand.toLowerCase().includes(q)));

    }



    // Filter by status

    if (currentCaseStatusFilter !== 'all') {

        rows = rows.filter(r => r.status === currentCaseStatusFilter);

    }



    // Render Table Header

    let theadHtml = `

        <tr>

            <th style="min-width: 170px;">📱 Модель / Товар</th>

            <th>Бренд</th>

    `;

    columns.forEach(col => {

        theadHtml += `<th class="text-center" style="min-width: 75px;" title="${col}">${col}</th>`;

    });

    theadHtml += `

            <th class="text-center" style="color: #ffd600; background: rgba(255, 214, 0, 0.1);">Занесено</th>

            <th class="text-center" style="color: #00e676; background: rgba(0, 230, 118, 0.1);">Продано</th>

            <th class="text-center" style="color: #00b0ff; background: rgba(0, 176, 255, 0.1);">Остаток</th>

            <th class="text-center" style="color: #ff5252; background: rgba(255, 82, 82, 0.1);">Рекомендация</th>

            <th class="text-center">Статус</th>

            <th class="text-center">Действие</th>

        </tr>

    `;

    thead.innerHTML = theadHtml;



    // Render Table Body

    if (rows.length === 0) {

        tbody.innerHTML = `<tr><td colspan="${columns.length + 8}" class="text-center py-4 text-muted">Ничего не найдено по текущим фильтрам</td></tr>`;

        return;

    }



    let tbodyHtml = '';

    rows.forEach(r => {

        let statusBadge = '';

        if (r.status === 'urgent') {

            statusBadge = '<span class="badge bg-danger text-white" style="font-size: 0.72rem;">🔴 Срочно</span>';

        } else if (r.status === 'replenish') {

            statusBadge = '<span class="badge bg-warning text-dark" style="font-size: 0.72rem;">🟡 Докупить</span>';

        } else if (r.status === 'ok') {

            statusBadge = '<span class="badge bg-success text-white" style="font-size: 0.72rem;">🟢 В норме</span>';

        } else {

            statusBadge = '<span class="badge bg-secondary text-white" style="font-size: 0.72rem;">⚪ Избыток</span>';

        }



        const brandBadge = r.brand === 'apple' ? '<span class="badge bg-dark text-white border">Apple</span>' :

                           r.brand === 'samsung' ? '<span class="badge bg-blue-lt">Samsung</span>' :

                           r.brand === 'xiaomi' ? '<span class="badge bg-orange-lt">Xiaomi</span>' :

                           `<span class="badge bg-secondary-lt">${r.brand}</span>`;



        tbodyHtml += `

            <tr>

                <td style="font-weight: 700; color: #ffffff;">

                    ${r.model}

                </td>

                <td>${brandBadge}</td>

        `;



        // Render dynamic cell per case type

        columns.forEach(col => {

            const cell = (r.cells && r.cells[col]) ? r.cells[col] : { sold: 0, stock: 0, existed: false };

            const sold = cell.sold || 0;

            const stock = cell.stock || 0;

            const existed = cell.existed !== false;



            if (!existed) {

                // Non-existent combination for this model

                tbodyHtml += `

                    <td class="text-center" style="opacity: 0.25; color: #64748b; font-size: 0.75rem;">

                        —

                    </td>

                `;

            } else {

                let heatClass = 'case-cell-zero';

                if (sold >= 4) {

                    heatClass = 'case-cell-hit';

                } else if (sold >= 2) {

                    heatClass = 'case-cell-high';

                } else if (sold === 1) {

                    heatClass = 'case-cell-med';

                }



                tbodyHtml += `

                    <td>

                        <div class="case-cell-box ${heatClass}" title="${r.model} (${col}) - Продано: ${sold} шт, Остаток: ${stock} шт">

                            <span class="case-cell-sold">${sold > 0 ? sold : '-'}</span>

                            <span class="case-cell-stock">📦 ${stock}</span>

                        </div>

                    </td>

                `;

            }

        });



        // Summary columns

        const recDisplay = r.recommended_qty > 0 

            ? `<span style="font-size: 1.1rem; font-weight: 800; color: #ff5252;">+${r.recommended_qty} шт</span>` 

            : `<span class="text-muted" style="font-size: 0.85rem;">0 шт</span>`;



        const initQty = r.initial_qty || (r.stock + r.sold_qty);



        tbodyHtml += `

                <td class="text-center font-weight-bold" style="color: #ffd600; font-size: 0.95rem; background: rgba(255, 214, 0, 0.05);">${initQty}</td>

                <td class="text-center font-weight-bold" style="color: #00e676; font-size: 0.95rem; background: rgba(0, 230, 118, 0.05);">${r.sold_qty}</td>

                <td class="text-center font-weight-bold" style="color: #00b0ff; font-size: 0.95rem; background: rgba(0, 176, 255, 0.05);">${r.stock}</td>

                <td class="text-center" style="background: rgba(255, 82, 82, 0.06);">${recDisplay}</td>

                <td class="text-center">${statusBadge}</td>

                <td class="text-center">

                    <button class="btn btn-xs btn-outline-primary" onclick="quickAddCasePurchase('${r.model.replace(/'/g, "\\'")}', ${r.recommended_qty})" style="font-size: 0.7rem; padding: 2px 8px; border-radius: 6px;">

                        ➕ Заказ

                    </button>

                </td>

            </tr>

        `;

    });



    tbody.innerHTML = tbodyHtml;

}



// Quick action to add purchase

function quickAddCasePurchase(modelName, recQty) {

    showTab('tab-finance');

    showNotification(`Формирование закупки для модели: ${modelName} (${recQty > 0 ? recQty : 5} шт)`);

}



// Copy Purchase List to Clipboard

function copyCasePurchaseList() {

    if (!currentCaseMatrixRaw || !currentCaseMatrixRaw.matrix) {

        showNotification('Нет данных для копирования', true);

        return;

    }



    const rows = currentCaseMatrixRaw.matrix.rows || [];

    const urgentItems = rows.filter(r => r.recommended_qty > 0);



    if (urgentItems.length === 0) {

        showNotification('Все позиции в достатке, закупка не требуется', false);

        return;

    }



    const dateStr = new Date().toLocaleDateString('ru-RU');

    let text = `📋 СПИСОК ЗАКУПА ТОВАРОВ (${dateStr}):\n`;

    text += `Период расчета: ${currentCaseDays === 0 ? 'За всё время' : currentCaseDays + ' дней'}\n\n`;



    let totalUnits = 0;

    urgentItems.forEach((r, idx) => {

        text += `${idx + 1}. [${r.brand.toUpperCase()}] ${r.model}: +${r.recommended_qty} шт (Продано: ${r.sold_qty}, На складе: ${r.stock})\n`;

        totalUnits += r.recommended_qty;

    });



    text += `\nИТОГО К ЗАКУПУ: ${totalUnits} шт.`;



    if (navigator.clipboard) {

        navigator.clipboard.writeText(text).then(() => {

            showNotification('✅ Список закупа скопирован в буфер обмена!');

        }).catch(() => {

            prompt('Скопируйте список закупа:', text);

        });

    } else {

        prompt('Скопируйте список закупа:', text);

    }

}



// Export Matrix to CSV

function exportCaseMatrixCSV() {

    if (!currentCaseMatrixRaw || !currentCaseMatrixRaw.matrix) {

        showNotification('Нет данных для экспорта', true);

        return;

    }



    const columns = currentCaseMatrixRaw.matrix.columns || [];

    const rows = currentCaseMatrixRaw.matrix.rows || [];



    let csvContent = 'data:text/csv;charset=utf-8,\uFEFF';

    csvContent += ['Модель / Товар', 'Бренд', ...columns, 'Изначально занесено', 'Всего продано', 'Остаток на складе', 'Рекомендация закупа', 'Статус'].join(';') + '\n';



    rows.forEach(r => {

        const rowData = [

            `"${r.model.replace(/"/g, '""')}"`,

            `"${r.brand}"`

        ];



        columns.forEach(col => {

            const cell = (r.cells && r.cells[col]) ? r.cells[col] : { sold: 0, stock: 0, existed: false };

            if (!cell.existed) {

                rowData.push('"—"');

            } else {

                rowData.push(`"${cell.sold} (ост: ${cell.stock})"`);

            }

        });



        const initQty = r.initial_qty || (r.stock + r.sold_qty);

        rowData.push(initQty);

        rowData.push(r.sold_qty);

        rowData.push(r.stock);

        rowData.push(r.recommended_qty);

        rowData.push(`"${r.status_text}"`);



        csvContent += rowData.join(';') + '\n';

    });



    const encodedUri = encodeURI(csvContent);

    const link = document.createElement('a');

    link.setAttribute('href', encodedUri);

    link.setAttribute('download', `case_purchase_matrix_${new Date().toISOString().slice(0, 10)}.csv`);

    document.body.appendChild(link);

    link.click();

    document.body.removeChild(link);



    showNotification('📥 Матрица закупа успешно экспортирована в CSV');

}



// =========================================================================

// 4. EVENT LISTENERS INITIALIZATION

// =========================================================================

document.addEventListener('DOMContentLoaded', () => {

    // --- Sub-navigation Toggles ---

    const btnSubProc = document.getElementById('case-subnav-procurement-btn');

    const btnSubMatrix = document.getElementById('case-subnav-matrix-btn');

    const btnSubCharts = document.getElementById('case-subnav-charts-btn');



    const panelSubProc = document.getElementById('case-subtab-procurement');

    const panelSubMatrix = document.getElementById('case-subtab-matrix');

    const panelSubCharts = document.getElementById('case-subtab-charts');



    if (btnSubProc && btnSubMatrix && btnSubCharts) {

        btnSubProc.addEventListener('click', () => {

            btnSubProc.className = 'btn btn-primary active';

            btnSubMatrix.className = 'btn btn-outline-primary';

            btnSubCharts.className = 'btn btn-outline-primary';



            if (panelSubProc) panelSubProc.style.display = 'block';

            if (panelSubMatrix) panelSubMatrix.style.display = 'none';

            if (panelSubCharts) panelSubCharts.style.display = 'none';



            loadProcurementAnalytics();

        });



        btnSubMatrix.addEventListener('click', () => {

            btnSubMatrix.className = 'btn btn-primary active';

            btnSubProc.className = 'btn btn-outline-primary';

            btnSubCharts.className = 'btn btn-outline-primary';



            if (panelSubProc) panelSubProc.style.display = 'none';

            if (panelSubMatrix) panelSubMatrix.style.display = 'block';

            if (panelSubCharts) panelSubCharts.style.display = 'none';



            loadCaseMatrixAnalytics();

        });



        btnSubCharts.addEventListener('click', () => {

            btnSubCharts.className = 'btn btn-primary active';

            btnSubProc.className = 'btn btn-outline-primary';

            btnSubMatrix.className = 'btn btn-outline-primary';



            if (panelSubProc) panelSubProc.style.display = 'none';

            if (panelSubMatrix) panelSubMatrix.style.display = 'none';

            if (panelSubCharts) panelSubCharts.style.display = 'block';



            if (!currentCaseMatrixRaw) {

                loadCaseMatrixAnalytics();

            }

        });

    }



    // --- Procurement Action Buttons & Filters ---

    const btnPrintProc = document.getElementById('btn-print-procurement');

    if (btnPrintProc) btnPrintProc.addEventListener('click', openProcurementPrintModal);



    const btnCopyProc = document.getElementById('btn-copy-procurement-text');

    if (btnCopyProc) btnCopyProc.addEventListener('click', copyProcurementToClipboard);



    const btnExportProc = document.getElementById('btn-export-procurement-csv');

    if (btnExportProc) btnExportProc.addEventListener('click', exportProcurementCSV);



    const btnRefreshProc = document.getElementById('btn-refresh-procurement');

    if (btnRefreshProc) btnRefreshProc.addEventListener('click', loadProcurementAnalytics);



    const procSearch = document.getElementById('proc-search-input');

    if (procSearch) {

        procSearch.addEventListener('input', (e) => {

            currentProcurementSearch = e.target.value.trim();

            loadProcurementAnalytics();

        });

    }



    const procSuppFilter = document.getElementById('proc-filter-supplier');

    if (procSuppFilter) {

        procSuppFilter.addEventListener('change', (e) => {

            currentProcurementSupplier = e.target.value;

            loadProcurementAnalytics();

        });

    }



    const procCatFilter = document.getElementById('proc-filter-category');

    if (procCatFilter) {

        procCatFilter.addEventListener('change', (e) => {

            currentProcurementCategory = e.target.value;

            currentProcurementModel = 'all';

            currentProcurementSuffix = 'all';

            currentProcPage = 1;

            loadProcurementAnalytics();

        });

    }



    const procBrandFilter = document.getElementById('proc-filter-brand');

    if (procBrandFilter) {

        procBrandFilter.addEventListener('change', (e) => {

            currentProcurementBrand = e.target.value;

            currentProcurementModel = 'all';

            currentProcurementSuffix = 'all';

            currentProcPage = 1;

            loadProcurementAnalytics();

        });

    }



    const procModelFilter = document.getElementById('proc-filter-model');

    if (procModelFilter) {

        procModelFilter.addEventListener('change', (e) => {

            currentProcurementModel = e.target.value;

            currentProcurementSuffix = 'all';

            currentProcPage = 1;

            loadProcurementAnalytics();

        });

    }



    const procSuffixFilter = document.getElementById('proc-filter-suffix');

    if (procSuffixFilter) {

        procSuffixFilter.addEventListener('change', (e) => {

            currentProcurementSuffix = e.target.value;

            currentProcPage = 1;

            loadProcurementAnalytics();

        });

    }



    // KPI Cards as Filter Buttons

    const kpiGrid = document.getElementById('proc-kpi-filter-grid');

    if (kpiGrid) {

        kpiGrid.addEventListener('click', (e) => {

            const card = e.target.closest('.proc-kpi-card');

            if (card) {

                const urgency = card.getAttribute('data-urgency') || 'all_procurement';

                currentProcurementUrgency = urgency;

                updateProcurementKPIDisplay();

                loadProcurementAnalytics();

            }

        });

    }



    // Select All Checkbox

    const selectAllChk = document.getElementById('proc-select-all');

    if (selectAllChk) {

        selectAllChk.addEventListener('change', (e) => {

            const isChecked = e.target.checked;

            currentProcSelectedIds.clear();

            if (isChecked) {

                currentProcurementItems.forEach(i => currentProcSelectedIds.add(i.id));

            }

            document.querySelectorAll('.proc-item-checkbox').forEach(chk => {

                chk.checked = isChecked;

            });

            updateProcurementKPIDisplay();

        });

    }



    // --- Print Modal Controls ---

    const btnPrintClose = document.getElementById('btn-print-proc-close');

    const btnPrintCancel = document.getElementById('btn-print-proc-cancel');

    const modalPrintProc = document.getElementById('modal-print-procurement');



    if (btnPrintClose && modalPrintProc) {

        btnPrintClose.addEventListener('click', () => modalPrintProc.style.display = 'none');

    }

    if (btnPrintCancel && modalPrintProc) {

        btnPrintCancel.addEventListener('click', () => modalPrintProc.style.display = 'none');

    }



    const btnFormatA4 = document.getElementById('btn-print-format-a4');

    const btnFormatReceipt = document.getElementById('btn-print-format-receipt');

    if (btnFormatA4 && btnFormatReceipt) {

        btnFormatA4.addEventListener('click', () => {

            btnFormatA4.className = 'btn btn-primary active';

            btnFormatReceipt.className = 'btn btn-outline-primary';

            currentPrintDocFormat = 'a4';

            renderPrintProcurementSheet();

        });

        btnFormatReceipt.addEventListener('click', () => {

            btnFormatReceipt.className = 'btn btn-primary active';

            btnFormatA4.className = 'btn btn-outline-primary';

            currentPrintDocFormat = 'receipt';

            renderPrintProcurementSheet();

        });

    }



    const btnExecPrint = document.getElementById('btn-execute-procurement-print');

    const btnExecPrintFooter = document.getElementById('btn-execute-procurement-print-footer');

    if (btnExecPrint) btnExecPrint.addEventListener('click', triggerExecuteProcurementPrint);

    if (btnExecPrintFooter) btnExecPrintFooter.addEventListener('click', triggerExecuteProcurementPrint);



    // --- Matrix UI Controls ---

    const periodGroup = document.getElementById('case-matrix-period-btns');

    if (periodGroup) {

        periodGroup.addEventListener('click', (e) => {

            if (e.target.tagName === 'BUTTON') {

                periodGroup.querySelectorAll('button').forEach(b => b.classList.remove('active'));

                e.target.classList.add('active');

                currentCaseDays = parseInt(e.target.getAttribute('data-days')) || 0;

                loadCaseMatrixAnalytics();

            }

        });

    }



    const catSelect = document.getElementById('case-matrix-category-filter');

    if (catSelect) {

        catSelect.addEventListener('change', (e) => {

            currentCaseCategory = e.target.value;

            loadCaseMatrixAnalytics();

        });

    }



    const brandSelect = document.getElementById('case-matrix-brand-filter');

    if (brandSelect) {

        brandSelect.addEventListener('change', (e) => {

            currentCaseBrand = e.target.value;

            loadCaseMatrixAnalytics();

        });

    }



    const refreshBtn = document.getElementById('btn-refresh-case-matrix');

    if (refreshBtn) {

        refreshBtn.addEventListener('click', loadCaseMatrixAnalytics);

    }



    const btnStacked = document.getElementById('btn-case-bar-stacked');

    const btnGrouped = document.getElementById('btn-case-bar-grouped');

    if (btnStacked && btnGrouped) {

        btnStacked.addEventListener('click', () => {

            btnStacked.classList.add('active');

            btnGrouped.classList.remove('active');

            currentCaseBarMode = 'stacked';

            if (currentCaseMatrixRaw && currentCaseMatrixRaw.charts) {

                renderCaseStackedBar(currentCaseMatrixRaw.charts.stacked_bar, 'stacked');

            }

        });

        btnGrouped.addEventListener('click', () => {

            btnGrouped.classList.add('active');

            btnStacked.classList.remove('active');

            currentCaseBarMode = 'grouped';

            if (currentCaseMatrixRaw && currentCaseMatrixRaw.charts) {

                renderCaseStackedBar(currentCaseMatrixRaw.charts.stacked_bar, 'grouped');

            }

        });

    }



    const searchInput = document.getElementById('case-matrix-search');

    if (searchInput) {

        searchInput.addEventListener('input', (e) => {

            currentCaseSearchQuery = e.target.value.trim();

            renderCaseHeatmapTable();

        });

    }



    const statusGroup = document.getElementById('case-matrix-status-filter');

    if (statusGroup) {

        statusGroup.addEventListener('click', (e) => {

            if (e.target.tagName === 'BUTTON') {

                statusGroup.querySelectorAll('button').forEach(b => b.classList.remove('active'));

                e.target.classList.add('active');

                currentCaseStatusFilter = e.target.getAttribute('data-status') || 'all';

                renderCaseHeatmapTable();

            }

        });

    }



    const copyBtn = document.getElementById('btn-copy-case-purchase-list');

    if (copyBtn) copyBtn.addEventListener('click', copyCasePurchaseList);



    const exportBtn = document.getElementById('btn-export-case-matrix-csv');

    if (exportBtn) exportBtn.addEventListener('click', exportCaseMatrixCSV);

});



/* =========================================================================

   CATEGORY INITIAL INFLOW & INVENTORY BALANCE

   ========================================================================= */



let currentCategoryInflowData = null;

let currentCategoryInflowSearch = '';



async function loadCategoryInflowStats() {

    const tbody = document.getElementById('category-inflow-tbody');

    if (!tbody) return;



    try {

        const res = await fetch('/api/analytics/category-inflow');

        const data = await res.json();



        if (!data.success) {

            tbody.innerHTML = `<tr><td colspan="8" class="text-center text-danger py-3">${data.message || 'Ошибка загрузки данных'}</td></tr>`;

            return;

        }



        currentCategoryInflowData = data;

        renderCategoryInflowTable();



    } catch (err) {

        console.error('Error in loadCategoryInflowStats:', err);

        if (tbody) tbody.innerHTML = `<tr><td colspan="8" class="text-center text-danger py-3">Сетевая ошибка при загрузке прихода</td></tr>`;

    }

}



function renderCategoryInflowTable() {

    const tbody = document.getElementById('category-inflow-tbody');

    if (!tbody || !currentCategoryInflowData || !currentCategoryInflowData.categories) return;



    let categories = currentCategoryInflowData.categories;



    if (currentCategoryInflowSearch) {

        const q = currentCategoryInflowSearch.toLowerCase();

        categories = categories.filter(c => c.type_name && c.type_name.toLowerCase().includes(q));

    }



    if (categories.length === 0) {

        tbody.innerHTML = '<tr><td colspan="8" class="text-center py-4 text-muted">Типы товаров не найдены</td></tr>';

        return;

    }



    let html = '';

    categories.forEach(c => {

        const pct = c.sell_through_percent || 0;

        let barColor = '#206bc4';

        if (pct >= 40) barColor = '#00e676';

        else if (pct >= 20) barColor = '#00b0ff';

        else if (pct >= 10) barColor = '#ffd600';

        else barColor = '#7c4dff';



        html += `

            <tr>

                <td style="font-weight: 700; color: #ffffff;">

                    📁 ${c.type_name.charAt(0).toUpperCase() + c.type_name.slice(1)}

                </td>

                <td style="text-align: center; color: #94a3b8;">

                    ${c.unique_skus} поз.

                </td>

                <td style="text-align: center; font-weight: 800; color: #ffd600; font-size: 0.95rem;">

                    ${c.total_initial_qty.toLocaleString()} шт

                </td>

                <td style="text-align: center; font-size: 0.82rem; color: #cbd5e1;">

                    ${Math.round(c.total_initial_cost).toLocaleString()} сум

                </td>

                <td style="text-align: center; font-weight: 800; color: #00e676; font-size: 0.95rem;">

                    ${c.total_sold_qty.toLocaleString()} шт

                </td>

                <td style="text-align: center; font-weight: 800; color: #00b0ff; font-size: 0.95rem;">

                    ${c.current_stock_qty.toLocaleString()} шт

                </td>

                <td style="vertical-align: middle;">

                    <div style="display: flex; align-items: center; gap: 8px;">

                        <div style="height: 6px; flex-grow: 1; background: rgba(255,255,255,0.08); border-radius: 4px; overflow: hidden;">

                            <div style="width: ${Math.min(pct, 100)}%; height: 100%; background: ${barColor}; border-radius: 4px;"></div>

                        </div>

                        <span style="font-size: 0.78rem; font-weight: 700; color: ${barColor}; min-width: 42px; text-align: right;">${pct}%</span>

                    </div>

                </td>

                <td style="text-align: center;">

                    <button class="btn btn-secondary" onclick="openCategoryInflowModal('${c.type_name.replace(/'/g, "\\'")}')" style="font-size: 0.72rem; padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.15);">

                        🔍 Подробнее

                    </button>

                </td>

            </tr>

        `;

    });



    tbody.innerHTML = html;

}



function openCategoryInflowModal(typeName) {

    if (!currentCategoryInflowData || !currentCategoryInflowData.categories) return;



    const cat = currentCategoryInflowData.categories.find(c => c.type_name === typeName);

    if (!cat) return;



    const modal = document.getElementById('modal-category-inflow-detail');

    const title = document.getElementById('category-inflow-modal-title');

    const tbody = document.getElementById('category-inflow-modal-tbody');



    if (title) title.innerHTML = `📁 Детализация типа: <b>${typeName}</b> (Занесено: ${cat.total_initial_qty} шт • Продано: ${cat.total_sold_qty} шт • Остаток: ${cat.current_stock_qty} шт)`;



    if (tbody) {

        let itemsHtml = '';

        (cat.items || []).forEach((item, idx) => {

            itemsHtml += `

                <tr>

                    <td style="font-weight: 600; color: #fff;">${item.name}</td>

                    <td><span class="badge" style="background: rgba(255,255,255,0.08);">${item.brand || 'other'}</span></td>

                    <td style="text-align: center; font-weight: 700; color: #ffd600;">${item.initial_qty}</td>

                    <td style="text-align: center; font-weight: 700; color: #00e676;">${item.sold_qty}</td>

                    <td style="text-align: center; font-weight: 700; color: #00b0ff;">${item.current_stock}</td>

                    <td style="text-align: right; color: #94a3b8;">${Math.round(item.cost_price).toLocaleString()} сум</td>

                    <td style="text-align: right; color: #fff;">${Math.round(item.retail_price).toLocaleString()} сум</td>

                </tr>

            `;

        });

        tbody.innerHTML = itemsHtml || '<tr><td colspan="7" class="text-center py-3 text-muted">Список товаров пуст</td></tr>';

    }



    if (modal) modal.style.display = 'flex'; modal.classList.add('active');

}



function closeCategoryInflowModal() {

    const modal = document.getElementById('modal-category-inflow-detail');

    if (modal) { modal.style.display = 'none'; modal.classList.remove('active'); }

}



// Export Category Inflow to CSV

function exportCategoryInflowCSV() {

    if (!currentCategoryInflowData || !currentCategoryInflowData.categories) {

        showNotification('Нет данных для экспорта', true);

        return;

    }



    let csvContent = 'data:text/csv;charset=utf-8,﻿';

    csvContent += ['Тип / Категория', 'Количество SKU', 'Изначально занесено (шт)', 'Сумма закупа (сум)', 'Продано (шт)', 'Остаток на складе (шт)', 'Процент реализации (%)'].join(';') + '\n';



    currentCategoryInflowData.categories.forEach(c => {

        const row = [

            `"${c.type_name}"`,

            c.unique_skus,

            c.total_initial_qty,

            Math.round(c.total_initial_cost),

            c.total_sold_qty,

            c.current_stock_qty,

            `${c.sell_through_percent}%`

        ];

        csvContent += row.join(';') + '\n';

    });



    const encodedUri = encodeURI(csvContent);

    const link = document.createElement('a');

    link.setAttribute('href', encodedUri);

    link.setAttribute('download', `category_initial_inflow_${new Date().toISOString().slice(0, 10)}.csv`);

    document.body.appendChild(link);

    link.click();

    document.body.removeChild(link);



    showNotification('📥 Баланс по типам товаров успешно экспортирован в CSV');

}



// Event Listeners

document.addEventListener('DOMContentLoaded', () => {

    const searchInput = document.getElementById('category-inflow-search');

    if (searchInput) {

        searchInput.addEventListener('input', (e) => {

            currentCategoryInflowSearch = e.target.value.trim();

            renderCategoryInflowTable();

        });

    }



    const exportBtn = document.getElementById('btn-export-category-inflow');

    if (exportBtn) exportBtn.addEventListener('click', exportCategoryInflowCSV);



    const closeBtn1 = document.getElementById('btn-close-category-inflow-modal');

    if (closeBtn1) closeBtn1.addEventListener('click', closeCategoryInflowModal);



    const closeBtn2 = document.getElementById('btn-close-category-inflow-modal-btn');

    if (closeBtn2) closeBtn2.addEventListener('click', closeCategoryInflowModal);



    /* =========================================================================

       CASHIER RECONCILIATION (AUDIT) LOGIC

       ========================================================================= */



    const reconSearchInput = document.getElementById("cashier-recon-product-search");

    const reconSearchResults = document.getElementById("cashier-recon-search-results");

    const reconSelectedArea = document.getElementById("cashier-recon-selected-area");

    const reconSelectedTitle = document.getElementById("cashier-recon-selected-title");

    const reconExpectedQty = document.getElementById("cashier-recon-expected-qty");

    const reconActualInput = document.getElementById("cashier-recon-actual-input");

    const btnReconAdd = document.getElementById("btn-cashier-recon-add");

    const reconTbody = document.getElementById("cashier-recon-tbody");

    const btnReconSubmit = document.getElementById("btn-cashier-recon-submit");

    const btnReconClear = document.getElementById("btn-cashier-recon-clear");



    // Filters and checklists

    const reconFilterModel = document.getElementById("cashier-recon-filter-model");

    const reconFilterType = document.getElementById("cashier-recon-filter-type");

    const reconFilterBrand = document.getElementById("cashier-recon-filter-brand");

    const reconFilterSuffix = document.getElementById("cashier-recon-filter-suffix");

    const reconFilterFurtherSpec = document.getElementById("cashier-recon-filter-further-spec");

    const reconFilterNote = document.getElementById("cashier-recon-filter-note");

    const reconFilterPrice = document.getElementById("cashier-recon-filter-price");

    const reconFilterSupplier = document.getElementById("cashier-recon-filter-supplier");

    const reconGroupListArea = document.getElementById("cashier-recon-group-list-area");

    const reconGroupTbody = document.getElementById("cashier-recon-group-tbody");



    let cashierReconSelectedProduct = null;

    let cashierReconList = [];

    let cashierLastScannedItem = null;

    const setCashierLastScanned = (item) => {
        cashierLastScannedItem = item;
        const card = document.getElementById("cashier-recon-last-scanned-card");
        const hint = document.getElementById("cashier-recon-search-last-hint");
        if (!item) {
            if (card) card.style.display = "none";
            if (hint) hint.style.display = "none";
            return;
        }

        if (card) {
            card.style.display = "block";
            card.style.animation = "none";
            void card.offsetWidth;
            card.style.animation = "pulseHighlight 0.6s ease";
        }

        const nameEl = document.getElementById("cashier-recon-last-name");
        const barcodeEl = document.getElementById("cashier-recon-last-barcode");
        const expectedEl = document.getElementById("cashier-recon-last-expected");
        const actualEl = document.getElementById("cashier-recon-last-actual");
        const diffBadge = document.getElementById("cashier-recon-last-diff-badge");
        const timeEl = document.getElementById("cashier-recon-last-time");

        if (nameEl) nameEl.textContent = item.name;
        if (barcodeEl) barcodeEl.textContent = item.barcode || "—";
        if (expectedEl) expectedEl.textContent = `${item.expected} шт`;
        if (actualEl) actualEl.textContent = `${item.actual} шт`;

        if (diffBadge) {
            if (item.diff > 0) {
                diffBadge.textContent = `+${item.diff} шт (Излишек)`;
                diffBadge.style.background = "rgba(0, 230, 118, 0.2)";
                diffBadge.style.color = "#00e676";
                diffBadge.style.border = "1px solid rgba(0, 230, 118, 0.4)";
            } else if (item.diff < 0) {
                diffBadge.textContent = `${item.diff} шт (Недостача)`;
                diffBadge.style.background = "rgba(239, 68, 68, 0.2)";
                diffBadge.style.color = "#ff5252";
                diffBadge.style.border = "1px solid rgba(239, 68, 68, 0.4)";
            } else {
                diffBadge.textContent = "Совпадает (0)";
                diffBadge.style.background = "rgba(148, 163, 184, 0.2)";
                diffBadge.style.color = "#cbd5e1";
                diffBadge.style.border = "1px solid rgba(148, 163, 184, 0.3)";
            }
        }

        const now = new Date();
        const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        if (timeEl) timeEl.textContent = `${timeStr} (только что)`;

        if (hint) {
            hint.style.display = "block";
            const safeName = (typeof escapeHtml === 'function') ? escapeHtml(item.name) : item.name;
            hint.innerHTML = `🎯 Последний пробитый: <strong style="color:#fff;">${safeName}</strong> (Факт: <strong style="color:#00e5ff;">${item.actual} шт</strong>, ${timeStr})`;
        }
    };

    window.decrementLastScannedCashierRecon = function() {
        if (!cashierLastScannedItem) return;
        const targetId = cashierLastScannedItem.id;
        const idx = cashierReconList.findIndex(x => x.id === targetId);
        if (idx === -1) return;

        if (cashierReconList[idx].actual > 1) {
            cashierReconList[idx].actual -= 1;
            cashierReconList[idx].diff = cashierReconList[idx].actual - cashierReconList[idx].expected;
            setCashierLastScanned(cashierReconList[idx]);
            if (typeof showNotification === 'function') {
                showNotification(`Уменьшено: ${cashierReconList[idx].name} (факт: ${cashierReconList[idx].actual} шт)`);
            }
        } else {
            cashierReconList.splice(idx, 1);
            const nextLast = cashierReconList.length > 0 ? cashierReconList[0] : null;
            setCashierLastScanned(nextLast);
            if (typeof showNotification === 'function') {
                showNotification("Товар удален из текущей ревизии");
            }
        }
        renderCashierReconTable();
    };



    const updateDynamicDatalistsForCashierRecon = () => {

        const dlModels = document.getElementById("cashier-recon-datalist-models");

        const dlTypes = document.getElementById("cashier-recon-datalist-types");

        const dlBrands = document.getElementById("cashier-recon-datalist-brands");

        const dlSuffixes = document.getElementById("cashier-recon-datalist-suffixes");

        const dlFurtherSpecs = document.getElementById("cashier-recon-datalist-further-specs");

        const dlNotes = document.getElementById("cashier-recon-datalist-notes");

        const dlPrices = document.getElementById("cashier-recon-datalist-prices");

        const dlSuppliers = document.getElementById("cashier-recon-datalist-suppliers");



        const models = new Set();

        const types = new Set();

        const brands = new Set();

        const suffixes = new Set();

        const furtherSpecs = new Set();

        const notes = new Set();

        const prices = new Set();

        const suppliers = new Set();



        (productsCache || []).forEach(p => {

            if (p.model) models.add(p.model.trim());

            if (p.type) types.add(p.type.trim());

            if (p.brand) brands.add(p.brand.trim());

            if (p.unique_suffix) suffixes.add(p.unique_suffix.trim());

            if (p.further_spec) furtherSpecs.add(p.further_spec.trim());

            if (p.note) notes.add(p.note.trim());

            if (p.price !== undefined && p.price !== null) prices.add(String(p.price).trim());

            if (p.supplier) suppliers.add(p.supplier.trim());

        });



        const populateDatalist = (dl, set) => {

            if (!dl) return;

            dl.innerHTML = "";

            Array.from(set).sort().forEach(val => {

                const opt = document.createElement("option");

                opt.value = val;

                dl.appendChild(opt);

            });

        };



        populateDatalist(dlModels, models);

        populateDatalist(dlTypes, types);

        populateDatalist(dlBrands, brands);

        populateDatalist(dlSuffixes, suffixes);

        populateDatalist(dlFurtherSpecs, furtherSpecs);

        populateDatalist(dlNotes, notes);

        populateDatalist(dlPrices, prices);

        populateDatalist(dlSuppliers, suppliers);

    };



    const renderCashierReconGroupList = () => {

        if (!reconGroupTbody || !reconGroupListArea) return;



        const modelVal = reconFilterModel ? reconFilterModel.value.toLowerCase().trim() : "";

        const typeVal = reconFilterType ? reconFilterType.value.toLowerCase().trim() : "";

        const brandVal = reconFilterBrand ? reconFilterBrand.value.toLowerCase().trim() : "";

        const suffixVal = reconFilterSuffix ? reconFilterSuffix.value.toLowerCase().trim() : "";

        const furtherSpecVal = reconFilterFurtherSpec ? reconFilterFurtherSpec.value.toLowerCase().trim() : "";

        const noteVal = reconFilterNote ? reconFilterNote.value.toLowerCase().trim() : "";

        const priceVal = reconFilterPrice ? reconFilterPrice.value.toLowerCase().trim() : "";

        const supplierVal = reconFilterSupplier ? reconFilterSupplier.value.toLowerCase().trim() : "";



        if (!modelVal && !typeVal && !brandVal && !suffixVal && !furtherSpecVal && !noteVal && !priceVal && !supplierVal) {

            reconGroupListArea.style.display = "none";

            reconGroupTbody.innerHTML = "";

            return;

        }



        const matches = (productsCache || []).filter(p => {

            const m = (p.model || "").toLowerCase().trim();

            const t = (p.type || "").toLowerCase().trim();

            const b = (p.brand || "").toLowerCase().trim();

            const s = (p.unique_suffix || "").toLowerCase().trim();

            const f = (p.further_spec || "").toLowerCase().trim();

            const n = (p.note || "").toLowerCase().trim();

            const pr = String(p.price || "").toLowerCase().trim();

            const sup = (p.supplier || "").toLowerCase().trim();



            if (modelVal && !m.includes(modelVal)) return false;

            if (typeVal && !t.includes(typeVal)) return false;

            if (brandVal && !b.includes(brandVal)) return false;

            if (suffixVal && !s.includes(suffixVal)) return false;

            if (furtherSpecVal && !f.includes(furtherSpecVal)) return false;

            if (noteVal && !n.includes(noteVal)) return false;

            if (priceVal && !pr.includes(priceVal)) return false;

            if (supplierVal && !sup.includes(supplierVal)) return false;

            return true;

        }).slice(0, 100);



        if (matches.length === 0) {

            reconGroupTbody.innerHTML = `<tr><td colspan="3" style="text-align: center; color: var(--text-secondary); padding: 10px;">Товары не найдены</td></tr>`;

        } else {

            reconGroupTbody.innerHTML = matches.map(p => {

                const existing = cashierReconList.find(x => x.id === p.id);

                const actualValue = existing ? existing.actual : "";

                const displayName = p.unique_suffix ? `${p.model} [${p.unique_suffix}]` : p.name;



                return `

                    <tr data-prod-id="${p.id}">

                        <td style="color: #fff; font-weight: 500;">${displayName}</td>

                        <td style="text-align: center; color: #ffd600; font-weight: 700;">${p.stock}</td>

                        <td style="text-align: center;">

                            <input type="number" class="cashier-recon-group-input" data-id="${p.id}" min="0" value="${actualValue}" placeholder="Факт" style="width: 60px; padding: 4px; border-radius: 4px; background: rgba(0,0,0,0.3); border: 1px solid var(--border-color); color: #fff; text-align: center; font-weight: 700;">

                        </td>

                    </tr>

                `;

            }).join('');



            // Bind input change handlers

            reconGroupTbody.querySelectorAll(".cashier-recon-group-input").forEach(input => {

                input.addEventListener("input", () => {

                    const id = parseInt(input.getAttribute("data-id"));

                    const prod = (productsCache || []).find(p => p.id === id);

                    if (!prod) return;



                    const val = input.value.trim();

                    if (val === "") {

                        cashierReconList = cashierReconList.filter(x => x.id !== id);

                        if (cashierLastScannedItem && cashierLastScannedItem.id === id) {

                            setCashierLastScanned(cashierReconList.length > 0 ? cashierReconList[0] : null);

                        }

                    } else {

                        const actualQty = parseInt(val);

                        if (!isNaN(actualQty) && actualQty >= 0) {

                            const diff = actualQty - prod.stock;

                            const item = {

                                id: prod.id,

                                name: prod.name,

                                barcode: prod.barcode || '',

                                expected: prod.stock,

                                actual: actualQty,

                                diff: diff

                            };



                            const idx = cashierReconList.findIndex(x => x.id === id);

                            if (idx !== -1) {

                                cashierReconList.splice(idx, 1);

                            }

                            cashierReconList.unshift(item);

                            setCashierLastScanned(item);

                        }

                    }

                    renderCashierReconTable();

                });

            });

        }

        reconGroupListArea.style.display = "block";

    };



    const cashierNavSalesBtn = document.getElementById("cashier-nav-sales-btn");

    const cashierNavReconBtn = document.getElementById("cashier-nav-recon-btn");

    const cashierSalesPanel = document.getElementById("cashier-sales-panel");

    const cashierReconPanel = document.getElementById("cashier-recon-panel");



    if (cashierNavSalesBtn && cashierNavReconBtn && cashierSalesPanel && cashierReconPanel) {

        cashierNavSalesBtn.addEventListener("click", () => {

            cashierNavSalesBtn.classList.add("active");

            cashierNavReconBtn.classList.remove("active");

            cashierSalesPanel.style.display = "grid";

            cashierReconPanel.style.display = "none";

        });

        cashierNavReconBtn.addEventListener("click", () => {

            cashierNavReconBtn.classList.add("active");

            cashierNavSalesBtn.classList.remove("active");

            cashierSalesPanel.style.display = "none";

            cashierReconPanel.style.display = "grid";

            

            // Refresh products cache and datalists when switching to audit tab

            if (typeof loadProducts === 'function') {

                loadProducts().then(() => {

                    updateDynamicDatalistsForCashierRecon();

                });

            } else {

                updateDynamicDatalistsForCashierRecon();

            }

        });

    }



    [

        reconFilterModel, reconFilterType, reconFilterBrand, reconFilterSuffix,

        reconFilterFurtherSpec, reconFilterNote, reconFilterPrice, reconFilterSupplier

    ].forEach(el => {

        if (el) {

            // Update datalists dynamically when focused or typed in

            el.addEventListener("focus", updateDynamicDatalistsForCashierRecon);

            el.addEventListener("input", updateDynamicDatalistsForCashierRecon);

            el.addEventListener("input", renderCashierReconGroupList);

            

            // Force dropdown menu list to show instantly on click/mousedown

            el.addEventListener("mousedown", function() {

                if (this.value === "") {

                    this.value = " "; 

                    setTimeout(() => { this.value = ""; }, 1);

                }

            });

            el.addEventListener("focus", function() {

                this.select();

            });

        }

    });



    if (reconSearchInput && reconSearchResults) {

        reconSearchInput.addEventListener("input", () => {

            const query = reconSearchInput.value.toLowerCase().trim();

            if (!query) {

                reconSearchResults.style.display = "none";

                reconSearchResults.innerHTML = "";

                return;

            }



            const matches = (productsCache || []).filter(p => {

                const name = (p.name || "").toLowerCase();

                const barcode = (p.barcode || "").toLowerCase();

                const type = (p.type || "").toLowerCase();

                const brand = (p.brand || "").toLowerCase();

                const model = (p.model || "").toLowerCase();

                const suffix = (p.unique_suffix || "").toLowerCase();



                return name.includes(query) || barcode.includes(query) || type.includes(query) ||

                       brand.includes(query) || model.includes(query) || suffix.includes(query);

            }).slice(0, 15);



            if (matches.length === 0) {

                reconSearchResults.innerHTML = `<div style="padding: 10px; color: #94a3b8; font-size: 0.8rem; text-align: center;">Ничего не найдено</div>`;

            } else {

                reconSearchResults.innerHTML = matches.map(p => `

                    <button type="button" class="recon-search-item" style="width: 100%; text-align: left; padding: 8px 12px; background: none; border: none; border-bottom: 1px solid rgba(255,255,255,0.05); color: #fff; cursor: pointer; font-size: 0.82rem;" data-id="${p.id}">

                        <b>[${p.barcode}]</b> ${p.name} <span style="color: #00b0ff; font-weight: 700;">(ост: ${p.stock})</span>

                    </button>

                `).join('');

            }

            reconSearchResults.style.display = "block";



            // Bind click handlers to items

            reconSearchResults.querySelectorAll(".recon-search-item").forEach(btn => {

                btn.addEventListener("click", () => {

                    const id = parseInt(btn.getAttribute("data-id"));

                    const prod = (productsCache || []).find(p => p.id === id);

                    if (prod) {

                        cashierReconSelectedProduct = prod;

                        reconSelectedTitle.textContent = prod.name;

                        reconExpectedQty.textContent = `${prod.stock} шт`;

                        reconActualInput.value = "";

                        reconSelectedArea.style.display = "block";

                        reconSearchResults.style.display = "none";

                        reconSearchInput.value = "";

                        setTimeout(() => {

                            reconActualInput.focus();

                            reconActualInput.select();

                        }, 50);

                    }

                });

            });

        });



        // Add Enter keydown event listener for barcode scanner
        let isProcessingReconScan = false;
        let lastReconScanCode = "";
        let lastReconScanTime = 0;

        reconSearchInput.addEventListener("keydown", (e) => {

            if (e.key === "Enter") {

                e.preventDefault();
                e.stopPropagation();
                if (isProcessingReconScan) return;

                const query = reconSearchInput.value.trim().toLowerCase();
                const now = Date.now();
                if (query && query === lastReconScanCode && (now - lastReconScanTime) < 650) {
                    console.warn(`[Recon Scanner] Ignored duplicate rapid scan of "${query}"`);
                    reconSearchInput.value = "";
                    return;
                }
                lastReconScanCode = query;
                lastReconScanTime = now;

                if (!query) return;



                // Instant map lookup for scanned barcode (0ms)

                let prod = productsBarcodeMap.get(query) || productsBarcodeMap.get(query.replace(/\D/g, ""));

                if (!prod) {

                    const matches = (productsCache || []).filter(p => {

                        const barcode = (p.barcode || "").toLowerCase().trim();

                        const name = (p.name || "").toLowerCase().trim();

                        return barcode === query || name === query;

                    });

                    prod = matches[0];

                }

                if (!prod) {

                    prod = (productsCache || []).find(p => {

                        const name = (p.name || "").toLowerCase();

                        const barcode = (p.barcode || "").toLowerCase();

                        return name.includes(query) || barcode.includes(query);

                    });

                }



                if (prod) {

                    const isExactBarcode = (prod.barcode || "").toLowerCase().trim() === query;



                    if (isExactBarcode) {
                        // Increment by +1 directly on barcode scan!
                        const targetProdId = String(prod.id).trim();
                        const existingIdx = cashierReconList.findIndex(x => String(x.id).trim() === targetProdId);
                        let currentItem = null;

                        if (existingIdx !== -1) {
                            cashierReconList[existingIdx].actual += 1;
                            cashierReconList[existingIdx].diff = cashierReconList[existingIdx].actual - cashierReconList[existingIdx].expected;
                            currentItem = cashierReconList[existingIdx];
                            cashierReconList.splice(existingIdx, 1);
                            cashierReconList.unshift(currentItem);
                        } else {
                            currentItem = {
                                id: prod.id,
                                name: prod.name,
                                barcode: prod.barcode || '',
                                expected: prod.stock,
                                actual: 1,
                                diff: 1 - prod.stock
                            };
                            cashierReconList.unshift(currentItem);
                        }

                        setCashierLastScanned(currentItem);

                        // Play loud revision scan audio feedback
                        if (typeof playScanBeep === 'function') {
                            playScanBeep(true);
                        } else if (typeof playSuccessBeep === 'function') {
                            playSuccessBeep(true);
                        }



                        renderCashierReconTable();



                        // Reset search fields and keep focus on it for continuous scanning!

                        reconSearchInput.value = "";

                        reconSearchResults.style.display = "none";

                        reconSelectedArea.style.display = "none";

                        reconSearchInput.focus();

                    } else {

                        // For text search queries, open custom quantity pane

                        cashierReconSelectedProduct = prod;

                        reconSelectedTitle.textContent = prod.name;

                        reconExpectedQty.textContent = `${prod.stock} шт`;

                        reconActualInput.value = "";

                        reconSelectedArea.style.display = "block";

                        reconSearchResults.style.display = "none";

                        reconSearchInput.value = "";

                        setTimeout(() => {

                            reconActualInput.focus();

                            reconActualInput.select();

                        }, 50);

                    }

                } else {

                    showNotification("Товар не найден", true);

                }

            }

        });



        // Hide search results on click outside

        document.addEventListener("click", (e) => {

            if (!reconSearchInput.contains(e.target) && !reconSearchResults.contains(e.target)) {

                reconSearchResults.style.display = "none";

            }

        });

    }



    const renderCashierReconTable = () => {

        if (!reconTbody) return;



        // Re-sync input elements in the group checklist table

        if (reconGroupTbody) {

            reconGroupTbody.querySelectorAll(".cashier-recon-group-input").forEach(input => {

                const id = parseInt(input.getAttribute("data-id"));

                const item = cashierReconList.find(x => x.id === id);

                input.value = item ? item.actual : "";

            });

        }



        if (cashierReconList.length === 0) {

            reconTbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 15px;">Список пуст</td></tr>`;

            return;

        }



        reconTbody.innerHTML = cashierReconList.map((item, index) => {
            let diffText = "";
            let diffStyle = "";
            if (item.diff > 0) {
                diffText = `+${item.diff} шт`;
                diffStyle = "color: #00e676; font-weight: 700;";
            } else if (item.diff < 0) {
                diffText = `${item.diff} шт`;
                diffStyle = "color: #ff5252; font-weight: 700;";
            } else {
                diffText = "0 шт";
                diffStyle = "color: #94a3b8;";
            }

            const isLast = cashierLastScannedItem && item.id === cashierLastScannedItem.id;
            const rowClass = isLast ? ' class="last-scanned-row-highlight"' : '';
            const badge = isLast ? '<span style="display: inline-block; margin-left: 8px; padding: 2px 7px; background: rgba(0, 230, 118, 0.25); border: 1px solid #00e676; border-radius: 4px; font-size: 0.72rem; color: #00e676; font-weight: bold; letter-spacing: 0.5px;">🎯 ПОСЛЕДНИЙ</span>' : '';
            const safeName = (typeof escapeHtml === 'function') ? escapeHtml(item.name) : item.name;

            return `
                <tr${rowClass}>
                    <td style="font-weight: 600; color: #fff;">${safeName}${badge}</td>
                    <td style="text-align: center; color: #ffd600; font-weight: 700;">${item.expected}</td>
                    <td style="text-align: center; color: #00b0ff; font-weight: 700;">${item.actual}</td>
                    <td style="text-align: center; ${diffStyle}">${diffText}</td>
                    <td style="text-align: center;">
                        <button type="button" class="btn-remove-recon-item" data-index="${index}" style="background: none; border: none; color: #ff5252; font-size: 1.1rem; cursor: pointer; padding: 0;">&times;</button>
                    </td>
                </tr>
            `;
        }).join('');

        // Bind delete buttons
        reconTbody.querySelectorAll(".btn-remove-recon-item").forEach(btn => {
            btn.addEventListener("click", () => {
                const idx = parseInt(btn.getAttribute("data-index"));
                const removed = cashierReconList.splice(idx, 1)[0];
                if (cashierLastScannedItem && removed && cashierLastScannedItem.id === removed.id) {
                    setCashierLastScanned(cashierReconList.length > 0 ? cashierReconList[0] : null);
                }
                renderCashierReconTable();
            });
        });
    };

    const addProductToReconSession = () => {
        if (!cashierReconSelectedProduct) return;
        const actualVal = reconActualInput.value.trim();
        if (actualVal === "") {
            showNotification("Введите фактическое количество", true);
            return;
        }

        const actualQty = parseInt(actualVal);
        if (isNaN(actualQty) || actualQty < 0) {
            showNotification("Неверное количество", true);
            return;
        }

        const diff = actualQty - cashierReconSelectedProduct.stock;
        const item = {
            id: cashierReconSelectedProduct.id,
            name: cashierReconSelectedProduct.name,
            barcode: cashierReconSelectedProduct.barcode || '',
            expected: cashierReconSelectedProduct.stock,
            actual: actualQty,
            diff: diff
        };

        const existingIdx = cashierReconList.findIndex(x => x.id === item.id);
        if (existingIdx !== -1) {
            cashierReconList.splice(existingIdx, 1);
        }
        cashierReconList.unshift(item);
        setCashierLastScanned(item);

        renderCashierReconTable();



        // Clear select area

        cashierReconSelectedProduct = null;

        reconSelectedArea.style.display = "none";

        reconSearchInput.value = "";

        reconSearchInput.focus();

    };



    if (btnReconAdd) {

        btnReconAdd.addEventListener("click", addProductToReconSession);

    }

    if (reconActualInput) {

        reconActualInput.addEventListener("keydown", (e) => {

            if (e.key === "Enter") {

                e.preventDefault();

                addProductToReconSession();

            }

        });

    }



    if (btnReconClear) {
        btnReconClear.addEventListener("click", () => {
            cashierReconList = [];
            setCashierLastScanned(null);
            if (reconFilterModel) reconFilterModel.value = "";
            if (reconFilterType) reconFilterType.value = "";
            if (reconGroupListArea) reconGroupListArea.style.display = "none";
            renderCashierReconTable();
            showNotification("Список ревизии очищен");
        });
    }

    if (btnReconSubmit) {
        btnReconSubmit.addEventListener("click", async () => {
            if (cashierReconList.length === 0) {
                showNotification("Добавьте хотя бы один товар в список ревизии", true);
                return;
            }

            const adjustments = cashierReconList.filter(x => x.diff !== 0);
            if (adjustments.length === 0) {
                showNotification("Нет выявленных расхождений для отправки владельцу", false);
                cashierReconList = [];
                setCashierLastScanned(null);
                if (reconFilterModel) reconFilterModel.value = "";
                if (reconFilterType) reconFilterType.value = "";
                if (reconGroupListArea) reconGroupListArea.style.display = "none";
                renderCashierReconTable();
                return;
            }

            const typeVal = (reconFilterType?.value || "").trim();
            const brandVal = (reconFilterBrand?.value || "").trim();
            const modelVal = (reconFilterModel?.value || "").trim();
            let groupArr = [];
            if (typeVal) groupArr.push(`Тип: ${typeVal}`);
            if (brandVal) groupArr.push(`Бренд: ${brandVal}`);
            if (modelVal) groupArr.push(`Модель: ${modelVal}`);
            const targetGroup = groupArr.length > 0 ? groupArr.join(' / ') : 'Ревизия кассира';

            try {
                const res = await fetch("/api/audit/save-mismatches", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        adjustments: adjustments,
                        target_group: targetGroup,
                        total_checked: cashierReconList.length
                    })
                });
                const data = await res.json();

                if (data.success) {
                    showNotification(data.message || `Акт ревизии ${data.act_number || ''} отправлен владельцу!`);
                    cashierReconList = [];
                    setCashierLastScanned(null);
                    if (reconFilterModel) reconFilterModel.value = "";
                    if (reconFilterType) reconFilterType.value = "";
                    if (reconGroupListArea) reconGroupListArea.style.display = "none";
                    renderCashierReconTable();
                } else {
                    showNotification(data.message || "Ошибка отправки ревизии", true);
                }
            } catch (err) {
                console.error("Error submitting audit report:", err);
                showNotification("Сетевая ошибка при отправке ревизии", true);

            }

        });

    }

});






// =============================================================================
// SAFE GLOBAL EXPORTS FOR ACT RECONCILIATION & AUDIT CONTROLLERS
// =============================================================================
(function() {
    const safeExports = {
        // Act Reconciliation Controller
        initAuditActSession: typeof initAuditActSession !== 'undefined' ? initAuditActSession : null,
        toggleActCategorySelector: typeof toggleActCategorySelector !== 'undefined' ? toggleActCategorySelector : null,
        onActCatTypeChange: typeof onActCatTypeChange !== 'undefined' ? onActCatTypeChange : null,
        onActCatBrandChange: typeof onActCatBrandChange !== 'undefined' ? onActCatBrandChange : null,
        onActCatModelChange: typeof onActCatModelChange !== 'undefined' ? onActCatModelChange : null,
        updateActCatButtonCount: typeof updateActCatButtonCount !== 'undefined' ? updateActCatButtonCount : null,
        resetAllActFactsToExpected: typeof resetAllActFactsToExpected !== 'undefined' ? resetAllActFactsToExpected : null,
        resetAllActFactsToZero: typeof resetAllActFactsToZero !== 'undefined' ? resetAllActFactsToZero : null,
        onActInitModeChange: typeof onActInitModeChange !== 'undefined' ? onActInitModeChange : null,
        loadSelectedCategoryIntoAct: typeof loadSelectedCategoryIntoAct !== 'undefined' ? loadSelectedCategoryIntoAct : null,
        onActProductSearchInput: typeof onActProductSearchInput !== 'undefined' ? onActProductSearchInput : null,
        onActQuickSearchKeydown: typeof onActQuickSearchKeydown !== 'undefined' ? onActQuickSearchKeydown : null,
        selectProductForAct: typeof selectProductForAct !== 'undefined' ? selectProductForAct : null,
        cancelActProductSelect: typeof cancelActProductSelect !== 'undefined' ? cancelActProductSelect : null,
        onActFactChange: typeof onActFactChange !== 'undefined' ? onActFactChange : null,
        stepActFact: typeof stepActFact !== 'undefined' ? stepActFact : null,
        confirmAddSelectedProductToAct: typeof confirmAddSelectedProductToAct !== 'undefined' ? confirmAddSelectedProductToAct : null,
        filterActOnlyDiscrepancies: typeof filterActOnlyDiscrepancies !== 'undefined' ? filterActOnlyDiscrepancies : null,
        clearCurrentActItems: typeof clearCurrentActItems !== 'undefined' ? clearCurrentActItems : null,
        saveActDraftToStorage: typeof saveActDraftToStorage !== 'undefined' ? saveActDraftToStorage : null,
        printCurrentAct: typeof printCurrentAct !== 'undefined' ? printCurrentAct : null,
        applyCurrentActToWarehouse: typeof applyCurrentActToWarehouse !== 'undefined' ? applyCurrentActToWarehouse : null,
        loadAuditActs: typeof loadAuditActs !== 'undefined' ? loadAuditActs : null,
        filterAuditActs: typeof filterAuditActs !== 'undefined' ? filterAuditActs : null,
        viewAuditActDetails: typeof viewAuditActDetails !== 'undefined' ? viewAuditActDetails : null,
        closeAuditActViewModal: typeof closeAuditActViewModal !== 'undefined' ? closeAuditActViewModal : null,
        openDeleteAuditActModal: typeof openDeleteAuditActModal !== 'undefined' ? openDeleteAuditActModal : null,
        closeDeleteAuditActModal: typeof closeDeleteAuditActModal !== 'undefined' ? closeDeleteAuditActModal : null,
        executeDeleteAuditAct: typeof executeDeleteAuditAct !== 'undefined' ? executeDeleteAuditAct : null,
        printAuditActById: typeof printAuditActById !== 'undefined' ? printAuditActById : null,
        // Legacy / Fallbacks
        initAuditSession: typeof initAuditSession !== 'undefined' ? initAuditSession : null,
        exportAuditToCSV: typeof exportAuditToCSV !== 'undefined' ? exportAuditToCSV : null,
        printAuditSheet: typeof printAuditSheet !== 'undefined' ? printAuditSheet : null
    };

    for (const [k, v] of Object.entries(safeExports)) {
        if (v !== null) window[k] = v;
    }
})();

async function applySelectedDiscrepancies() {
    const selectedBoxes = Array.from(document.querySelectorAll('.chk-discrepancy-row:checked, #discrepancies-table-tbody-analytics input[type="checkbox"]:checked'));
    const ids = selectedBoxes.map(b => b.value || b.dataset.id).filter(Boolean);
    if (ids.length === 0) {
        alert("Выберите хотя бы одну позицию для применения.");
        return;
    }

    const password = await requestOwnerPassword(
        "Применение несоответствий к складу",
        `Вы выбрали ${ids.length} позиций для выравнивания остатков на складе.\n\nДля подтверждения введите PIN-код владельца:`
    );
    if (!password) {
        if (password !== null) alert("PIN-код не введен. Изменение склада отменено.");
        return;
    }

    fetch('/api/discrepancies/bulk-apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, password: password.trim() })
    })
    .then(r => r.json())
    .then(res => {
        if (res.success) {
            if (typeof playSuccessBeep === 'function') playSuccessBeep();
            if (typeof showToastMessage === 'function') showToastMessage(res.message || "Остатки успешно обновлены!");
            else alert(res.message || "Остатки успешно обновлены!");
            if (typeof loadDiscrepancies === 'function') loadDiscrepancies();
            if (typeof loadProducts === 'function') loadProducts();
        } else {
            if (typeof playErrorBuzz === 'function') playErrorBuzz();
            alert(res.message || res.error || "Ошибка применения расхождений");
        }
    })
    .catch(err => {
        console.error(err);
        if (typeof playErrorBuzz === 'function') playErrorBuzz();
        alert("Ошибка сети при применении расхождений.");
    });
}
window.applySelectedDiscrepancies = applySelectedDiscrepancies;

async function deleteSelectedDiscrepancies() {
    const selectedBoxes = Array.from(document.querySelectorAll('.chk-discrepancy-row:checked, #discrepancies-table-tbody-analytics input[type="checkbox"]:checked'));
    const ids = selectedBoxes.map(b => b.value || b.dataset.id).filter(Boolean);
    if (ids.length === 0) {
        alert("Выберите хотя бы одну позицию для удаления.");
        return;
    }
    if (!confirm(`Удалить выбранные ${ids.length} записей из списка расхождений?`)) return;

    fetch('/api/discrepancies/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids })
    })
    .then(r => r.json())
    .then(res => {
        if (res.success) {
            if (typeof showToastMessage === 'function') showToastMessage("Записи удалены из расхождений");
            if (typeof loadDiscrepancies === 'function') loadDiscrepancies();
        } else {
            alert(res.message || "Ошибка при удалении");
        }
    })
    .catch(() => alert("Ошибка сети"));
}
window.deleteSelectedDiscrepancies = deleteSelectedDiscrepancies;

// =============================================================================
// GLOBAL EXPLICIT ONCLICK HANDLER EXPORTS FOR BULLETPROOF INSTANT CLICKS
// =============================================================================
(function() {
    const globalFns = {
        handleSelectCashierClick: typeof handleSelectCashierClick !== 'undefined' ? handleSelectCashierClick : null,
        handleSelectOwnerClick: typeof handleSelectOwnerClick !== 'undefined' ? handleSelectOwnerClick : null,
        handleShiftActionClick: typeof handleShiftActionClick !== 'undefined' ? handleShiftActionClick : null,
        startAuditSession: typeof startAuditSession !== 'undefined' ? startAuditSession : null,
        finishAndConductAudit: typeof finishAndConductAudit !== 'undefined' ? finishAndConductAudit : null,
        saveAuditDraft: typeof saveAuditDraft !== 'undefined' ? saveAuditDraft : null,
        handleResetAuditSession: typeof handleResetAuditSession !== 'undefined' ? handleResetAuditSession : null,
        openAuditAddProductModal: typeof openAuditAddProductModal !== 'undefined' ? openAuditAddProductModal : null,
        closeAuditAddProductModal: typeof closeAuditAddProductModal !== 'undefined' ? closeAuditAddProductModal : null,
        switchAuditSubtab: typeof switchAuditSubtab !== 'undefined' ? switchAuditSubtab : null,
        setAuditMode: typeof setAuditMode !== 'undefined' ? setAuditMode : null,
        fillAllAuditFromStock: typeof fillAllAuditFromStock !== 'undefined' ? fillAllAuditFromStock : null,
        fillUncountedFromStock: typeof fillUncountedFromStock !== 'undefined' ? fillUncountedFromStock : null,
        zeroAllAuditActual: typeof zeroAllAuditActual !== 'undefined' ? zeroAllAuditActual : null,
        setAuditStatusFilter: typeof setAuditStatusFilter !== 'undefined' ? setAuditStatusFilter : null,
        filterAuditByCell: typeof filterAuditByCell !== 'undefined' ? filterAuditByCell : null,
        matchSingleProduct: typeof matchSingleProduct !== 'undefined' ? matchSingleProduct : null,
        quickAddQty: typeof quickAddQty !== 'undefined' ? quickAddQty : null,
        exportAuditToCSV: typeof exportAuditToCSV !== 'undefined' ? exportAuditToCSV : null,
        printAuditSheet: typeof printAuditSheet !== 'undefined' ? printAuditSheet : null,
        toggleAuditAdvancedFilters: typeof toggleAuditAdvancedFilters !== 'undefined' ? toggleAuditAdvancedFilters : null,
        applySelectedDiscrepancies: typeof applySelectedDiscrepancies !== 'undefined' ? applySelectedDiscrepancies : null,
        deleteSelectedDiscrepancies: typeof deleteSelectedDiscrepancies !== 'undefined' ? deleteSelectedDiscrepancies : null,
        playScanBeep: typeof playScanBeep !== 'undefined' ? playScanBeep : null,
        playSuccessBeep: typeof playSuccessBeep !== 'undefined' ? playSuccessBeep : null,
        playErrorBuzz: typeof playErrorBuzz !== 'undefined' ? playErrorBuzz : null,
        initAudio: typeof initAudio !== 'undefined' ? initAudio : null,
        setAppTheme: typeof setAppTheme !== 'undefined' ? setAppTheme : null,
        cycleTheme: typeof cycleTheme !== 'undefined' ? cycleTheme : null,
        setDisplayMode: typeof setDisplayMode !== 'undefined' ? setDisplayMode : null,
        cycleDisplayMode: typeof cycleDisplayMode !== 'undefined' ? cycleDisplayMode : null,
        showTab: typeof showTab !== 'undefined' ? showTab : null,
        showView: typeof showView !== 'undefined' ? showView : null,
        submitSale: typeof submitSale !== 'undefined' ? submitSale : null
    };

    for (const [key, fn] of Object.entries(globalFns)) {
        if (fn && typeof fn === 'function') {
            window[key] = fn;
        }
    }
})();


// ==========================================================================
// AUDIT LOGS & SYSTEM JOURNAL CONTROLLER
// ==========================================================================

let currentAuditPage = 1;
let currentAuditType = 'all';
let currentAuditPeriod = 'today';
let currentAuditSearch = '';
let auditSearchDebounceTimer = null;
let auditLogsTotalCount = 0;
let auditLogsTotalPages = 1;

function setAuditLogTypeFilter(type) {
    currentAuditType = type;
    document.querySelectorAll('.audit-filter-type').forEach(btn => {
        if (btn.dataset.type === type) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });
    loadAuditLogs(1);
}

function setAuditLogPeriodFilter(period) {
    currentAuditPeriod = period;
    document.querySelectorAll('.audit-filter-period').forEach(btn => {
        if (btn.dataset.period === period) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });
    loadAuditLogs(1);
}

function onAuditLogSearchInput() {
    const input = document.getElementById('audit-logs-search');
    const clearBtn = document.getElementById('audit-logs-search-clear');
    const val = input ? input.value.trim() : '';
    
    if (clearBtn) {
        clearBtn.style.display = val ? 'block' : 'none';
    }
    
    if (auditSearchDebounceTimer) {
        clearTimeout(auditSearchDebounceTimer);
    }
    auditSearchDebounceTimer = setTimeout(() => {
        currentAuditSearch = val;
        loadAuditLogs(1);
    }, 280);
}

function clearAuditLogSearch() {
    const input = document.getElementById('audit-logs-search');
    const clearBtn = document.getElementById('audit-logs-search-clear');
    if (input) input.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    currentAuditSearch = '';
    loadAuditLogs(1);
}

function changeAuditLogPage(delta) {
    const targetPage = currentAuditPage + delta;
    if (targetPage >= 1 && targetPage <= auditLogsTotalPages) {
        loadAuditLogs(targetPage);
    }
}

function loadAuditLogs(page = 1) {
    currentAuditPage = page;
    const tbody = document.getElementById('audit-logs-tbody');
    if (!tbody) return;

    tbody.innerHTML = `
        <tr>
            <td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 35px 20px;">
                <div style="display: flex; align-items: center; justify-content: center; gap: 10px;">
                    <span style="display: inline-block; width: 18px; height: 18px; border: 2px solid #ffab00; border-top-color: transparent; border-radius: 50%; animation: spin 0.8s linear infinite;"></span>
                    <span>Загрузка журнала событий...</span>
                </div>
            </td>
        </tr>
    `;

    const url = `/api/audit-logs?event_type=${encodeURIComponent(currentAuditType)}&period=${encodeURIComponent(currentAuditPeriod)}&search=${encodeURIComponent(currentAuditSearch)}&page=${page}&limit=50`;

    fetch(url)
        .then(res => {
            if (res.status === 403) {
                tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: #ff5252; padding: 30px;">Доступ разрешен только владельцу. Пожалуйста, выполните вход в панель владельца.</td></tr>`;
                throw new Error("Unauthorized");
            }
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
        })
        .then(data => {
            if (!data.success) {
                const errMsg = typeof escapeHtml === 'function' ? escapeHtml(data.message || 'Не удалось загрузить логи') : (data.message || 'Ошибка');
                tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: #ff5252; padding: 30px;">Ошибка: ${errMsg}</td></tr>`;
                return;
            }

            auditLogsTotalCount = data.total_count || 0;
            auditLogsTotalPages = data.pages || 1;

            // Update stats cards
            if (data.stats) {
                const s = data.stats;
                const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = (val || 0).toLocaleString(); };
                setEl('stat-audit-total', s.total);
                setEl('stat-audit-sales', s.sales);
                setEl('stat-audit-auth', s.auth);
                setEl('stat-audit-writeoffs', s.write_offs);
                setEl('stat-audit-restocks', s.restocks);
                setEl('stat-audit-revisions', s.revisions);
            }

            // Update header badge
            const badgeEl = document.getElementById('audit-logs-total-badge');
            if (badgeEl) badgeEl.innerText = `${auditLogsTotalCount.toLocaleString()} записей`;

            // Update pagination UI
            const pageInfo = document.getElementById('audit-logs-page-info');
            const pageCurrent = document.getElementById('audit-logs-page-current');
            const prevBtn = document.getElementById('btn-audit-prev');
            const nextBtn = document.getElementById('btn-audit-next');

            if (pageInfo) {
                const from = auditLogsTotalCount === 0 ? 0 : (page - 1) * (data.limit || 50) + 1;
                const to = Math.min(page * (data.limit || 50), auditLogsTotalCount);
                pageInfo.innerText = `Показано ${from}–${to} из ${auditLogsTotalCount.toLocaleString()} событий`;
            }
            if (pageCurrent) {
                pageCurrent.innerText = `Стр. ${page} из ${auditLogsTotalPages}`;
            }
            if (prevBtn) prevBtn.disabled = page <= 1;
            if (nextBtn) nextBtn.disabled = page >= auditLogsTotalPages;

            // Render table rows
            renderAuditLogsTable(data.logs || []);
        })
        .catch(err => {
            if (err.message !== "Unauthorized") {
                console.error("Audit log error:", err);
                const safeErr = typeof escapeHtml === 'function' ? escapeHtml(err.message) : err.message;
                tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: #ff5252; padding: 30px;">Ошибка загрузки данных: ${safeErr}</td></tr>`;
            }
        });
}

function renderAuditLogsTable(logs) {
    const tbody = document.getElementById('audit-logs-tbody');
    if (!tbody) return;

    const safe = (str) => typeof escapeHtml === 'function' ? escapeHtml(str || '') : (str || '');

    if (!logs || logs.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="5" style="text-align: center; color: var(--text-muted); padding: 50px 20px;">
                    <div style="font-size: 2.2rem; margin-bottom: 8px;">📭</div>
                    <div style="font-weight: 700; font-size: 1.05rem; color: var(--text-primary); margin-bottom: 4px;">Событий не найдено</div>
                    <div style="font-size: 0.85rem;">Попробуйте выбрать другой период или сбросить поисковый фильтр.</div>
                </td>
            </tr>
        `;
        return;
    }

    let html = '';
    logs.forEach(log => {
        // Date formatting
        const rawDate = log.created_at || '';
        let dateDisplay = rawDate;
        let timeDisplay = '';
        if (rawDate.includes(' ')) {
            const parts = rawDate.split(' ');
            dateDisplay = parts[0];
            timeDisplay = parts[1] ? parts[1].substring(0, 8) : '';
        }

        // Badge determination
        const badge = getAuditLogBadgeHtml(log.event_type);

        // User badge
        const isOwner = log.user_name === 'Владелец';
        const userBadgeClass = isOwner ? 'audit-user-owner' : 'audit-user-cashier';
        const userIcon = isOwner ? '👑' : '👤';
        const userDisplay = `<span class="audit-user-badge ${userBadgeClass}"><span>${userIcon}</span> <span>${safe(log.user_name || 'Неизвестный')}</span></span>`;

        // Device & IP Box
        const fp = log.device_fingerprint || 'Unknown Device';
        const ip = log.ip_address || '127.0.0.1';
        
        // Parse Host / User and GUID
        let hostPart = fp;
        let guidPart = '';
        if (fp.includes(' | ')) {
            const sp = fp.split(' | ');
            hostPart = sp[0];
            guidPart = sp.slice(1).join(' | ');
        }

        const deviceBox = `
            <div class="audit-device-box" title="${safe(fp + ' [IP: ' + ip + ']')}">
                <div class="audit-device-name">💻 ${safe(hostPart)}</div>
                <div class="audit-device-meta">
                    ${guidPart ? `<span>🔑 ${safe(guidPart)}</span>` : ''}
                    <span class="audit-ip-tag">🌐 ${safe(ip)}</span>
                </div>
            </div>
        `;

        // Check if this is a multi-item sale (2, 3, 4+ positions in one receipt)
        let isMultiItemSale = false;
        let posCount = 1;
        let badgeExtra = '';
        let rowBorderLeft = '';
        let rowBg = '';
        let formattedDetails = safe(log.details || '');

        if (log.event_type === 'sale') {
            const match = (log.details || '').match(/Позиции\s*\((\d+)\)/i);
            if (match) {
                posCount = parseInt(match[1], 10);
            }
            if (posCount >= 2) {
                isMultiItemSale = true;
                rowBorderLeft = 'border-left: 4px solid #8b5cf6 !important;';
                rowBg = 'background: rgba(139, 92, 246, 0.05);';
                badgeExtra = `
                    <div style="margin-top: 5px;">
                        <span style="background: linear-gradient(135deg, rgba(139,92,246,0.3), rgba(99,102,241,0.3)); color: #c4b5fd; border: 1px solid rgba(139,92,246,0.5); padding: 2px 7px; border-radius: 4px; font-size: 0.72rem; font-weight: 800; display: inline-flex; align-items: center; gap: 4px; box-shadow: 0 1px 3px rgba(0,0,0,0.2);">
                            🧾 ${posCount} поз.
                        </span>
                    </div>
                `;

                if (log.details && log.details.includes('Позиции (')) {
                    const splitParts = log.details.split(/Позиции\s*\(\d+\):\s*/);
                    if (splitParts.length > 1) {
                        const headText = splitParts[0];
                        const itemsStr = splitParts[1];
                        const itemsList = itemsStr.split('; ').filter(s => s.trim());
                        const chips = itemsList.map((it, idx) => `
                            <div style="display: flex; align-items: baseline; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 4px; padding: 3px 8px; margin-top: 3px; font-size: 0.79rem; color: #e2e8f0;">
                                <span style="background: rgba(139,92,246,0.25); color: #c4b5fd; font-weight: 700; font-size: 0.7rem; padding: 1px 5px; border-radius: 3px; margin-right: 6px; flex-shrink: 0;">#${idx+1}</span>
                                <span>${safe(it.trim())}</span>
                            </div>
                        `).join('');
                        formattedDetails = `
                            <div style="margin-bottom: 4px; color: var(--text-primary); font-weight: 500;">
                                ${safe(headText)}<span style="color: #a78bfa; font-weight: 700;">Позиции (${posCount}):</span>
                            </div>
                            <div style="display: flex; flex-direction: column; gap: 2px; margin-top: 3px;">
                                ${chips}
                            </div>
                        `;
                    }
                }
            }
        }

        html += `
            <tr style="border-bottom: 1px solid var(--border-color); ${rowBorderLeft} ${rowBg} transition: background 0.15s ease;">
                <td style="padding: 12px 14px; vertical-align: top; white-space: nowrap;">
                    <div style="font-weight: 700; color: var(--text-primary); font-size: 0.88rem;">${safe(timeDisplay || dateDisplay)}</div>
                    <div style="font-size: 0.74rem; color: var(--text-muted);">${safe(dateDisplay)}</div>
                </td>
                <td style="padding: 12px 14px; vertical-align: top;">
                    ${badge}
                    ${badgeExtra}
                </td>
                <td style="padding: 12px 14px; vertical-align: top; max-width: 520px; word-break: break-word;">
                    <div style="font-weight: 700; color: var(--text-primary); font-size: 0.9rem; margin-bottom: 3px;">
                        ${safe(log.action_title || '')}
                    </div>
                    <div style="color: var(--text-secondary); font-size: 0.82rem; line-height: 1.45;">
                        ${formattedDetails}
                    </div>
                </td>
                <td style="padding: 12px 14px; vertical-align: top; white-space: nowrap;">
                    ${userDisplay}
                </td>
                <td style="padding: 12px 14px; vertical-align: top;">
                    ${deviceBox}
                </td>
            </tr>
        `;
    });

    tbody.innerHTML = html;
}

function getAuditLogBadgeHtml(eventType) {
    const safe = (str) => typeof escapeHtml === 'function' ? escapeHtml(str || '') : (str || '');
    switch (eventType) {
        case 'sale':
            return '<span class="badge-audit badge-audit-sale">🛒 Продажа</span>';
        case 'sale_refund':
            return '<span class="badge-audit badge-audit-writeoff">↩️ Возврат чека</span>';
        case 'sale_edit':
            return '<span class="badge-audit badge-audit-restock">✏️ Изм. продажи</span>';
        case 'service_add':
            return '<span class="badge-audit badge-audit-auth">🛠️ Услуга</span>';
        case 'service_delete':
            return '<span class="badge-audit badge-audit-delete">❌ Отмена услуги</span>';
        case 'expense_add':
            return '<span class="badge-audit badge-audit-writeoff">💸 Расход из кассы</span>';
        case 'expense_delete':
            return '<span class="badge-audit badge-audit-delete">❌ Отмена расхода</span>';
        case 'owner_login':
            return '<span class="badge-audit badge-audit-auth">🔐 Вход владельца</span>';
        case 'owner_login_failed':
            return '<span class="badge-audit badge-audit-auth-fail">🚨 Ошибка пароля</span>';
        case 'owner_logout':
            return '<span class="badge-audit badge-audit-shift">🚪 Выход владельца</span>';
        case 'owner_password_change':
            return '<span class="badge-audit badge-audit-auth">🔑 Смена пароля</span>';
        case 'cashier_login':
            return '<span class="badge-audit badge-audit-auth">👤 Вход кассира</span>';
        case 'cashier_login_failed':
            return '<span class="badge-audit badge-audit-auth-fail">🚨 Ошибка PIN</span>';
        case 'cashier_create':
            return '<span class="badge-audit badge-audit-auth">👤 Новый продавец</span>';
        case 'cashier_delete':
            return '<span class="badge-audit badge-audit-delete">🗑️ Удален продавец</span>';
        case 'write_off':
        case 'defective_product':
            return '<span class="badge-audit badge-audit-writeoff">⚠️ Списание брака</span>';
        case 'product_create':
            return '<span class="badge-audit badge-audit-restock">➕ Новый товар</span>';
        case 'product_edit':
            return '<span class="badge-audit badge-audit-restock">✏️ Изм. товара</span>';
        case 'product_mass_update':
            return '<span class="badge-audit badge-audit-restock">📑 Масс. обновление</span>';
        case 'product_delete':
            return '<span class="badge-audit badge-audit-delete">🗑️ Удаление товара</span>';
        case 'restock':
            return '<span class="badge-audit badge-audit-restock">📥 Пополнение</span>';
        case 'purchase_pay_debt':
            return '<span class="badge-audit badge-audit-sale">💳 Оплата долга</span>';
        case 'revision':
            return '<span class="badge-audit badge-audit-revision">🔍 Ревизия</span>';
        case 'discrepancy_apply':
        case 'discrepancies_bulk_apply':
            return '<span class="badge-audit badge-audit-revision">⚖️ Сверка остатка</span>';
        case 'discrepancy_delete':
        case 'discrepancies_bulk_delete':
            return '<span class="badge-audit badge-audit-delete">🗑️ Сброс сверки</span>';
        case 'audit_act_rollback':
            return '<span class="badge-audit badge-audit-writeoff">↩️ Откат ревизии</span>';
        case 'audit_act_delete':
            return '<span class="badge-audit badge-audit-delete">🗑️ Удален акт</span>';
        case 'shift_open':
            return '<span class="badge-audit badge-audit-shift">⏱️ Открытие смены</span>';
        case 'shift_close':
            return '<span class="badge-audit badge-audit-shift">⏱️ Закрытие смены</span>';
        case 'wish_add':
            return '<span class="badge-audit badge-audit-sale">💡 Заявка клиента</span>';
        case 'wish_delete':
            return '<span class="badge-audit badge-audit-delete">🗑️ Удалена заявка</span>';
        case 'backup_create':
            return '<span class="badge-audit badge-audit-auth">☁️ Резервная копия</span>';
        case 'backup_restore':
            return '<span class="badge-audit badge-audit-writeoff">🔄 Восстановление БД</span>';
        case 'printer_settings':
            return '<span class="badge-audit badge-audit-shift">🖨️ Принтер</span>';
        case 'db_setup_change':
            return '<span class="badge-audit badge-audit-shift">🗄️ База данных</span>';
        case 'audit_logs_cleared':
            return '<span class="badge-audit badge-audit-delete">🧹 Очистка журнала</span>';
        default:
            return `<span class="badge-audit badge-audit-shift">⚙️ ${safe(eventType || 'Событие')}</span>`;
    }
}

function exportAuditLogs() {
    window.location.href = '/api/audit-logs/export';
}

function openClearAuditLogsModal() {
    const modal = document.getElementById('modal-audit-clear');
    const pwdInput = document.getElementById('audit-clear-password');
    if (pwdInput) pwdInput.value = '';
    if (modal) modal.classList.add('active');
}

function closeClearAuditLogsModal() {
    const modal = document.getElementById('modal-audit-clear');
    if (modal) modal.classList.remove('active');
}

function confirmClearAuditLogs() {
    const daysSelect = document.getElementById('audit-clear-days-select');
    const pwdInput = document.getElementById('audit-clear-password');
    const days = daysSelect ? daysSelect.value : 'all';
    const password = pwdInput ? pwdInput.value.trim() : '';

    if (!password) {
        alert('Пожалуйста, введите пароль владельца для подтверждения.');
        return;
    }

    const payload = { password: password };
    if (days !== 'all') {
        payload.days = parseInt(days, 10);
    }

    fetch('/api/audit-logs/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
    .then(res => res.json())
    .then(data => {
        if (data.success) {
            closeClearAuditLogsModal();
            alert(data.message || 'Журнал успешно очищен');
            loadAuditLogs(1);
        } else {
            alert('Ошибка: ' + (data.message || 'Не удалось очистить логи'));
        }
    })
    .catch(err => {
        alert('Сетевая ошибка: ' + err.message);
    });
}

// Global window registrations
window.loadAuditLogs = loadAuditLogs;
window.setAuditLogTypeFilter = setAuditLogTypeFilter;
window.setAuditLogPeriodFilter = setAuditLogPeriodFilter;
window.onAuditLogSearchInput = onAuditLogSearchInput;
window.clearAuditLogSearch = clearAuditLogSearch;
window.changeAuditLogPage = changeAuditLogPage;
window.exportAuditLogs = exportAuditLogs;
window.openClearAuditLogsModal = openClearAuditLogsModal;
window.closeClearAuditLogsModal = closeClearAuditLogsModal;
window.confirmClearAuditLogs = confirmClearAuditLogs;


// =============================================================================
// GLOBAL EXPORTS & HARDWARE SCANNER / F2 DISPATCHER
// =============================================================================
window.onActProductSearchInput = onActProductSearchInput;
window.onActQuickSearchKeydown = onActQuickSearchKeydown;
window.selectProductForActById = selectProductForActById;
window.selectProductForAct = selectProductForAct;
window.stepActFact = stepActFact;
window.onActFactChange = onActFactChange;
window.cancelActProductSelect = cancelActProductSelect;
window.confirmAddSelectedProductToAct = confirmAddSelectedProductToAct;
window.toggleActCategorySelector = toggleActCategorySelector;
window.populateActCategoryDropdowns = populateActCategoryDropdowns;
window.onActCatTypeChange = onActCatTypeChange;
window.onActCatBrandChange = onActCatBrandChange;
window.onActCatModelChange = onActCatModelChange;
window.updateActCatButtonCount = updateActCatButtonCount;
window.loadSelectedCategoryIntoAct = loadSelectedCategoryIntoAct;
window.initAuditSession = initAuditSession;
window.stepActItemFact = stepActItemFact;
window.setActItemFact = setActItemFact;
window.setActItemReason = setActItemReason;
window.removeActItem = removeActItem;
window.clearCurrentActItems = clearCurrentActItems;
window.resetCurrentAct = resetCurrentAct;
window.resetAllActFactsToExpected = resetAllActFactsToExpected;
window.resetAllActFactsToZero = resetAllActFactsToZero;
window.onActInitModeChange = onActInitModeChange;
window.filterActOnlyDiscrepancies = filterActOnlyDiscrepancies;
window.saveCurrentActToArchive = saveCurrentActToArchive;
window.applyCurrentActToWarehouse = applyCurrentActToWarehouse;
window.printCurrentAct = printCurrentAct;
window.saveActDraftToStorage = saveActDraftToStorage;
window.toggleActBrandDropdown = toggleActBrandDropdown;
window.closeActBrandDropdown = closeActBrandDropdown;
window.filterActBrandList = filterActBrandList;
window.onActBrandCheckboxChange = onActBrandCheckboxChange;
window.selectAllActBrands = selectAllActBrands;
window.initAuditSession = initAuditSession;
window.handleScanManualSubmit = handleScanManualSubmit;
window.processBarcodeScan = processBarcodeScan;
window.handleAuditScan = processBarcodeScan;

let reconGlobalScanBuffer = '';
let reconGlobalLastKeyTime = 0;
let reconGlobalScanTimer = null;

window.addEventListener('keydown', (e) => {
    // 1. F2 Hotkey: Focus scanner input immediately
    if (e.key === 'F2') {
        e.preventDefault();
        const auditTab = document.getElementById("tab-reconciliation");
        const actSearch = document.getElementById("act-quick-search-input") || document.getElementById("audit-scan-input");
        const viewCashier = document.getElementById("view-cashier");
        const cashierInput = document.getElementById("manual-scan-input");
        if (auditTab && auditTab.classList.contains("active") && actSearch) {
            actSearch.focus();
            actSearch.select();
        } else if (viewCashier && viewCashier.classList.contains("active") && cashierInput) {
            cashierInput.focus();
            cashierInput.select();
        }
        return;
    }

    // 2. If modal is open, let modal handle it
    if (document.querySelector(".modal-backdrop.active") || document.querySelector(".modal-backdrop[style*='display: flex']")) {
        return;
    }

    // 3. Hardware Scanner Routing on Owner's Reconciliation Tab
    const viewOwner = document.getElementById("view-owner");
    const auditTab = document.getElementById("tab-reconciliation");
    if (viewOwner && viewOwner.classList.contains("active") && auditTab && auditTab.classList.contains("active")) {
        const actSearch = document.getElementById("act-quick-search-input") || document.getElementById("audit-scan-input");
        const now = Date.now();
        const timeDiff = now - reconGlobalLastKeyTime;
        reconGlobalLastKeyTime = now;

        // Check for rapid hardware scanner input (< 60ms between keys)
        if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
            const isRapid = timeDiff < 60 || reconGlobalScanBuffer.length > 0;
            const active = document.activeElement;

            if (isRapid) {
                reconGlobalScanBuffer += e.key;

                // CRITICAL: Prevent the scanner from dumping the barcode into number inputs or dropdowns!
                if (active && active !== actSearch) {
                    e.preventDefault();
                    e.stopPropagation();
                }

                clearTimeout(reconGlobalScanTimer);
                reconGlobalScanTimer = setTimeout(() => {
                    reconGlobalScanBuffer = '';
                }, 300);
                return;
            } else {
                reconGlobalScanBuffer = e.key;
                clearTimeout(reconGlobalScanTimer);
                reconGlobalScanTimer = setTimeout(() => {
                    reconGlobalScanBuffer = '';
                }, 300);
            }
        } else if (e.key === 'Enter') {
            if (reconGlobalScanBuffer.length >= 2) {
                e.preventDefault();
                e.stopPropagation();
                const barcode = reconGlobalScanBuffer.trim();
                reconGlobalScanBuffer = '';

                // If an input was focused, blur it so it does not retain partial scan
                if (document.activeElement && document.activeElement.tagName === 'INPUT') {
                    document.activeElement.blur();
                }

                processBarcodeScan(barcode);
                return;
            }
            reconGlobalScanBuffer = '';
        }

        const active = document.activeElement;

        // If user is inside act search input:
        if (active === actSearch) {
            if (e.key === 'Enter') {
                e.preventDefault();
                onActQuickSearchKeydown(e);
            }
            return;
        }

        // If user is inside fact input or another table input or select:
        if (active && (
            active.id === 'act-sel-fact-input' ||
            (active.id && active.id.startsWith('recon-input-')) ||
            active.tagName === 'SELECT' ||
            active.tagName === 'TEXTAREA' ||
            (active.tagName === 'INPUT' && active.type === 'number')
        )) {
            if (e.key === 'Enter') {
                if (active.id === 'act-sel-fact-input') {
                    e.preventDefault();
                    confirmAddSelectedProductToAct();
                } else {
                    if (actSearch) actSearch.focus();
                }
            }
            return;
        }

        // Focus is elsewhere (table, body, buttons, cards):
        // Automatically route scanner/keystrokes directly to act search input!
        if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
            if (actSearch) {
                actSearch.focus();
                actSearch.value += e.key;
                onActProductSearchInput(actSearch.value);
                e.preventDefault();
            }
        } else if (e.key === 'Enter') {
            if (actSearch) {
                e.preventDefault();
                actSearch.focus();
                onActQuickSearchKeydown(e);
            }
        }
    }
}, true);


// ================= DISCREPANCIES CONSOLIDATED REPORT MODAL & PRINT =================
let cachedDiscrepanciesReport = null;
let currentFilteredDiscrepancies = [];

function openDiscrepanciesReportModal() {
    const modal = document.getElementById("modal-audit-discrepancies-report");
    if (modal) {
        modal.style.display = "flex";
        loadDiscrepanciesReportData();
    }
}

function closeDiscrepanciesReportModal() {
    const modal = document.getElementById("modal-audit-discrepancies-report");
    if (modal) {
        modal.style.display = "none";
    }
}

function loadDiscrepanciesReportData() {
    const tbody = document.getElementById("discrepancy-report-tbody");
    if (tbody) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-secondary); padding: 40px;">Загрузка товаров с расхождениями...</td></tr>';
    }

    fetch('/api/audit/discrepancies-report')
        .then(r => r.json())
        .then(data => {
            if (!data.success) {
                if (tbody) {
                    tbody.innerHTML = `<tr><td colspan="9" style="text-align: center; color: #ff5252; padding: 30px;">Ошибка: ${escapeHtml(data.message || '')}</td></tr>`;
                }
                return;
            }

            cachedDiscrepanciesReport = data;
            const summary = data.summary || {};

            const countBadge = document.getElementById("discrepancy-report-count-badge");
            if (countBadge) countBadge.textContent = `${data.items.length} поз.`;

            const shortEl = document.getElementById("discrepancy-report-shortage");
            if (shortEl) shortEl.textContent = `-${summary.total_shortage_qty || 0} шт / -${formatCurrency(summary.total_shortage_sum || 0)} сум`;

            const surpEl = document.getElementById("discrepancy-report-surplus");
            if (surpEl) surpEl.textContent = `+${summary.total_surplus_qty || 0} шт / +${formatCurrency(summary.total_surplus_sum || 0)} сум`;

            const balEl = document.getElementById("discrepancy-report-balance");
            if (balEl) {
                const bal = summary.net_balance_sum || 0;
                balEl.textContent = `${bal >= 0 ? '+' : ''}${formatCurrency(bal)} сум`;
                balEl.style.color = bal < 0 ? '#ff5252' : (bal > 0 ? '#00e676' : '#00e5ff');
            }

            filterDiscrepanciesReportTable();
        })
        .catch(err => {
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="9" style="text-align: center; color: #ff5252; padding: 30px;">Сетевая ошибка при загрузке расхождений: ${err.message}</td></tr>`;
            }
        });
}

function filterDiscrepanciesReportTable() {
    if (!cachedDiscrepanciesReport || !cachedDiscrepanciesReport.items) return;

    const query = (document.getElementById("discrepancy-report-search")?.value || "").trim().toLowerCase();
    const typeFilter = document.getElementById("discrepancy-report-type-filter")?.value || "all";

    const filtered = cachedDiscrepanciesReport.items.filter(it => {
        if (typeFilter === 'shortage' && it.difference >= 0) return false;
        if (typeFilter === 'surplus' && it.difference <= 0) return false;

        if (!query) return true;
        const name = (it.product_name || '').toLowerCase();
        const barcode = (it.barcode || '').toLowerCase();
        const actNum = (it.act_number || '').toLowerCase();
        const date = (it.created_at || '').toLowerCase();
        return name.includes(query) || barcode.includes(query) || actNum.includes(query) || date.includes(query);
    });

    currentFilteredDiscrepancies = filtered;
    renderDiscrepanciesReportTable(filtered);
}

function renderDiscrepanciesReportTable(items) {
    const tbody = document.getElementById("discrepancy-report-tbody");
    const footerInfo = document.getElementById("discrepancy-report-footer-info");
    if (!tbody) return;

    if (footerInfo) {
        footerInfo.textContent = `Показано позиций: ${items.length} из ${cachedDiscrepanciesReport?.items?.length || 0}`;
    }

    if (items.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-secondary); padding: 40px;">Нет позиций, соответствующих выбранным критериям.</td></tr>';
        return;
    }

    tbody.innerHTML = items.map((it, idx) => {
        const diff = it.difference;
        const isShortage = diff < 0;
        const diffText = isShortage ? `🔴 ${diff} шт` : `🟡 +${diff} шт`;
        const diffColor = isShortage ? '#ff5252' : '#fbbf24';
        const diffBg = isShortage ? 'rgba(239, 68, 68, 0.15)' : 'rgba(251, 191, 36, 0.15)';
        const diffBorder = isShortage ? 'rgba(239, 68, 68, 0.35)' : 'rgba(251, 191, 36, 0.35)';

        const sum = it.diff_sum;
        const sumFormatted = (sum > 0 ? '+' : '') + formatCurrency(sum) + ' сум';

        return `
            <tr style="background: ${isShortage ? 'rgba(239, 68, 68, 0.03)' : 'rgba(251, 191, 36, 0.03)'};">
                <td style="text-align: center; color: var(--text-secondary); font-size: 0.8rem;">${idx + 1}</td>
                <td style="font-family: monospace; font-size: 0.82rem; color: #cbd5e1;">${escapeHtml(it.barcode || '—')}</td>
                <td>
                    <div style="font-weight: 700; color: #fff; font-size: 0.9rem;">${escapeHtml(it.product_name)}</div>
                    ${it.target_group ? `<div style="font-size: 0.74rem; color: var(--text-secondary); margin-top: 2px;">${escapeHtml(it.target_group)}</div>` : ''}
                </td>
                <td>
                    <span style="font-family: monospace; font-weight: 700; color: #00e5ff; font-size: 0.82rem;">${escapeHtml(it.act_number)}</span>
                    <div style="font-size: 0.72rem; color: var(--text-secondary); margin-top: 2px;">${escapeHtml(it.created_at || '—')}</div>
                </td>
                <td style="text-align: center; font-weight: 600; color: #94a3b8;">${it.expected_stock}</td>
                <td style="text-align: center; font-weight: 800; color: #fff;">${it.actual_stock}</td>
                <td style="text-align: center;">
                    <span style="background: ${diffBg}; color: ${diffColor}; border: 1px solid ${diffBorder}; padding: 3px 8px; border-radius: 6px; font-weight: 800; font-size: 0.82rem; display: inline-flex; align-items: center; gap: 4px;">
                        ${diffText}
                    </span>
                </td>
                <td style="text-align: right; color: #cbd5e1;">${formatCurrency(it.retail_price || 0)} сум</td>
                <td style="text-align: right; font-weight: 800; color: ${diffColor};">${sumFormatted}</td>
            </tr>
        `;
    }).join('');
}

function openDiscrepanciesPDF(action = 'open') {
    if (typeof showToastMessage === 'function') {
        showToastMessage('⏳ Формирование официальной PDF-ведомости расхождений...');
    }

    fetch(`/api/audit/discrepancies-pdf?action=${encodeURIComponent(action)}`, { method: 'POST' })
        .then(r => r.json())
        .then(res => {
            if (res.success) {
                if (typeof showToastMessage === 'function') {
                    showToastMessage(res.message || '✅ PDF сформирован!');
                }
            } else {
                alert('Ошибка формирования PDF: ' + (res.message || 'Неизвестная ошибка'));
            }
        })
        .catch(err => {
            alert('Сетевая ошибка: ' + err.message);
        });
}

function printDiscrepanciesReport() {
    if (!cachedDiscrepanciesReport || !cachedDiscrepanciesReport.items || cachedDiscrepanciesReport.items.length === 0) {
        alert('Нет данных о расхождениях для печати.');
        return;
    }

    const items = currentFilteredDiscrepancies && currentFilteredDiscrepancies.length > 0 
        ? currentFilteredDiscrepancies 
        : cachedDiscrepanciesReport.items;
    const summary = cachedDiscrepanciesReport.summary || {};

    let subShortageQty = 0;
    let subShortageSum = 0;
    let subSurplusQty = 0;
    let subSurplusSum = 0;

    const rowsHtml = items.map((it, idx) => {
        const diff = it.difference;
        const diffSign = diff > 0 ? '+' : '';
        const sum = it.diff_sum;
        const sumSign = sum > 0 ? '+' : '';

        if (diff < 0) {
            subShortageQty += Math.abs(diff);
            subShortageSum += Math.abs(sum);
        } else {
            subSurplusQty += diff;
            subSurplusSum += sum;
        }

        return `
            <tr>
                <td style="border: 1px solid #000; padding: 5px; text-align: center;">${idx + 1}</td>
                <td style="border: 1px solid #000; padding: 5px; font-family: monospace; font-size: 8.5pt;">${escapeHtml(it.barcode || '—')}</td>
                <td style="border: 1px solid #000; padding: 5px;">${escapeHtml(it.product_name)}</td>
                <td style="border: 1px solid #000; padding: 5px; font-size: 8pt; text-align: center;">${escapeHtml(it.act_number)}<br>${escapeHtml(it.created_at)}</td>
                <td style="border: 1px solid #000; padding: 5px; text-align: center;">${it.expected_stock}</td>
                <td style="border: 1px solid #000; padding: 5px; text-align: center; font-weight: bold;">${it.actual_stock}</td>
                <td style="border: 1px solid #000; padding: 5px; text-align: center; font-weight: bold; color: ${diff < 0 ? '#b91c1c' : '#b45309'};">${diffSign}${diff}</td>
                <td style="border: 1px solid #000; padding: 5px; text-align: right;">${formatCurrency(it.retail_price || 0)}</td>
                <td style="border: 1px solid #000; padding: 5px; text-align: right; font-weight: bold; color: ${diff < 0 ? '#b91c1c' : '#b45309'};">${sumSign}${formatCurrency(sum)}</td>
            </tr>
        `;
    }).join('');

    const netBal = subSurplusSum - subShortageSum;
    const netBalSign = netBal > 0 ? '+' : '';

    const htmlContent = `
        <!DOCTYPE html>
        <html>
        <head>
            <title>Сводная ведомость расхождений по инвентаризации</title>
            <meta charset="utf-8">
            <style>
                @page { size: A4 portrait; margin: 10mm; }
                body { font-family: Arial, sans-serif; color: #000; margin: 0; padding: 10px; font-size: 9pt; line-height: 1.3; }
                table { width: 100%; border-collapse: collapse; margin-top: 10px; }
                th { border: 1px solid #000; padding: 5px; background: #f2f2f2; font-size: 8.5pt; text-align: center; }
                td { border: 1px solid #000; padding: 4px; }
            </style>
        </head>
        <body>
            <div style="text-align: center; margin-bottom: 12px;">
                <h2 style="margin: 0; font-size: 13pt; text-transform: uppercase;">СВОДНАЯ ВЕДОМОСТЬ РАСХОЖДЕНИЙ ПО ИНВЕНТАРИЗАЦИИ</h2>
                <div style="font-size: 9pt; font-weight: bold; margin-top: 4px;">Сформировано: ${new Date().toLocaleString('ru-RU')}</div>
            </div>

            <table style="width: 100%; font-size: 8.5pt; margin-bottom: 8px; border: none;">
                <tr style="border: none;">
                    <td style="border: none; padding: 2px 0;"><b>Организация / Точка:</b> CRM Склад & Продажи</td>
                    <td style="border: none; padding: 2px 0; text-align: right;"><b>Позиций с расхождениями:</b> ${items.length}</td>
                </tr>
                <tr style="border: none;">
                    <td style="border: none; padding: 2px 0;"><b>Недостача:</b> <span style="color: #b91c1c; font-weight: bold;">-${subShortageQty} шт. (-${formatCurrency(subShortageSum)} сум)</span></td>
                    <td style="border: none; padding: 2px 0; text-align: right;"><b>Излишек:</b> <span style="color: #b45309; font-weight: bold;">+${subSurplusQty} шт. (+${formatCurrency(subSurplusSum)} сум)</span></td>
                </tr>
                <tr style="border: none;">
                    <td style="border: none; padding: 2px 0;" colspan="2"><b>Итоговый баланс ревизии:</b> <b>${netBalSign}${formatCurrency(netBal)} сум</b></td>
                </tr>
            </table>

            <table>
                <thead>
                    <tr>
                        <th style="width: 25px;">№</th>
                        <th style="width: 75px;">Штрихкод</th>
                        <th>Наименование товара</th>
                        <th style="width: 110px;">Акт / Дата</th>
                        <th style="width: 45px;">Учет</th>
                        <th style="width: 45px;">Факт</th>
                        <th style="width: 50px;">Разн.</th>
                        <th style="width: 75px;">Цена</th>
                        <th style="width: 85px;">Сумма разн.</th>
                    </tr>
                </thead>
                <tbody>
                    ${rowsHtml}
                </tbody>
            </table>

            <div style="margin-top: 35px; display: flex; justify-content: space-between; font-size: 9pt;">
                <div>Ответственный за ревизию: ___________________ / ____________________</div>
                <div>Руководитель / Владелец: ___________________ / ____________________</div>
            </div>
        </body>
        </html>
    `;

    // Use hidden iframe: avoids WebView2 window.open popup block!
    let iframe = document.getElementById("hidden-print-iframe");
    if (!iframe) {
        iframe = document.createElement("iframe");
        iframe.id = "hidden-print-iframe";
        iframe.style.position = "fixed";
        iframe.style.right = "0";
        iframe.style.bottom = "0";
        iframe.style.width = "0";
        iframe.style.height = "0";
        iframe.style.border = "none";
        document.body.appendChild(iframe);
    }

    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(htmlContent);
    doc.close();

    setTimeout(() => {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
    }, 250);
}

window.openDiscrepanciesPDF = openDiscrepanciesPDF;


window.openDiscrepanciesReportModal = openDiscrepanciesReportModal;
window.closeDiscrepanciesReportModal = closeDiscrepanciesReportModal;
window.loadDiscrepanciesReportData = loadDiscrepanciesReportData;
window.filterDiscrepanciesReportTable = filterDiscrepanciesReportTable;
window.printDiscrepanciesReport = printDiscrepanciesReport;

window.openCurrentActViewModal = openCurrentActViewModal;

window.printCurrentAuditActOnlyDiffs = printCurrentAuditActOnlyDiffs;


// =========================================================================
// CAMERA BARCODE SCANNER CONTROLLER (html5-qrcode integration)
// =========================================================================
let html5QrScanner = null;
let currentCameraMode = 'cashier';
let isTorchOn = false;
let lastDetectedBarcode = null;
let lastDetectedBarcodeTime = 0;

function openCameraScanner(mode = 'cashier') {
    currentCameraMode = mode;
    const modal = document.getElementById("modal-camera-barcode-scanner");
    if (!modal) return;

    modal.style.display = "flex";

    const titleEl = document.getElementById("camera-scanner-title");
    const subEl = document.getElementById("camera-scanner-subtitle");
    const contBox = document.getElementById("camera-scanner-continuous");

    if (mode === 'cashier') {
        if (titleEl) titleEl.textContent = "📷 Сканирование в чек";
        if (subEl) subEl.textContent = "Наведите камеру на товар для добавления в чек";
        if (contBox) contBox.checked = true;
    } else if (mode === 'audit') {
        if (titleEl) titleEl.textContent = "📷 Сканирование в ревизию";
        if (subEl) subEl.textContent = "Наведите камеру на товар для сверки остатка";
        if (contBox) contBox.checked = true;
    } else if (mode === 'add_product') {
        if (titleEl) titleEl.textContent = "📷 Считывание штрихкода";
        if (subEl) subEl.textContent = "Считайте штрихкод для карточки товара";
        if (contBox) contBox.checked = false;
    }

    startCameraScanning();
}

function startCameraScanning() {
    if (typeof Html5Qrcode === 'undefined') {
        alert("Модуль камеры загружается, повторите через пару секунд.");
        return;
    }

    const readerId = "camera-scanner-reader";
    if (html5QrScanner) {
        try { html5QrScanner.stop().catch(() => {}); } catch(e) {}
    }

    const formats = [
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.CODE_128,
        Html5QrcodeSupportedFormats.CODE_39,
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.UPC_E,
        Html5QrcodeSupportedFormats.QR_CODE
    ];

    html5QrScanner = new Html5Qrcode(readerId, {
        formatsToSupport: formats,
        verbose: false
    });

    const config = {
        fps: 20,
        qrbox: (viewfinderWidth, viewfinderHeight) => {
            const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
            return {
                width: Math.floor(viewfinderWidth * 0.8),
                height: Math.floor(minEdge * 0.65)
            };
        },
        aspectRatio: 1.333
    };

    html5QrScanner.start(
        { facingMode: "environment" },
        config,
        onCameraBarcodeDetected,
        (errorMessage) => {
            // Scanning frames
        }
    ).then(() => {
        const torchBtn = document.getElementById("btn-camera-torch");
        if (torchBtn) {
            try {
                const capabilities = html5QrScanner.getRunningTrackCapabilities();
                if (capabilities && capabilities.torch) {
                    torchBtn.style.display = "inline-flex";
                } else {
                    torchBtn.style.display = "none";
                }
            } catch(e) {
                torchBtn.style.display = "none";
            }
        }
    }).catch(err => {
        console.error("Camera start error:", err);
        let msg = "Не удалось открыть камеру: " + err;
        if (String(err).includes("NotAllowedError") || String(err).includes("Permission")) {
            msg = "Доступ к камере заблокирован. Пожалуйста, разрешите доступ к камере в настройках браузера.";
        }
        alert(msg);
        closeCameraScanner();
    });
}

function onCameraBarcodeDetected(decodedText) {
    if (!decodedText) return;
    const barcode = String(decodedText).trim();
    if (!barcode) return;

    // Debounce duplicate scans within 1.5s
    const now = Date.now();
    if (barcode === lastDetectedBarcode && (now - lastDetectedBarcodeTime) < 1500) {
        return;
    }
    lastDetectedBarcode = barcode;
    lastDetectedBarcodeTime = now;

    // Beep & vibration
    try { playScanBeep(currentCameraMode === 'audit'); } catch(e) {}
    if (navigator.vibrate) {
        try { navigator.vibrate([70]); } catch(e) {}
    }

    // Visual feedback badge
    const badge = document.getElementById("camera-scan-success-badge");
    if (badge) {
        badge.textContent = `✓ ${barcode}`;
        badge.style.display = "block";
        setTimeout(() => { if (badge) badge.style.display = "none"; }, 1200);
    }

    // Dispatch barcode to appropriate handler
    if (currentCameraMode === 'cashier') {
        const input = document.getElementById("manual-scan-input");
        if (input) input.value = barcode;
        if (typeof handleScannedBarcode === 'function') {
            handleScannedBarcode(barcode);
        }
    } else if (currentCameraMode === 'audit') {
        const inp = document.getElementById('act-quick-search-input');
        if (inp) inp.value = barcode;
        if (typeof processBarcodeScan === 'function') {
            processBarcodeScan(barcode);
        }
    } else if (currentCameraMode === 'add_product') {
        const inp = document.getElementById('new-prd-barcode');
        if (inp) {
            inp.value = barcode;
            inp.dispatchEvent(new Event('input'));
        }
    } else if (typeof currentCameraMode === 'function') {
        currentCameraMode(barcode);
    }

    // Check single-scan vs continuous mode
    const contBox = document.getElementById("camera-scanner-continuous");
    const isContinuous = contBox ? contBox.checked : false;
    if (!isContinuous) {
        setTimeout(() => {
            closeCameraScanner();
        }, 400);
    }
}

function toggleCameraTorch() {
    if (!html5QrScanner) return;
    isTorchOn = !isTorchOn;
    html5QrScanner.applyVideoConstraints({
        advanced: [{ torch: isTorchOn }]
    }).then(() => {
        const btn = document.getElementById("btn-camera-torch");
        if (btn) {
            btn.innerHTML = isTorchOn ? '⚡ Фонарик (ВКЛ)' : '⚡ Фонарик';
            btn.style.color = isTorchOn ? '#fbbf24' : '#fff';
        }
    }).catch(err => {
        console.warn("Torch toggle failed:", err);
    });
}

function closeCameraScanner() {
    if (html5QrScanner) {
        try {
            html5QrScanner.stop().then(() => {
                html5QrScanner.clear();
                html5QrScanner = null;
            }).catch(() => {
                html5QrScanner = null;
            });
        } catch(e) {
            html5QrScanner = null;
        }
    }
    const modal = document.getElementById("modal-camera-barcode-scanner");
    if (modal) {
        modal.style.display = "none";
    }
}
